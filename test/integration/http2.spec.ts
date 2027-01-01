import _ from 'lodash';
import * as net from 'net';
import * as tls from 'tls';
import * as http from 'http';
import * as https from 'https';
import * as http2 from 'http2';
import * as fs from 'fs';
import { once } from 'events';
import getPort from 'get-port';

import { CompletedRequest, CompletedResponse, getLocal, requestSteps } from "../..";
import {
    expect,
    nodeOnly,
    browserOnly,
    getHttp2Response,
    getHttp2Body,
    http2DirectRequest,
    makeDestroyable,
    cleanup,
    BROKEN_H2_OVER_H2_TUNNELLING,
    DEFAULT_REQ_HEADERS_DISABLED,
    defaultNodeConnectionHeader,
    getDeferred,
    nodeSatisfies,
    openSocksSocket
} from "../test-utils";

browserOnly(() => {
    function checkHttp2Usage(config: { tls: boolean, serverHttp2: true | false | 'fallback', usesHttp2: boolean }) {
        describe(`${
            config.tls ? "with TLS" : "without TLS"
        } and HTTP/2 ${
            config.serverHttp2 === true
                ? "enabled"
            : config.serverHttp2 === 'fallback'
                ? "as a fallback"
            : "disabled"
        }`, () => {

            const server = getLocal({
                http2: config.serverHttp2,
                https: config.tls ? {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem'
                } : undefined
            });

            beforeEach(() => server.start());
            afterEach(() => server.stop());

            const expectedProtocol = config.usesHttp2 ? '2.0' : '1.1';

            it(`responds to browser requests with HTTP/${expectedProtocol}`, async () => {
                const mockRule = await server.forGet('/').thenReply(200);

                const response = await fetch(server.url);

                expect(response.status).to.equal(200);

                const seenRequests = await mockRule.getSeenRequests();
                expect(seenRequests.length).to.equal(1);
                expect(seenRequests[0].httpVersion).to.equal(expectedProtocol);
            });
        });
    }

    describe("Using Mockttp with HTTP/2", () => {

        checkHttp2Usage({ tls: true, serverHttp2: true, usesHttp2: true });
        checkHttp2Usage({ tls: true, serverHttp2: 'fallback', usesHttp2: false });
        checkHttp2Usage({ tls: true, serverHttp2: false, usesHttp2: false });

        checkHttp2Usage({ tls: false, serverHttp2: true, usesHttp2: false });
        checkHttp2Usage({ tls: false, serverHttp2: 'fallback', usesHttp2: false });
        checkHttp2Usage({ tls: false, serverHttp2: false, usesHttp2: false });

    });
});

nodeOnly(() => {
    describe("Using Mockttp with HTTP/2", function () {

        describe("without TLS", function () {

            if (nodeSatisfies(BROKEN_H2_OVER_H2_TUNNELLING)) return;

            const server = getLocal();

            beforeEach(() => server.start());
            afterEach(() => server.stop());

            it("can respond to direct HTTP/2 requests", async () => {
                await server.forGet('/').thenReply(200, "HTTP2 response!");

                const client = http2.connect(server.url);

                const req = client.request();

                const responseHeaders = await getHttp2Response(req);
                expect(responseHeaders[':status']).to.equal(200);

                expect(client.alpnProtocol).to.equal('h2c'); // Plaintext HTTP/2

                const responseBody = await getHttp2Body(req);
                expect(responseBody.toString('utf8')).to.equal("HTTP2 response!");

                await cleanup(client);
            });

            it("can respond to proxied HTTP/2 requests", async () => {
                await server.forGet('http://example.com/mocked-endpoint')
                    .thenReply(200, "Proxied HTTP2 response!");

                const client = http2.connect(server.url);

                const req = client.request({
                    ':method': 'CONNECT',
                    ':authority': 'example.com:80'
                });

                // Initial response, the proxy has set up our tunnel:
                const responseHeaders = await getHttp2Response(req);
                expect(responseHeaders[':status']).to.equal(200);

                // We can now read/write to req as a raw TCP socket to example.com:
                const proxiedClient = http2.connect('http://example.com', {
                     // Tunnel this request through the proxy stream
                    createConnection: () => req
                });

                const proxiedRequest = proxiedClient.request({
                    ':path': '/mocked-endpoint'
                });
                const proxiedResponse = await getHttp2Response(proxiedRequest);
                expect(proxiedResponse[':status']).to.equal(200);

                const responseBody = await getHttp2Body(proxiedRequest);
                expect(responseBody.toString('utf8')).to.equal("Proxied HTTP2 response!");

                await cleanup(proxiedClient, client);
            });

            describe("client address metadata", () => {
                const socksServer = getLocal({ socks: true });

                let openClients: http2.ClientHttp2Session[] = [];
                const connectClient = (...args: Parameters<typeof http2.connect>) => {
                    const client = http2.connect(...args);
                    openClients.push(client);
                    return client;
                };

                beforeEach(() => socksServer.start());
                afterEach(async () => {
                    // Close tunnelled clients before their tunnels, and all before the server:
                    await cleanup(...openClients.reverse());
                    openClients = [];
                    await socksServer.stop();
                });

                const connections: Array<[string, () => Promise<http2.ClientHttp2Session>]> = [
                    ['direct', async () => connectClient(socksServer.url)],
                    ['over SOCKS', async () => {
                        const socket = await openSocksSocket(socksServer, 'example.com', 80);
                        return connectClient('http://example.com', { createConnection: () => socket });
                    }],
                    ['over cleartext HTTP/2 CONNECT', async () => {
                        const tunnelClient = connectClient(socksServer.url);
                        const tunnel = tunnelClient.request({ ':method': 'CONNECT', ':authority': 'example.com:80' });
                        expect((await getHttp2Response(tunnel))[':status']).to.equal(200);
                        return connectClient('http://example.com', { createConnection: () => tunnel });
                    }]
                ];

                for (const [name, connect] of connections) {
                    it(`should include the client address for cleartext HTTP/2 requests ${name}`, async () => {
                        const seenRequestPromise = getDeferred<CompletedRequest>();
                        await socksServer.on('request', (r) => seenRequestPromise.resolve(r));
                        await socksServer.forAnyRequest().thenReply(200);

                        const req = (await connect()).request({ ':path': '/mocked-endpoint' });
                        await getHttp2Response(req);
                        await getHttp2Body(req);

                        const seenRequest = await seenRequestPromise;
                        expect(seenRequest.remoteIpAddress).to.be.oneOf([
                            '::ffff:127.0.0.1', // IPv4 localhost
                            '::1' // IPv6 localhost
                        ]);
                        expect(seenRequest.remotePort).to.be.greaterThanOrEqual(32768);
                    });
                }
            });

            it("can respond to HTTP1-proxied HTTP/2 requests", async () => {
                await server.forGet('http://example.com/mocked-endpoint')
                    .thenReply(200, "Proxied HTTP2 response!");

                // Get an HTTP/1.1 tunnel:
                const req = http.request({
                    method: 'CONNECT',
                    host: 'localhost',
                    port: server.port,
                    path: 'example.com'
                });
                req.end();

                const tunnelledSocket = await new Promise<net.Socket>((resolve) => {
                    req.on('connect', (_res, socket) => resolve(socket));
                });

                // We can now read/write to our raw TCP socket to example.com:
                const client = http2.connect('http://example.com', {
                    // Tunnel this request through the HTTP/1.1 tunnel:
                    createConnection: () => tunnelledSocket
                });

                const proxiedRequest = client.request({
                    ':path': '/mocked-endpoint'
                });
                const proxiedResponse = await getHttp2Response(proxiedRequest);
                expect(proxiedResponse[':status']).to.equal(200);

                const responseBody = await getHttp2Body(proxiedRequest);
                expect(responseBody.toString('utf8')).to.equal("Proxied HTTP2 response!");

                await cleanup(client, tunnelledSocket);
            });

            describe("with a remote HTTPS server", () => {
                const remoteServer = getLocal({
                    https: {
                        keyPath: './test/fixtures/test-ca.key',
                        certPath: './test/fixtures/test-ca.pem'
                    }
                });

                beforeEach(() => remoteServer.start());
                afterEach(() => remoteServer.stop());

                it("can forward requests upstream", async () => {
                    await remoteServer.forGet('/mocked-endpoint')
                        .thenReply(200, "Remote HTTP2 response!");
                    await server.forGet(remoteServer.urlFor('/mocked-endpoint'))
                        .thenPassThrough();

                    const client = http2.connect(server.url);

                    const req = client.request({
                        ':method': 'CONNECT',
                        ':authority': `localhost:${remoteServer.port}`
                    });

                    // Initial response, so the proxy has set up our tunnel:
                    const responseHeaders = await getHttp2Response(req);
                    expect(responseHeaders[':status']).to.equal(200);

                    // We can now read/write to req as a raw TCP socket to remoteServer:
                    const proxiedClient = http2.connect(remoteServer.url, {
                        // Tunnel this request through the proxy stream
                        createConnection: () => req
                    });

                    const proxiedRequest = proxiedClient.request({
                        ':path': '/mocked-endpoint'
                    });
                    const proxiedResponse = await getHttp2Response(proxiedRequest);
                    expect(proxiedResponse[':status']).to.equal(200);

                    const responseBody = await getHttp2Body(proxiedRequest);
                    expect(responseBody.toString('utf8')).to.equal("Remote HTTP2 response!");

                    await cleanup(proxiedClient, client);
                });

                it("reformats forwarded request headers for HTTP/1.1", async () => {
                    const mockedEndpoint = await remoteServer.forGet('/mocked-endpoint')
                        .thenReply(200, "Remote HTTP2 response!");
                    await server.forGet(remoteServer.urlFor('/mocked-endpoint'))
                        .thenPassThrough();

                    const client = http2.connect(server.url);

                    const req = client.request({
                        ':method': 'CONNECT',
                        ':authority': `localhost:${remoteServer.port}`
                    });

                    // Initial response, so the proxy has set up our tunnel:
                    const responseHeaders = await getHttp2Response(req);
                    expect(responseHeaders[':status']).to.equal(200);

                    // We can now read/write to req as a raw TCP socket to remoteServer:
                    const proxiedClient = http2.connect(remoteServer.url, {
                        // Tunnel this request through the proxy stream
                        createConnection: () => req
                    });

                    const proxiedReq = proxiedClient.request({
                        ':path': '/mocked-endpoint',
                        'Cookie': 'a=b',
                        'cookie': 'b=c'
                    });
                    await getHttp2Response(proxiedReq);

                    const seenRequests = await mockedEndpoint.getSeenRequests();
                    expect(seenRequests.length).to.equal(1);

                    expect(seenRequests[0].headers).to.deep.equal({
                        'host': `localhost:${remoteServer.port}`, // Host replaces :authority
                        'cookie': 'a=b; b=c', // Concatenated automatically
                        // Nothing else is added, except where Node can't disable its defaults:
                        ...(!nodeSatisfies(DEFAULT_REQ_HEADERS_DISABLED)
                            ? { 'connection': defaultNodeConnectionHeader }
                            : {})
                    });

                    await cleanup(proxiedReq, proxiedClient, client);
                });

                it("reformats forwarded response headers for HTTP/1.1", async () => {
                    await remoteServer.forGet('/mocked-endpoint')
                        .thenReply(200, "Remote HTTP2 response!", {
                            'HEADER-KEY': 'HEADER-VALUE',
                            'Connection': 'close',
                            'TE': 'gzip',
                            'Host': 'example.com'
                        });
                    await server.forGet(remoteServer.urlFor('/mocked-endpoint'))
                        .thenPassThrough();

                    const client = http2.connect(server.url);

                    const req = client.request({
                        ':method': 'CONNECT',
                        ':authority': `localhost:${remoteServer.port}`
                    });

                    // Initial response, so the proxy has set up our tunnel:
                    const responseHeaders = await getHttp2Response(req);
                    expect(responseHeaders[':status']).to.equal(200);

                    // We can now read/write to req as a raw TCP socket to remoteServer:
                    const proxiedClient = http2.connect(remoteServer.url, {
                        // Tunnel this request through the proxy stream
                        createConnection: () => req
                    });

                    const proxiedRequest = proxiedClient.request({
                        ':path': '/mocked-endpoint',
                    });

                    const proxiedResponseHeaders = await getHttp2Response(proxiedRequest);

                    expect(
                        _.omit(proxiedResponseHeaders, ['date', http2.sensitiveHeaders])
                    ).to.deep.equal({
                        ':status': 200,
                        'header-key': 'HEADER-VALUE' // We lowercase all header keys
                        // Connection, TE & Host are omitted, as HTTP/2 doesn't use them
                    });

                    await cleanup(proxiedRequest, proxiedClient, client);
                });

                it("preserves duplicated-key HTTP/2 response headers", async () => {
                    const mockedEndpoint = await remoteServer.forGet('/mocked-endpoint')
                        .thenReply(200, "Remote HTTP2 response!", {
                            'set-cookie': ['a', 'b']
                        });
                    await server.forGet(remoteServer.urlFor('/mocked-endpoint'))
                        .thenPassThrough();

                    const client = http2.connect(server.url);

                    const req = client.request({
                        ':method': 'CONNECT',
                        ':authority': `localhost:${remoteServer.port}`
                    });

                    // Initial response, so the proxy has set up our tunnel:
                    const responseHeaders = await getHttp2Response(req);
                    expect(responseHeaders[':status']).to.equal(200);

                    // We can now read/write to req as a raw TCP socket to remoteServer:
                    const proxiedClient = http2.connect(remoteServer.url, {
                        // Tunnel this request through the proxy stream
                        createConnection: () => req
                    });

                    const proxiedReq = proxiedClient.request({
                        ':path': '/mocked-endpoint'
                    });
                    const response = await getHttp2Response(proxiedReq);

                    expect(response['set-cookie']).to.deep.equal(
                        ['a', 'b']
                    );

                    await cleanup(proxiedReq, proxiedClient, client);
                });
            });

        });

        describe("with TLS", () => {

            const server = getLocal({
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem'
                }
            });

            beforeEach(() => server.start());
            afterEach(() => server.stop());

            it("can respond to direct HTTP/2 requests", async () => {
                await server.forGet('/').thenReply(200, "HTTP2 response!");

                const client = http2.connect(server.url);

                const req = client.request();

                const responseHeaders = await getHttp2Response(req);
                expect(responseHeaders[':status']).to.equal(200);

                expect(client.alpnProtocol).to.equal('h2'); // HTTP/2 over TLS

                const responseBody = await getHttp2Body(req);
                expect(responseBody.toString('utf8')).to.equal("HTTP2 response!");

                await cleanup(client);
            });

            it("drops HTTP/1-only headers from mock responses", async () => {
                await server.forGet('/').thenReply(200, "HTTP2 response!", {
                    'Connection': 'keep-alive',
                    'Keep-Alive': 'timeout=5',
                    'Proxy-Connection': 'keep-alive',
                    'Transfer-Encoding': 'chunked',
                    'Upgrade': 'websocket',
                    'HTTP2-Settings': 'AAMAAABkAARAAAAAAAIAAAAA',
                    'TE': 'gzip',
                    'Other-Header': 'value'
                });

                const response = await http2DirectRequest(server, '/');

                expect(response.body.toString('utf8')).to.equal("HTTP2 response!");
                expect(_.omit(response.headers, Object.getOwnPropertySymbols(response.headers))).to.deep.equal({
                    ':status': 200,
                    'other-header': 'value'
                });
            });

            it("can send fixed responses with trailers, as for HTTP/1", async () => {
                const seenResponse = getDeferred<CompletedResponse>();
                await server.on('response', (res) => seenResponse.resolve(res));
                await server.forGet('/').thenReply(200, "HTTP2 response!", {
                    'Transfer-Encoding': 'chunked' // Required to send trailers over HTTP/1
                }, {
                    'Keep-Alive': 'timeout=5',
                    'Test-Trailer': 'trailer-value'
                });

                const response = await http2DirectRequest(server, '/');

                expect(response.headers[':status']).to.equal(200);
                expect(response.body.toString('utf8')).to.equal("HTTP2 response!");
                expect(_.omit(response.trailers, Object.getOwnPropertySymbols(response.trailers))).to.deep.equal({
                    'test-trailer': 'trailer-value'
                });
                expect((await seenResponse).rawTrailers).to.deep.equal([
                    ['Test-Trailer', 'trailer-value']
                ]);
            });

            it("drops HTTP/1-only trailers from callback responses", async () => {
                await server.forGet('/').thenCallback(() => ({
                    statusCode: 200,
                    body: "HTTP2 response!",
                    trailers: {
                        'Connection': 'close',
                        'Keep-Alive': 'timeout=5',
                        'Test-Trailer': 'trailer-value'
                    }
                }));

                const response = await http2DirectRequest(server, '/');

                expect(response.headers[':status']).to.equal(200);
                expect(response.body.toString('utf8')).to.equal("HTTP2 response!");
                expect(_.omit(response.trailers, Object.getOwnPropertySymbols(response.trailers))).to.deep.equal({
                    'test-trailer': 'trailer-value'
                });
            });

            it("exposes HTTP/2 request trailers", async () => {
                const seenTrailers = getDeferred<CompletedRequest['rawTrailers']>();
                await server.forPost('/').thenCallback((req) => {
                    seenTrailers.resolve(req.rawTrailers);
                    return { statusCode: 200 };
                });

                const client = http2.connect(server.url);
                try {
                    const req = client.request({ ':method': 'POST' }, { waitForTrailers: true });
                    req.once('wantTrailers', () => req.sendTrailers({ 'x-trailer': 'value' }));
                    req.end('body');

                    expect((await getHttp2Response(req))[':status']).to.equal(200);
                    expect(await seenTrailers).to.deep.equal([['x-trailer', 'value']]);
                } finally {
                    await cleanup(client);
                }
            });

            it("can respond to proxied HTTP/2 requests", async function() {
                await server.forGet('https://example.com/mocked-endpoint')
                    .thenReply(200, "Proxied HTTP2 response!");

                const client = http2.connect(server.url);

                const req = client.request({
                    ':method': 'CONNECT',
                    ':authority': 'example.com:443'
                });

                // Initial response, the proxy has set up our tunnel:
                const responseHeaders = await getHttp2Response(req);
                expect(responseHeaders[':status']).to.equal(200);

                // We can now read/write to req as a raw TCP socket to example.com:
                const proxiedClient = http2.connect('https://example.com', {
                     // Tunnel this request through the proxy stream
                    createConnection: () => tls.connect({
                        socket: req as any,
                        ALPNProtocols: ['h2']
                    })
                });

                const proxiedRequest = proxiedClient.request({
                    ':path': '/mocked-endpoint'
                });
                const proxiedResponse = await getHttp2Response(proxiedRequest);
                expect(proxiedResponse[':status']).to.equal(200);

                const responseBody = await getHttp2Body(proxiedRequest);
                expect(responseBody.toString('utf8')).to.equal("Proxied HTTP2 response!");

                await cleanup(proxiedClient, client);
            });

            it("should include request metadata in events for proxied HTTP/2 requests", async function() {
                let seenRequestPromise = getDeferred<CompletedRequest>();
                await server.on('request', (r) => seenRequestPromise.resolve(r));

                await server.forGet('https://example.com/mocked-endpoint')
                    .thenReply(200, "Proxied HTTP2 response!");

                const client = http2.connect(server.url);

                const req = client.request({
                    ':method': 'CONNECT',
                    ':authority': 'example.com:443'
                });

                // Initial response, the proxy has set up our tunnel:
                const responseHeaders = await getHttp2Response(req);
                expect(responseHeaders[':status']).to.equal(200);

                // We can now read/write to req as a raw TCP socket to example.com:
                const proxiedClient = http2.connect('https://example.com', {
                     // Tunnel this request through the proxy stream
                    createConnection: () => tls.connect({
                        socket: req as any,
                        ALPNProtocols: ['h2']
                    })
                });

                const proxiedRequest = proxiedClient.request({
                    ':path': '/mocked-endpoint'
                });
                await getHttp2Response(proxiedRequest);
                await getHttp2Body(proxiedRequest)

                const seenRequest = await seenRequestPromise;
                expect(seenRequest.method).to.equal('GET');
                expect(seenRequest.protocol).to.equal('https');
                expect(seenRequest.httpVersion).to.equal('2.0');
                expect(seenRequest.url).to.equal("https://example.com/mocked-endpoint");
                expect(seenRequest.remoteIpAddress).to.be.oneOf([
                    '::ffff:127.0.0.1', // IPv4 localhost
                    '::1' // IPv6 localhost
                ]);
                expect(seenRequest.remotePort).to.be.greaterThanOrEqual(32768);

                await cleanup(proxiedClient, client);
            });

            it("should include the client address in events for HTTPS tunnelled over cleartext HTTP/2", async () => {
                const seenRequestPromise = getDeferred<CompletedRequest>();
                await server.on('request', (r) => seenRequestPromise.resolve(r));
                await server.forGet('https://example.com/mocked-endpoint').thenReply(200);

                const client = http2.connect(`http://localhost:${server.port}`);
                const req = client.request({
                    ':method': 'CONNECT',
                    ':authority': 'example.com:443'
                });
                expect((await getHttp2Response(req))[':status']).to.equal(200);

                const proxiedClient = http2.connect('https://example.com', {
                    createConnection: () => tls.connect({
                        socket: req,
                        ALPNProtocols: ['h2']
                    })
                });
                const proxiedRequest = proxiedClient.request({ ':path': '/mocked-endpoint' });
                await getHttp2Response(proxiedRequest);
                await getHttp2Body(proxiedRequest);

                const seenRequest = await seenRequestPromise;
                expect(seenRequest.url).to.equal('https://example.com/mocked-endpoint');
                expect(seenRequest.remoteIpAddress).to.be.oneOf([
                    '::ffff:127.0.0.1', // IPv4 localhost
                    '::1' // IPv6 localhost
                ]);
                expect(seenRequest.remotePort).to.be.greaterThanOrEqual(32768);

                await cleanup(proxiedClient, client);
            });

            it("should include response metadata in events for proxied HTTP/2 responses", async function() {
                let seenResponsePromise = getDeferred<CompletedResponse>();
                await server.on('response', (r) => seenResponsePromise.resolve(r));

                await server.forGet('https://example.com/mocked-endpoint')
                    .thenReply(200, "Proxied HTTP2 response!", {
                        'TEST-header': 'value'
                    });

                const client = http2.connect(server.url);

                const req = client.request({
                    ':method': 'CONNECT',
                    ':authority': 'example.com:443'
                });

                // Initial response, the proxy has set up our tunnel:
                const responseHeaders = await getHttp2Response(req);
                expect(responseHeaders[':status']).to.equal(200);

                // We can now read/write to req as a raw TCP socket to example.com:
                const proxiedClient = http2.connect('https://example.com', {
                     // Tunnel this request through the proxy stream
                    createConnection: () => tls.connect({
                        socket: req as any,
                        ALPNProtocols: ['h2']
                    })
                });

                const proxiedRequest = proxiedClient.request({
                    ':path': '/mocked-endpoint'
                });
                await getHttp2Response(proxiedRequest);
                await getHttp2Body(proxiedRequest)

                const seenResponse = await seenResponsePromise;
                expect(seenResponse.statusCode).to.equal(200);
                expect(seenResponse.statusMessage).to.equal('');
                expect(seenResponse.headers).to.deep.equal({
                    ':status': '200',
                    'test-header': 'value'
                });
                expect(seenResponse.rawHeaders).to.deep.equal([
                    [':status', '200'],
                    ['test-header', 'value']
                ]);
                expect(await seenResponse.body.getText()).to.equal('Proxied HTTP2 response!');

                await cleanup(proxiedClient, client);
            });

            it("can respond to HTTP1-proxied HTTP/2 requests", async function() {
                await server.forGet('https://example.com/mocked-endpoint')
                    .thenReply(200, "Proxied HTTP2 response!");

                // Get an HTTP/1.1 tunnel:
                const req = https.request({
                    method: 'CONNECT',
                    host: 'localhost',
                    port: server.port,
                    path: 'example.com'
                });
                req.end();

                const tunnelledSocket = await new Promise<net.Socket>((resolve) => {
                    req.on('connect', (_res, socket) => resolve(socket));
                });

                // We can now read/write to our raw TCP socket to example.com:
                const client = http2.connect('https://example.com', {
                    // Tunnel this request through the HTTP/1.1 tunnel, via TLS:
                    createConnection: () => tls.connect({
                        socket: tunnelledSocket,
                        ALPNProtocols: ['h2']
                    })
                });

                const proxiedRequest = client.request({
                    ':path': '/mocked-endpoint'
                });
                const proxiedResponse = await getHttp2Response(proxiedRequest);
                expect(proxiedResponse[':status']).to.equal(200);

                const responseBody = await getHttp2Body(proxiedRequest);
                expect(responseBody.toString('utf8')).to.equal("Proxied HTTP2 response!");

                await cleanup(tunnelledSocket);
            });

            describe("to an HTTP/2-only target", () => {

                let seenPaths: string[] = [];

                const http2Server = makeDestroyable(http2.createSecureServer({
                    allowHTTP1: false,
                    key: fs.readFileSync('./test/fixtures/test-ca.key'),
                    cert: fs.readFileSync('./test/fixtures/test-ca.pem')
                }, (req, res) => {
                    seenPaths.push(req.headers[':path']!);
                    res.writeHead(200);
                    res.end("Real HTTP/2 response");
                }));

                let targetPort: number;

                beforeEach(async () => {
                    targetPort = await getPort();

                    await new Promise<void>(async (resolve, reject) => {
                        http2Server.on('error', reject);
                        http2Server.listen(targetPort, resolve);
                    });
                });

                afterEach(() => {
                    seenPaths = [];
                    return http2Server.destroy();
                });

                it("can pass through end-to-end HTTP/2", async function () {
                    await server.forGet(`https://localhost:${targetPort}/`)
                        .thenPassThrough({ ignoreHostHttpsErrors: ['localhost'] });

                    const client = http2.connect(server.url);

                    const req = client.request({
                        ':method': 'CONNECT',
                        ':authority': `localhost:${targetPort}`
                    });

                    // Initial response, the proxy has set up our tunnel:
                    const responseHeaders = await getHttp2Response(req);
                    expect(responseHeaders[':status']).to.equal(200);

                    // We can now read/write to req as a raw TCP socket to our target server
                    const proxiedClient = http2.connect(`https://localhost:${targetPort}`, {
                         // Tunnel this request through the proxy stream
                        createConnection: () => tls.connect({
                            socket: req as any,
                            ALPNProtocols: ['h2']
                        })
                    });

                    const proxiedRequest = proxiedClient.request({
                        ':path': '/'
                    });
                    const proxiedResponse = await getHttp2Response(proxiedRequest);
                    expect(proxiedResponse[':status']).to.equal(200);

                    const responseBody = await getHttp2Body(proxiedRequest);
                    expect(responseBody.toString('utf8')).to.equal("Real HTTP/2 response");

                    await cleanup(proxiedClient, client);
                });

                it("passes through request paths unmodified", async function () {
                    const rawPath = '/a/../b/./c/%2e%2e/d\\e|f{g}?h=../i';

                    await server.forAnyRequest()
                        .thenPassThrough({ ignoreHostHttpsErrors: ['localhost'] });

                    const seenRequest = getDeferred<CompletedRequest>();
                    await server.on('request', (req) => seenRequest.resolve(req));

                    const client = http2.connect(server.url);

                    const req = client.request({
                        ':method': 'CONNECT',
                        ':authority': `localhost:${targetPort}`
                    });

                    const responseHeaders = await getHttp2Response(req);
                    expect(responseHeaders[':status']).to.equal(200);

                    const proxiedClient = http2.connect(`https://localhost:${targetPort}`, {
                        createConnection: () => tls.connect({
                            socket: req,
                            ALPNProtocols: ['h2']
                        })
                    });

                    const proxiedRequest = proxiedClient.request({
                        ':path': rawPath
                    });
                    const proxiedResponse = await getHttp2Response(proxiedRequest);
                    expect(proxiedResponse[':status']).to.equal(200);
                    await getHttp2Body(proxiedRequest);

                    expect(seenPaths).to.deep.equal([rawPath]);
                    expect((await seenRequest).url).to.equal(`https://localhost:${targetPort}${rawPath}`);

                    await cleanup(proxiedClient, client);
                });

                it("can pass through HTTP/2 with duplicate single-value request headers", async function () {
                    if (!nodeSatisfies(">=25.7.0")) this.skip();

                    await server.forGet(`https://localhost:${targetPort}/`)
                        .thenPassThrough({ ignoreHostHttpsErrors: ['localhost'] });

                    const client = http2.connect(server.url);

                    const req = client.request({
                        ':method': 'CONNECT',
                        ':authority': `localhost:${targetPort}`
                    });

                    // Initial response, the proxy has set up our tunnel:
                    const responseHeaders = await getHttp2Response(req);
                    expect(responseHeaders[':status']).to.equal(200);

                    // We can now read/write to req as a raw TCP socket to our target server
                    const proxiedClient = http2.connect(`https://localhost:${targetPort}`, {
                         // Tunnel this request through the proxy stream
                        createConnection: () => tls.connect({
                            socket: req as any,
                            ALPNProtocols: ['h2']
                        }),
                        // Allow the test client to send duplicate single-value headers:
                        strictSingleValueFields: false
                    } as any);

                    const proxiedRequest = proxiedClient.request({
                        ':path': '/',
                        'user-agent': ['agent-1', 'agent-2'] as any
                    });
                    const proxiedResponse = await getHttp2Response(proxiedRequest);
                    expect(proxiedResponse[':status']).to.equal(200);

                    const responseBody = await getHttp2Body(proxiedRequest);
                    expect(responseBody.toString('utf8')).to.equal("Real HTTP/2 response");

                    await cleanup(proxiedClient, client);
                });

            });

            describe("sending responses with no body", () => {

                interface FramedResponse {
                    headers: http2.IncomingHttpHeaders;
                    // Whether END_STREAM was set on the response's HEADERS frame:
                    headersEnded: boolean;
                    body: string;
                    trailers?: http2.IncomingHttpHeaders;
                    rstCode?: number;
                }

                function sendRequest(
                    client: http2.ClientHttp2Session,
                    path: string,
                    onResponse?: () => void
                ) {
                    return new Promise<FramedResponse>((resolve, reject) => {
                        const req = client.request({
                            ':method': 'POST',
                            ':path': path,
                            'content-type': 'application/grpc',
                            'te': 'trailers'
                        }, { endStream: true });

                        const result: FramedResponse = { headers: {}, headersEnded: false, body: '' };
                        req.on('response', (headers, flags) => {
                            result.headers = headers;
                            result.headersEnded = (flags & http2.constants.NGHTTP2_FLAG_END_STREAM) !== 0;
                            onResponse?.();
                        });
                        req.on('trailers', (trailers) => { result.trailers = trailers; });
                        req.setEncoding('utf8');
                        req.on('data', (chunk: string) => { result.body += chunk; });
                        req.on('error', reject);
                        req.on('close', () => resolve({ ...result, rstCode: req.rstCode }));
                    });
                }

                const grpcError = {
                    'content-type': 'application/grpc',
                    'grpc-status': '5',
                    'grpc-message': 'not%20found'
                };

                describe("from a callback", () => {

                    async function callbackResponse(result: requestSteps.CallbackResponseMessageResult) {
                        await server.forPost('/svc.Service/Method').thenCallback(() => result);
                        const client = http2.connect(server.url);
                        try {
                            return await sendRequest(client, '/svc.Service/Method');
                        } finally {
                            await cleanup(client);
                        }
                    }

                    it("sends headers alone as a single HEADERS frame with END_STREAM", async () => {
                        const response = await callbackResponse({ statusCode: 200, headers: grpcError });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers[':status']).to.equal(200);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.headers['grpc-message']).to.equal('not%20found');
                        expect(response.body).to.equal('');
                        expect(response.trailers).to.equal(undefined);
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("sends an empty raw body as headers alone too", async () => {
                        const response = await callbackResponse({
                            statusCode: 200,
                            headers: grpcError,
                            rawBody: Buffer.alloc(0)
                        });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("sends an empty body as headers alone too", async () => {
                        const response = await callbackResponse({
                            statusCode: 200,
                            headers: grpcError,
                            body: ''
                        });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("still sends trailers after an empty raw body", async () => {
                        const response = await callbackResponse({
                            statusCode: 200,
                            headers: { 'content-type': 'application/grpc' },
                            rawBody: Buffer.alloc(0),
                            trailers: { 'grpc-status': '0' }
                        });

                        expect(response.headersEnded).to.equal(false);
                        expect(response.trailers?.['grpc-status']).to.equal('0');
                    });

                    it("still sends a non-empty raw body after the headers", async () => {
                        const response = await callbackResponse({
                            statusCode: 200,
                            headers: { 'content-type': 'text/plain' },
                            rawBody: Buffer.from('hello')
                        });

                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('hello');
                    });

                    it("treats empty trailers as no trailers", async () => {
                        const response = await callbackResponse({
                            statusCode: 200,
                            headers: grpcError,
                            trailers: {}
                        });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.trailers).to.equal(undefined);
                    });

                    it("still sends trailers after the headers", async () => {
                        const response = await callbackResponse({
                            statusCode: 200,
                            headers: { 'content-type': 'application/grpc' },
                            trailers: { 'grpc-status': '5' }
                        });
                        expect(response.headersEnded).to.equal(false);
                        expect(response.headers['grpc-status']).to.equal(undefined);
                        expect(response.trailers?.['grpc-status']).to.equal('5');
                    });
                });

                describe("from a fixed response", () => {

                    it("sends headers alone as a single HEADERS frame with END_STREAM", async () => {
                        await server.forPost('/svc.Service/Method').thenReply(200, '', grpcError);
                        const client = http2.connect(server.url);
                        try {
                            const response = await sendRequest(client, '/svc.Service/Method');
                            expect(response.headersEnded).to.equal(true);
                            expect(response.headers['grpc-status']).to.equal('5');
                        } finally {
                            await cleanup(client);
                        }
                    });

                    it("treats empty trailers as no trailers", async () => {
                        await server.forPost('/svc.Service/Method').thenReply(200, '', grpcError, {});
                        const client = http2.connect(server.url);
                        try {
                            const response = await sendRequest(client, '/svc.Service/Method');
                            expect(response.headersEnded).to.equal(true);
                            expect(response.trailers).to.equal(undefined);
                        } finally {
                            await cleanup(client);
                        }
                    });

                    it("still sends trailers after the headers when there's no body", async () => {
                        await server.forPost('/svc.Service/Method').thenReply(200, '', {
                            'content-type': 'application/grpc',
                            'transfer-encoding': 'chunked' // Required for trailers, dropped for HTTP/2
                        }, { 'grpc-status': '0' });
                        const client = http2.connect(server.url);
                        try {
                            const response = await sendRequest(client, '/svc.Service/Method');
                            expect(response.headersEnded).to.equal(false);
                            expect(response.body).to.equal('');
                            expect(response.trailers?.['grpc-status']).to.equal('0');
                        } finally {
                            await cleanup(client);
                        }
                    });

                });

                describe("from a file", () => {

                    async function fileResponse(filePath: string) {
                        await server.forPost('/svc.Service/Method').thenFromFile(200, filePath, grpcError);
                        const client = http2.connect(server.url);
                        try {
                            return await sendRequest(client, '/svc.Service/Method');
                        } finally {
                            await cleanup(client);
                        }
                    }

                    it("sends an empty file as a single HEADERS frame with END_STREAM", async () => {
                        const response = await fileResponse('./test/fixtures/empty-file.txt');
                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("still sends a non-empty file after the headers", async () => {
                        const response = await fileResponse('./test/fixtures/response-file.txt');
                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal(
                            await fs.promises.readFile('./test/fixtures/response-file.txt', 'utf8')
                        );
                    });
                });

                describe("passed through from an HTTP/2 target", () => {

                    const targetServer = makeDestroyable(http2.createSecureServer({
                        allowHTTP1: false,
                        key: fs.readFileSync('./test/fixtures/test-ca.key'),
                        cert: fs.readFileSync('./test/fixtures/test-ca.pem')
                    }));

                    let endTargetResponse = () => {};

                    targetServer.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
                        const path = headers[':path'];
                        if (path === '/headers-only') {
                            stream.respond({ ':status': 200, ...grpcError }, { endStream: true });
                        } else if (path === '/empty-with-trailers') {
                            stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
                            stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
                            stream.end();
                        } else if (path === '/empty-data') {
                            // HEADERS, then an empty DATA frame with END_STREAM:
                            stream.respond({ ':status': 200, ...grpcError });
                            stream.end();
                        } else if (path === '/body') {
                            stream.respond({ ':status': 200, 'content-type': 'text/plain' });
                            stream.end('hello');
                        } else if (path === '/end-when-asked') {
                            stream.respond({ ':status': 200, 'content-type': 'text/plain' });
                            endTargetResponse = () => stream.end();
                        } else {
                            stream.respond({ ':status': 404 }, { endStream: true });
                        }
                    });

                    let targetPort: number;

                    beforeEach(async () => {
                        targetPort = await getPort();
                        targetServer.listen(targetPort);
                        await once(targetServer, 'listening');
                    });

                    afterEach(() => targetServer.destroy());

                    async function proxiedResponse(
                        path: string,
                        onResponse?: () => void,
                        options: Omit<requestSteps.PassThroughStepOptions, 'ignoreHostHttpsErrors'> = {}
                    ) {
                        await server.forAnyRequest().thenPassThrough({ ...options, ignoreHostHttpsErrors: ['localhost'] });

                        const client = http2.connect(server.url);
                        const tunnel = client.request({
                            ':method': 'CONNECT',
                            ':authority': `localhost:${targetPort}`
                        });
                        expect((await getHttp2Response(tunnel))[':status']).to.equal(200);

                        const proxiedClient = http2.connect(`https://localhost:${targetPort}`, {
                            createConnection: () => tls.connect({
                                socket: tunnel,
                                ALPNProtocols: ['h2']
                            })
                        });
                        try {
                            return await sendRequest(proxiedClient, path, onResponse);
                        } finally {
                            await cleanup(proxiedClient, client);
                        }
                    }

                    it("sends a response the target ended with its headers in the same way", async () => {
                        const response = await proxiedResponse('/headers-only');

                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers[':status']).to.equal(200);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("still ends with the headers when beforeResponse leaves the response as it was", async () => {
                        // beforeResponse reads the whole (empty) body, so it's sent from a buffer:
                        const response = await proxiedResponse('/headers-only', undefined, {
                            beforeResponse: () => ({})
                        });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("still sends trailers after an empty body read by beforeResponse", async () => {
                        const response = await proxiedResponse('/empty-with-trailers', undefined, {
                            beforeResponse: () => ({})
                        });

                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('');
                        expect(response.trailers?.['grpc-status']).to.equal('0');
                    });

                    it("still sends a body read by beforeResponse after the headers", async () => {
                        const response = await proxiedResponse('/body', undefined, {
                            beforeResponse: () => ({})
                        });

                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('hello');
                    });

                    it("still sends an empty body the target sent as DATA after the headers", async () => {
                        const response = await proxiedResponse('/empty-data');

                        expect(response.headersEnded).to.equal(false);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("still sends an empty body the target sent as DATA after the headers when read by beforeResponse", async () => {
                        const response = await proxiedResponse('/empty-data', undefined, {
                            beforeResponse: () => ({})
                        });

                        expect(response.headersEnded).to.equal(false);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("ends with the headers when beforeResponse replaces an empty body with nothing", async () => {
                        const response = await proxiedResponse('/empty-data', undefined, {
                            beforeResponse: () => ({ body: '' })
                        });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                    });

                    it("ends with the headers when beforeResponse replaces a headers-only response with nothing", async () => {
                        const response = await proxiedResponse('/headers-only', undefined, {
                            beforeResponse: () => ({ body: '' })
                        });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                    });

                    it("still sends trailers when beforeResponse replaces a body with nothing", async () => {
                        const response = await proxiedResponse('/empty-with-trailers', undefined, {
                            beforeResponse: () => ({ body: '' })
                        });

                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('');
                        expect(response.trailers?.['grpc-status']).to.equal('0');
                    });

                    it("ends with the headers when beforeResponse replaces a body with nothing", async () => {
                        const response = await proxiedResponse('/body', undefined, {
                            beforeResponse: () => ({ body: '' })
                        });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("ends with the headers when a transform replaces a body with nothing", async () => {
                        const response = await proxiedResponse('/body', undefined, {
                            transformResponse: { replaceBody: '' }
                        });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("doesn't hold back headers until a slow response ends", async () => {
                        // The target only ends once the client has the headers, so holding them back hangs:
                        const response = await proxiedResponse('/end-when-asked', () => endTargetResponse());
                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('');
                    });
                });

                describe("passed through from an HTTP/1.1 target", () => {

                    const targetServer = makeDestroyable(http.createServer((req, res) => {
                        if (req.url === '/empty') {
                            res.writeHead(200, { ...grpcError, 'content-length': '0' });
                            res.end();
                        } else if (req.url === '/chunked-empty') {
                            // An empty chunked body: its end is only known when the last chunk arrives
                            res.writeHead(200, { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' });
                            res.end();
                        } else if (req.url === '/no-content') {
                            res.writeHead(204);
                            res.end();
                        } else {
                            res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '5' });
                            res.end('hello');
                        }
                    }));

                    let targetPort: number;

                    beforeEach(async () => {
                        targetPort = await getPort();
                        targetServer.listen(targetPort);
                        await once(targetServer, 'listening');
                    });

                    afterEach(() => targetServer.destroy());

                    async function forwardedResponse(
                        path: string,
                        options: requestSteps.PassThroughStepOptions = {}
                    ) {
                        await server.forAnyRequest().thenForwardTo(`http://localhost:${targetPort}`, options);
                        const client = http2.connect(server.url);
                        try {
                            return await sendRequest(client, path);
                        } finally {
                            await cleanup(client);
                        }
                    }

                    it("sends a response with an empty body as a single HEADERS frame with END_STREAM", async () => {
                        const response = await forwardedResponse('/empty');

                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers[':status']).to.equal(200);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("drops a content-length when a transform replaces the status with a 204", async () => {
                        const response = await forwardedResponse('/body', {
                            transformResponse: { replaceStatus: 204 }
                        });

                        expect(response.headers[':status']).to.equal(204);
                        expect(response.headers['content-length']).to.equal(undefined);
                        expect(response.headersEnded).to.equal(true);
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("drops a content-length when beforeResponse replaces the status with a 204", async () => {
                        const response = await forwardedResponse('/body', {
                            beforeResponse: () => ({ statusCode: 204 })
                        });

                        expect(response.headers[':status']).to.equal(204);
                        expect(response.headers['content-length']).to.equal(undefined);
                        expect(response.headersEnded).to.equal(true);
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("drops a content-length with any case when beforeResponse replaces the status with a 204", async () => {
                        const response = await forwardedResponse('/body', {
                            beforeResponse: () => ({ statusCode: 204, headers: { 'Content-Length': '5' } })
                        });

                        expect(response.headers[':status']).to.equal(204);
                        expect(response.headers['content-length']).to.equal(undefined);
                        expect(response.headersEnded).to.equal(true);
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("drops a content-length when a transform adds one to a 204", async () => {
                        const response = await forwardedResponse('/no-content', {
                            transformResponse: { updateHeaders: { 'content-length': '5' } }
                        });

                        expect(response.headers[':status']).to.equal(204);
                        expect(response.headers['content-length']).to.equal(undefined);
                        expect(response.headersEnded).to.equal(true);
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("sends a body from a transform that replaces a 204's status", async () => {
                        const response = await forwardedResponse('/no-content', {
                            transformResponse: { replaceStatus: 200, replaceBody: 'replaced' }
                        });

                        expect(response.headers[':status']).to.equal(200);
                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('replaced');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("sends a body from beforeResponse that replaces a 204's status", async () => {
                        const response = await forwardedResponse('/no-content', {
                            beforeResponse: () => ({ statusCode: 200, body: 'replaced' })
                        });

                        expect(response.headers[':status']).to.equal(200);
                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('replaced');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("still ends an empty chunked body after the headers, once it has ended", async () => {
                        const response = await forwardedResponse('/chunked-empty');
                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("still ends with the headers when the empty body was read by beforeResponse", async () => {
                        const response = await forwardedResponse('/empty', { beforeResponse: () => ({}) });

                        expect(response.headersEnded).to.equal(true);
                        expect(response.headers['grpc-status']).to.equal('5');
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("still ends an empty chunked body after the headers when read by beforeResponse", async () => {
                        const response = await forwardedResponse('/chunked-empty', { beforeResponse: () => ({}) });

                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('');
                        expect(response.rstCode).to.equal(http2.constants.NGHTTP2_NO_ERROR);
                    });

                    it("reports the client request's httpVersion in beforeResponse", async () => {
                        let seenHttpVersion: string | undefined;
                        await forwardedResponse('/body', {
                            beforeResponse: (_res, req) => {
                                seenHttpVersion = req.httpVersion;
                            }
                        });

                        expect(seenHttpVersion).to.equal('2.0');
                    });

                    it("still sends a body after the headers", async () => {
                        const response = await forwardedResponse('/body');
                        expect(response.headersEnded).to.equal(false);
                        expect(response.body).to.equal('hello');
                    });
                });
            });

            describe("to a lenient HTTP/2 target accepting duplicate single-value headers", () => {

                // Upstream HTTP/2 server with strictSingleValueFields disabled, so it can
                // receive duplicate single-value request headers and send duplicate
                // single-value response headers (e.g. x-content-type-options).
                const lenientH2Server = makeDestroyable(http2.createSecureServer({
                    allowHTTP1: false,
                    key: fs.readFileSync('./test/fixtures/test-ca.key'),
                    cert: fs.readFileSync('./test/fixtures/test-ca.pem'),
                    strictSingleValueFields: false
                } as any));

                // Use the low-level stream API to bypass the compat-layer header
                // validation and directly emit duplicate single-value headers.
                lenientH2Server.on('stream', (stream: http2.ServerHttp2Stream, headers: any, flags: number, rawHeaders: string[]) => {
                    // Capture the values we received for x-test-header (from rawHeaders,
                    // since the compat-style headers object collapses duplicates) and
                    // echo them back so the test can verify request-direction duplicates.
                    const received: string[] = [];
                    for (let i = 0; i < rawHeaders.length; i += 2) {
                        if (rawHeaders[i].toLowerCase() === 'x-test-header') {
                            received.push(rawHeaders[i + 1]);
                        }
                    }

                    stream.respond({
                        ':status': 200,
                        'x-received-test-header': JSON.stringify(received),
                        // Duplicate single-value response header to test response direction:
                        'x-content-type-options': ['nosniff', 'nosniff']
                    } as any);
                    stream.end("Real HTTP/2 response");
                });

                let targetPort: number;

                beforeEach(async () => {
                    targetPort = await getPort();
                    await new Promise<void>((resolve, reject) => {
                        lenientH2Server.on('error', reject);
                        lenientH2Server.listen(targetPort, resolve);
                    });
                });

                afterEach(() => lenientH2Server.destroy());

                it("preserves duplicate single-value headers in both directions", async function () {
                    if (!nodeSatisfies(">=24.15.0")) this.skip();

                    await server.forGet(`https://localhost:${targetPort}/`)
                        .thenPassThrough({ ignoreHostHttpsErrors: ['localhost'] });

                    const client = http2.connect(server.url);

                    const req = client.request({
                        ':method': 'CONNECT',
                        ':authority': `localhost:${targetPort}`
                    });

                    const responseHeaders = await getHttp2Response(req);
                    expect(responseHeaders[':status']).to.equal(200);

                    const proxiedClient = http2.connect(`https://localhost:${targetPort}`, {
                        createConnection: () => tls.connect({
                            socket: req as any,
                            ALPNProtocols: ['h2']
                        }),
                        // Allow the test client to send duplicate single-value headers:
                        strictSingleValueFields: false
                    } as any);

                    const proxiedRequest = proxiedClient.request({
                        ':path': '/',
                        'x-test-header': ['value-1', 'value-2'] as any
                    });

                    // Capture both parsed headers and rawHeaders, since the parsed
                    // headers object collapses duplicate single-value fields.
                    const responseInfo = await new Promise<{
                        headers: http2.IncomingHttpHeaders & http2.IncomingHttpStatusHeader,
                        rawHeaders: string[]
                    }>((resolve, reject) => {
                        proxiedRequest.on('response', (headers, _flags, rawHeaders) => {
                            resolve({ headers, rawHeaders });
                        });
                        proxiedRequest.on('error', reject);
                    });

                    expect(responseInfo.headers[':status']).to.equal(200);

                    // Request direction: both header values must reach upstream.
                    expect(responseInfo.headers['x-received-test-header']).to.equal(
                        JSON.stringify(['value-1', 'value-2'])
                    );

                    // Response direction: duplicate single-value response header
                    // must reach the test client, with both copies preserved on the wire.
                    const ctoValues: string[] = [];
                    for (let i = 0; i < responseInfo.rawHeaders.length; i += 2) {
                        if (responseInfo.rawHeaders[i].toLowerCase() === 'x-content-type-options') {
                            ctoValues.push(responseInfo.rawHeaders[i + 1]);
                        }
                    }
                    expect(ctoValues).to.deep.equal(['nosniff', 'nosniff']);

                    const responseBody = await getHttp2Body(proxiedRequest);
                    expect(responseBody.toString('utf8')).to.equal("Real HTTP/2 response");

                    await cleanup(proxiedClient, client);
                });

            });

        });

    });
});