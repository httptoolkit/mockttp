import { Buffer } from 'buffer';
import * as https from 'https';
import * as http2 from 'http2';
import * as net from 'net';
import * as fs from 'fs/promises';
import * as zlib from 'zlib';

import _ from 'lodash';
import getPort from 'get-port';
import request from 'request-promise-native';

import { getLocal, Mockttp, CompletedResponse, RuleEvent } from "../../..";
import {
    expect,
    nodeOnly,
    getDeferred,
    http2ProxyRequest,
    makeDestroyable,
    DestroyableServer,
    ignoreNetworkError,
    openRawTlsSocket,
    sendRawRequest,
    delay
} from "../../test-utils";
import { getCA } from "../../../src/util/certificates";
import { streamToBuffer } from "../../../src/util/buffer-utils";

const INITIAL_ENV = _.cloneDeep(process.env);

nodeOnly(() => {
    describe("Mockttp when used as an HTTPS proxy", function () {

        let server = getLocal({
            https: {
                keyPath: './test/fixtures/test-ca.key',
                certPath: './test/fixtures/test-ca.pem'
            }
        });

        let remoteServer = getLocal();

        beforeEach(async () => {
            await remoteServer.start();
            await server.start();
            process.env = _.merge({}, process.env, server.proxyEnv);
        });

        afterEach(async () => {
            await server.stop();
            await remoteServer.stop();
            process.env = INITIAL_ENV;
        });

        describe("using request + process.env", () => {
            it("should mock proxied HTTP", async () => {
                await server.forGet("http://example.com/endpoint").thenReply(200, "mocked data");

                let response = await request.get("http://example.com/endpoint");
                expect(response).to.equal("mocked data");
            });

            it("should mock proxied HTTPS", async () => {
                await server.forGet("https://example.com/endpoint").thenReply(200, "mocked data");

                let response = await request.get("https://example.com/endpoint");
                expect(response).to.equal("mocked data");
            });

            it("should mock proxied traffic ignoring the protocol", async () => {
                await server.forGet("example.com/endpoint").thenReply(200, "mocked data");

                expect(
                    await request.get("https://example.com/endpoint")
                ).to.equal("mocked data");
                expect(
                    await request.get("http://example.com/endpoint")
                ).to.equal("mocked data");
            });

            it("should mock proxied HTTPS with a specific port", async () => {
                await server.forGet("https://example.com:1234/endpoint").thenReply(200, "mocked data");

                let response = await request.get("https://example.com:1234/endpoint");
                expect(response).to.equal("mocked data");
            });

            it("should pass through HTTPS with a non-Node.js TLS fingerprint", async function () {
                this.timeout(5000); // External service, can be slow

                await server.forAnyRequest().thenPassThrough();

                let response = await ignoreNetworkError( // External service, can be unreliable, c'est la vie
                    request.get("https://testserver.host/tls/fingerprint"),
                    { context: this, timeout: 4000 }
                );

                const ja4 = JSON.parse(response).ja4;

                // The JA4 of Mockttp's emulated (Firefox-ish) upstream fingerprint - deliberately
                // not a common Node.js fingerprint. It varies with the bundled OpenSSL (1.1.1 lacks
                // the ffdhe supported-groups; 3.5 changes the cipher & extension set; 4.0 skips
                // padding), so there's one known value per OpenSSL generation:
                expect(ja4).be.oneOf([
                    't13d181100_796efca44d18_6acbe59d8432', // OpenSSL 1.1.1 (Node <=16)
                    't13d181100_796efca44d18_d2c0cc1cf7b4', // OpenSSL 3.0-3.4 (Node 17 to 24.4)
                    't13d171200_5b57614c22b0_248eb8cf00c0', // OpenSSL 3.5 (Node 24.5 to 26, & recent 22.x LTS)
                    't13d171100_5b57614c22b0_d7dbea6057f1'  // OpenSSL 4.0+ (Node 27+)
                ]);
            });

            it("should be able to pass socket metadata by proxy-auth username + password", async () => {
                process.env.HTTP_PROXY =
                    `https://metadata:{"tags":["http-proxy-tag"]}@localhost:${server.port}/`;

                const rule = await server.forAnyRequest().thenReply(200, "mocked data");

                let response = await request.get("http://example.com/endpoint");
                expect(response).to.equal("mocked data");

                const seenRequests = await rule.getSeenRequests();
                expect(seenRequests.length).to.equal(1);
                const seenRequest = seenRequests[0];
                expect(seenRequest.tags).to.deep.equal(["socket-metadata:http-proxy-tag"]);
            });

            it("should be able to pass socket metadata by proxy-auth username + base64url password", async () => {
                process.env.HTTP_PROXY =
                    `https://metadata:${
                        Buffer.from(JSON.stringify({"tags":["base64-http-proxy-tag"]})).toString('base64url')
                    }@localhost:${server.port}/`;

                const rule = await server.forAnyRequest().thenReply(200, "mocked data");

                let response = await request.get("http://example.com/endpoint");
                expect(response).to.equal("mocked data");

                const seenRequests = await rule.getSeenRequests();
                expect(seenRequests.length).to.equal(1);
                const seenRequest = seenRequests[0];
                expect(seenRequest.tags).to.deep.equal(["socket-metadata:base64-http-proxy-tag"]);
            });

            it("should be able to pass socket metadata by CONNECT username + password", async () => {
                process.env.HTTPS_PROXY =
                    `https://metadata:{"tags":["http-proxy-tag"]}@localhost:${server.port}/`;

                const rule = await server.forAnyRequest().thenReply(200, "mocked data");

                let response = await request.get("https://example.com/endpoint");
                expect(response).to.equal("mocked data");

                const seenRequests = await rule.getSeenRequests();
                expect(seenRequests.length).to.equal(1);
                const seenRequest = seenRequests[0];
                expect(seenRequest.tags).to.deep.equal(["socket-metadata:http-proxy-tag"]);
            });

            it("should be able to pass socket metadata by CONNECT username + base64url password", async () => {
                process.env.HTTPS_PROXY =
                    `https://metadata:${
                        Buffer.from(JSON.stringify({"tags":["base64-http-proxy-tag"]})).toString('base64url')
                    }@localhost:${server.port}/`;

                const rule = await server.forAnyRequest().thenReply(200, "mocked data");

                let response = await request.get("https://example.com/endpoint");
                expect(response).to.equal("mocked data");

                const seenRequests = await rule.getSeenRequests();
                expect(seenRequests.length).to.equal(1);
                const seenRequest = seenRequests[0];
                expect(seenRequest.tags).to.deep.equal(["socket-metadata:base64-http-proxy-tag"]);
            });

            describe("given an untrusted upstream certificate", () => {

                let badServer: Mockttp;
                let cert: Buffer;

                const certPath = './test/fixtures/untrusted-ca.pem';

                before(async () => {
                    cert = await fs.readFile(certPath);
                });

                beforeEach(async () => {
                    badServer = getLocal({
                        https: {
                            keyPath: './test/fixtures/untrusted-ca.key',
                            certPath
                        }
                    });
                    await badServer.start();
                });

                afterEach(() => badServer.stop());

                it("should refuse to pass through requests", async () => {
                    await badServer.forAnyRequest().thenReply(200);

                    await server.forAnyRequest().thenPassThrough();

                    let response = await request.get(badServer.url, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(502);
                });

                it("should tag failed passthrough requests", async () => {
                    await badServer.forAnyRequest().thenReply(200);
                    await server.forAnyRequest().thenPassThrough();

                    let responsePromise = getDeferred<CompletedResponse>();
                    await server.on('response', (r) => responsePromise.resolve(r));

                    await request.get(badServer.url).catch(() => {});

                    const seenResponse = await responsePromise;
                    expect(seenResponse.tags).to.deep.equal([
                        'passthrough-error:SELF_SIGNED_CERT_IN_CHAIN'
                    ]);
                });

                it("should allow passing through requests if the host is specifically listed", async () => {
                    await badServer.forAnyRequest().thenReply(200);

                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: ['localhost']
                    });

                    let response = await request.get(badServer.url, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(200);
                });

                it("should allow passing through requests if the IP host is specifically listed", async () => {
                    await badServer.forAnyRequest().thenReply(200);

                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: ['127.0.0.1']
                    });

                    // Can't use `request` here: it relies on `tunnel-agent`, which sets the TLS
                    // SNI servername to the target host - Node v25+ rejects SNI with an IP literal.
                    // Instead we CONNECT through the proxy ourselves and TLS without IP-literal SNI.
                    const proxyReq = https.request({
                        host: 'localhost',
                        port: server.port,
                        method: 'CONNECT',
                        path: `127.0.0.1:${badServer.port}`,
                        rejectUnauthorized: false
                    });
                    proxyReq.end();

                    const proxySocket = await new Promise<net.Socket>((resolve, reject) => {
                        proxyReq.once('connect', (res, socket) => {
                            if (res.statusCode !== 200) reject(new Error(`Proxy CONNECT failed: ${res.statusCode}`));
                            else resolve(socket);
                        });
                        proxyReq.once('error', reject);
                    });

                    const tlsSocket = await openRawTlsSocket(proxySocket, { rejectUnauthorized: false });
                    const response = await sendRawRequest(tlsSocket,
                        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${badServer.port}\r\nConnection: close\r\n\r\n`
                    );

                    expect(response).to.match(/^HTTP\/1\.1 200\b/);
                });

                it("should refuse to pass through requests if a non-matching host is listed", async () => {
                    await badServer.forAnyRequest().thenReply(200);

                    await server.forGet(badServer.urlFor('/')).thenPassThrough({
                        ignoreHostHttpsErrors: ['differenthost']
                    });

                    let response = await request.get(badServer.url, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(502);
                });

                it("should allow passing through requests if all the hosts are whitelisted", async () => {
                    await badServer.forAnyRequest().thenReply(200);

                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: true
                    });

                    let response = await request.get(badServer.url, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(200);
                });

                it("should allow passing through requests if the certificate is specifically listed", async () => {
                    await badServer.forAnyRequest().thenReply(200);

                    await server.forAnyRequest().thenPassThrough({
                        additionalTrustedCAs: [{ cert }]
                    });

                    let response = await request.get(badServer.url, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(200);
                });

                it("should allow passing through requests if the certificate path is specifically listed", async () => {
                    await badServer.forAnyRequest().thenReply(200);

                    await server.forAnyRequest().thenPassThrough({
                        additionalTrustedCAs: [{ certPath }]
                    });

                    let response = await request.get(badServer.url, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(200);
                });
            });

            describe("given an upstream certificate for a different hostname", () => {

                let target: DestroyableServer<https.Server>;
                let targetPort: number;

                beforeEach(async () => {
                    const ca = await getCA({
                        keyPath: './test/fixtures/test-ca.key',
                        certPath: './test/fixtures/test-ca.pem'
                    });
                    // Trusted and correctly signed, but only valid for 'localhost':
                    const cert = await ca.generateCertificate('localhost');

                    target = makeDestroyable(https.createServer(
                        { key: cert.key, cert: cert.cert },
                        (_req, res) => res.end('ok')
                    ));
                    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
                    targetPort = (target.address() as net.AddressInfo).port;
                });

                afterEach(() => target.destroy());

                it("should refuse to pass through requests", async () => {
                    // Connecting by IP, which the certificate says nothing about:
                    await server.forAnyRequest().thenForwardTo(`https://127.0.0.1:${targetPort}`);

                    const response = await request.get(`https://localhost:${targetPort}/`, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(502);
                    expect(response.body).to.contain('ERR_TLS_CERT_ALTNAME_INVALID');
                });
            });

            describe("given a TLSv1 upstream server", () => {

                let oldServerPort: number;
                let oldServer: DestroyableServer<https.Server>;

                beforeEach(async () => {
                    const caKey = await fs.readFile('./test/fixtures/test-ca.key');
                    const caCert = await fs.readFile('./test/fixtures/test-ca.pem');
                    const ca = await getCA({ key: caKey.toString(), cert: caCert.toString(), keyLength: 1024 });

                    const cert = await ca.generateCertificate('localhost');

                    oldServer = makeDestroyable(https.createServer({
                        ...cert,
                        minVersion: 'TLSv1',
                        maxVersion: 'TLSv1',
                        ciphers: 'DEFAULT@SECLEVEL=0'
                    }, (_req, res) => {
                        res.writeHead(200);
                        res.end('OK');
                    }));

                    oldServerPort = await getPort();
                    return new Promise<void>(async (resolve, reject) => {
                        oldServer.listen(oldServerPort, resolve);
                        oldServer.on('error', reject);
                    });
                });

                afterEach(() => {
                    if (oldServer) oldServer.destroy();
                });

                it("should refuse to pass through requests", async () => {
                    await server.forAnyRequest().thenPassThrough();

                    let response = await request.get(`https://localhost:${oldServerPort}`, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(502);
                    expect(response.body).to.include("SSL alert number 70");
                });

                it("should simulate a connection error if enabled", async () => {
                    await server.forAnyRequest().thenPassThrough({
                        simulateConnectionErrors: true
                    });

                    let result = await request.get(`https://localhost:${oldServerPort}`, {
                        resolveWithFullResponse: true,
                        simple: false
                    }).catch(e => e);

                    expect(result).to.be.instanceof(Error);
                    expect((result as any).message).to.include('ECONNRESET');
                });

                it("should tag failed requests", async () => {
                    await server.forAnyRequest().thenPassThrough();

                    let responsePromise = getDeferred<CompletedResponse>();
                    await server.on('response', (r) => responsePromise.resolve(r));

                    await request.get(`https://localhost:${oldServerPort}`).catch(() => {});

                    const seenResponse = await responsePromise;
                    expect(seenResponse.tags).to.deep.equal([
                        'passthrough-error:EPROTO',
                        'passthrough-tls-error:ssl-alert-70'
                    ]);
                });

                it("should allow passing through requests if the host is specifically listed", async () => {
                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: ['localhost']
                    });

                    let response = await request.get(`https://localhost:${oldServerPort}`, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(200);
                });

                it("should refuse to pass through requests if a non-matching host is listed", async () => {
                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: ['differenthost']
                    });

                    let response = await request.get(`https://localhost:${oldServerPort}`, {
                        resolveWithFullResponse: true,
                        simple: false
                    });

                    expect(response.statusCode).to.equal(502);
                });
            });

            describe("talking to a target server that requires a client cert", () => {
                let authenticatingServerPort: number;
                let authenticatingServer: DestroyableServer<https.Server>;

                beforeEach(async () => {
                    const key = await fs.readFile('./test/fixtures/test-ca.key');
                    const cert = await fs.readFile('./test/fixtures/test-ca.pem');

                    authenticatingServer = makeDestroyable(https.createServer({
                        key: key,
                        cert: cert,

                        rejectUnauthorized: true,
                        requestCert: true,
                        ca: [cert]
                    }, (_req, res) => {
                        res.writeHead(200);
                        res.end('OK');
                    }));

                    authenticatingServerPort = await getPort();
                    return new Promise<void>(async (resolve, reject) => {
                        authenticatingServer.listen(authenticatingServerPort, resolve);
                        authenticatingServer.on('error', reject);
                    });
                });

                afterEach(() => {
                    authenticatingServer.destroy();
                });

                it("uses the matching client certificate for the hostname", async () => {
                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: ['localhost'],
                        clientCertificateHostMap: {
                            [`localhost:${authenticatingServerPort}`]: {
                                pfx: await fs.readFile('./test/fixtures/test-ca.pfx'),
                                passphrase: 'test-passphrase'
                            }
                        }
                    });

                    let response = await request.get(`https://localhost:${authenticatingServerPort}/`);

                    expect(response).to.equal("OK");
                });

                it("uses a wildcard client certificate for the hostname", async () => {
                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: ['localhost'],
                        clientCertificateHostMap: {
                            ['*']: {
                                pfx: await fs.readFile('./test/fixtures/test-ca.pfx'),
                                passphrase: 'test-passphrase'
                            }
                        }
                    });

                    let response = await request.get(`https://localhost:${authenticatingServerPort}/`);

                    expect(response).to.equal("OK");
                });

                it("uses a hostname-specific client certificate in preference over a wildcard", async () => {
                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: ['localhost'],
                        clientCertificateHostMap: {
                            '*': { // If this were selected, it wouldn't work - passphrase is wrong
                                pfx: await fs.readFile('./test/fixtures/test-ca.pfx'),
                                passphrase: 'TOTALLY-WRONG-PASSPHRASE'
                            },
                            [`localhost:${authenticatingServerPort}`]: {
                                pfx: await fs.readFile('./test/fixtures/test-ca.pfx'),
                                passphrase: 'test-passphrase'
                            }
                        }
                    });

                    let response = await request.get(`https://localhost:${authenticatingServerPort}/`);

                    expect(response).to.equal("OK");
                });
            });
        });

        describe("when making HTTP/2 requests", () => {

            let http2Server: DestroyableServer<http2.Http2SecureServer>;
            let targetPort: number;

            beforeEach(async () => {
                http2Server = makeDestroyable(http2.createSecureServer({
                    allowHTTP1: false,
                    key: await fs.readFile('./test/fixtures/test-ca.key'),
                    cert: await fs.readFile('./test/fixtures/test-ca.pem')
                }, async (req, res) => {
                    res.writeHead(200, {
                        "received-url": req.url,
                        "received-method": req.method,
                        "received-headers": JSON.stringify(req.headers),
                        "received-body": (await streamToBuffer(req)).toString('utf8') || ''
                    });
                    res.addTrailers({ 'test-response-trailer': 'trailer-value' });
                    res.end("Real HTTP/2 response");
                }));

                targetPort = await getPort();

                await new Promise<void>(async (resolve, reject) => {
                    http2Server.on('error', reject);
                    http2Server.listen(targetPort, resolve);
                });
            });

            afterEach(() => http2Server.destroy());

            it("can pass through requests successfully", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost']
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}`);

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['received-url']).to.equal('/');
                expect(response.body.toString('utf8')).to.equal("Real HTTP/2 response");
            });

            it("can rewrite request & response headers and status with header-only hooks", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequestHeaders: (req) => ({
                        headers: { ...req.headers, 'x-request-hook': 'yes' }
                    }),
                    beforeResponseHeaders: (res) => ({
                        statusCode: 201,
                        headers: { ...res.headers, 'x-response-hook': 'yes' }
                    })
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}`);

                const receivedHeaders = JSON.parse(response.headers['received-headers'] as string);
                expect(receivedHeaders['x-request-hook']).to.equal('yes');
                expect(response.headers[':status']).to.equal(201);
                expect(response.headers['x-response-hook']).to.equal('yes');
                expect(response.body.toString('utf8')).to.equal("Real HTTP/2 response");
            });

            it("can replace an HTTP/2 request body with an empty string", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    transformRequest: { replaceBody: '' }
                });

                const response = await http2ProxyRequest(
                    server,
                    `https://localhost:${targetPort}`,
                    {
                        headers: { ':method': 'POST' },
                        requestBody: 'initial-body'
                    }
                );

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['received-body']).to.equal('');
            });

            it("does not report an abort when discarding a completed bodyless H2 response", async () => {
                await http2Server.destroy();
                http2Server = makeDestroyable(http2.createSecureServer({
                    key: await fs.readFile('./test/fixtures/test-ca.key'),
                    cert: await fs.readFile('./test/fixtures/test-ca.pem')
                }));
                http2Server.on('stream', (stream: http2.ServerHttp2Stream) => {
                    stream.respond({ ':status': 204 }, { endStream: false });
                    setImmediate(() => stream.end());
                });
                targetPort = await getPort();
                await new Promise<void>((resolve, reject) => {
                    http2Server.on('error', reject);
                    http2Server.listen(targetPort, resolve);
                });

                const ruleEvents: RuleEvent[] = [];
                await server.on('rule-event', (event) => ruleEvents.push(event));
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost']
                });

                const response = await http2ProxyRequest(
                    server,
                    `https://localhost:${targetPort}`
                );
                expect(response.headers[':status']).to.equal(204);

                await delay(20);
                expect(ruleEvents.map(({ eventType }) => eventType))
                    .not.to.include('passthrough-abort');
            });

            it("can pass through response trailers successfully", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost']
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}`, {
                    headers: { ':method': 'GET' }
                });

                expect(response.headers[':status']).to.equal(200);
                expect(response.trailers['test-response-trailer']).to.equal('trailer-value');
            });

            it("fails requests where a rule adds a header that HTTP/2 forbids, rather than changing them", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    transformRequest: {
                        updateHeaders: { 'connection': 'keep-alive' }
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}`);

                // This is the rule's mistake, not an upstream failure, so it's not a 502:
                expect(response.headers[':status']).to.equal(500);
                expect(response.body.toString('utf8')).to.include('ERR_HTTP2_INVALID_CONNECTION_HEADERS');
            });

            it("should return a 502 for failing upstream requests by default", async () => {
                await server.forAnyRequest().thenPassThrough();

                const response = await http2ProxyRequest(server, `https://example.invalid`);

                expect(response.headers[':status']).to.equal(502);
                expect(response.body.toString('utf8')).to.include("ENOTFOUND example.invalid");
            });

            it("should simulate connection errors for failing upstream requests if enabled", async () => {
                await server.forAnyRequest().thenPassThrough({
                    simulateConnectionErrors: true
                });

                const result = await http2ProxyRequest(server, `https://example.invalid`)
                    .catch(e => e);

                expect(result).to.be.instanceof(Error);
                expect((result as any).message).to.include('NGHTTP2_INTERNAL_ERROR');
            });

            it("can rewrite request URLs en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: (req) => {
                        expect(req.url).to.equal(`https://localhost:${targetPort}/initial-path`);

                        return {
                            url: req.url.replace('initial-path', 'replaced-path')
                        }
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/initial-path`);

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['received-url']).to.equal('/replaced-path');
            });

            it("can change the request method en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: (req) => {
                        expect(req.method).to.equal('GET');
                        return { method: 'POST' };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['received-method']).to.equal('POST');
            });

            it("can rewrite request headers en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: (req) => {
                        expect(req.headers).to.deep.equal({
                            ':scheme': 'https',
                            ':authority': `localhost:${targetPort}`,
                            ':method': 'GET',
                            ':path': '/'
                        });

                        return {
                            headers: {
                                'replacement-req-header': 'injected-value'
                            }
                        }
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(200);

                const serverReceivedHeaders = JSON.parse(response.headers['received-headers'] as string);
                expect(serverReceivedHeaders['replacement-req-header']).to.equal('injected-value');
            });

            it("can rewrite request headers including :pseudoheaders, as long as they're not custom values", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: (req) => {
                        expect(req.headers).to.deep.equal({
                            ':scheme': 'https',
                            ':authority': `localhost:${targetPort}`,
                            ':method': 'GET',
                            ':path': '/'
                        });

                        return {
                            method: 'POST',
                            url: req.url.replace(/\/$/, '/abc'),
                            // This still has the old values, including a now-mismatched
                            // :path, but as they're unmodified they're quietly updated automatically.
                            headers: Object.assign(req.headers, {
                                'extra-req-header': 'added-value'
                            })
                        }
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['received-url']).to.equal('/abc');
                expect(response.headers['received-method']).to.equal('POST');
                const serverReceivedHeaders = JSON.parse(response.headers['received-headers'] as string);
                expect(serverReceivedHeaders['extra-req-header']).to.equal('added-value');
            });

            it("cannot inject custom request :path or :method pseudoheaders, even if they're correct", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: (req) => {
                        expect(req.headers).to.deep.equal({
                            ':scheme': 'https',
                            ':authority': `localhost:${targetPort}`,
                            ':method': 'GET',
                            ':path': '/'
                        });

                        return {
                            method: 'POST',
                            url: req.url.replace(/\/$/, '/abc'),
                            headers: Object.assign(req.headers, {
                                ':path': '/abc',
                                ':method': 'POST'
                            })
                        }
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(500);
                expect(response.body.toString()).to.match(
                    /Error: Cannot set custom (:path|:method), (:method|:path) pseudoheader values/
                );
            });

            it("can override the :scheme and :authority pseudoheaders", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: (req) => {
                        expect(req.headers).to.deep.equal({
                            ':scheme': 'https',
                            ':authority': `localhost:${targetPort}`,
                            ':method': 'GET',
                            ':path': '/'
                        });

                        return {
                            headers: Object.assign(req.headers, {
                                ':scheme': 'magic',
                                ':authority': 'google.com'
                            })
                        }
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(200);
                expect(JSON.parse(response.headers['received-headers'] as string)).to.deep.equal({
                    ':authority': 'google.com',
                    ':scheme': 'magic',
                    ':path': '/',
                    ':method': 'GET'
                });
            });

            it("rejects custom request pseudoheaders", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: (req) => {
                        expect(req.headers).to.deep.equal({
                            ':scheme': 'https',
                            ':authority': `localhost:${targetPort}`,
                            ':method': 'GET',
                            ':path': '/'
                        });

                        return {
                            headers: {
                                ':path': '/abc',
                                ':custom': 'value'
                            }
                        }
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(500);
                expect(response.body.toString()).to.equal('Error: Cannot set custom :path, :custom pseudoheader values');
            });

            it("can rewrite the request body en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: async (req) => {
                        expect(await req.body.getText()).to.equal('initial-body');

                        return { body: 'replaced-body' };
                    }
                });

                const response = await http2ProxyRequest(
                    server,
                    `https://localhost:${targetPort}/`,
                    {
                        headers: { ':method': 'POST' },
                        requestBody: 'initial-body'
                    }
                );

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['received-body']).to.equal('replaced-body');
            });

            it("can rewrite the request body as empty en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: async (req) => {
                        expect(await req.body.getText()).to.equal('');

                        return {
                            url: req.url,
                            headers: req.headers,
                            body: ''
                        };
                    }
                });

                const response = await http2ProxyRequest(
                    server,
                    `https://localhost:${targetPort}/`,
                    {
                        // GET isn't allowed a body
                        headers: { ':method': 'GET' }
                    }
                );

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['received-body']).to.equal('');
            });

            it("can rewrite the request body with JSON en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: async (req) => {
                        expect(await req.body.getText()).to.equal('initial-body');

                        return { json: { mocked: true } };
                    }
                });

                const response = await http2ProxyRequest(
                    server,
                    `https://localhost:${targetPort}/`,
                    {
                        headers: { ':method': 'POST' },
                        requestBody: 'initial-body'
                    }
                );

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['received-body']).to.equal(JSON.stringify({ mocked: true }));
            });

            it("can inject a response directly en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeRequest: () => {
                        return {
                            response: {
                                statusCode: 404,
                                headers: {
                                    'fake-header': 'injected'
                                },
                                body: 'fake-response'
                            }
                        };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(404);
                expect(response.headers['fake-header']).to.equal('injected');
                expect(response.body.toString('utf8')).to.equal('fake-response');
            });

            it("can rewrite a response status en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: (res) => {
                        expect(res.statusCode).to.equal(200);
                        expect(res.statusMessage).to.equal(''); // Not used in HTTP/2

                        return { statusCode: 418 };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(418);
            });

            it("can rewrite response headers en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: (res) => {
                        const receivedHeaders = JSON.parse(res.headers['received-headers'] as string);

                        expect(receivedHeaders).to.deep.equal({
                            ':scheme': 'https',
                            ':authority': `localhost:${targetPort}`,
                            ':path': '/',
                            ':method': 'GET'
                        });

                        expect(_.omit(res.headers, ['date', 'received-headers'])).to.deep.equal({
                            ':status': '200',
                            'received-url': '/',
                            'received-method': 'GET',
                            'received-body': '',
                        });

                        return {
                            headers: {
                                'replacement-header': 'added'
                            }
                        };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(
                    // N.b. https://github.com/nodejs/node/issues/34841
                    _.omit(response.headers, ['date', http2.sensitiveHeaders])
                ).to.deep.equal({
                    ':status': 200,
                    'replacement-header': 'added'
                });
            });

            it("can rewrite response headers including :status, as long as it's not a custom value", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: (res) => {
                        expect(res.headers[':status']).to.equal('200');

                        return {
                            statusCode: 418,
                            // This still includes :status: 200, but statusCode willl quietly replace it:
                            headers: Object.assign(res.headers, {
                                'custom-header': 'set'
                            })
                        };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(418);
                expect(response.headers['custom-header']).to.equal('set');
            });

            it("rejects custom response pseudoheader headers added en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: () => {
                        return {
                            headers: {
                                ':custom': 'value'
                            }
                        };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(500);
                expect(response.headers[':custom']).to.equal(undefined);
                expect(response.body.toString()).to.equal(
                    'Error: Cannot set custom :custom pseudoheader values'
                );
            });

            it("rejects a rewritten :status header", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: (res) => {
                        expect(res.headers[':status']).to.equal('200');

                        return {
                            statusCode: 429,
                            headers: {
                                ':status': '418'
                            }
                        };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(500);
                expect(response.body.toString()).to.equal(
                    'Error: Cannot set custom :status pseudoheader values'
                );

            });

            it("can rewrite a response body en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: async (res) => {
                        expect(await res.body.getText()).to.equal('Real HTTP/2 response');

                        return { body: 'Replacement response' };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.body.toString('utf8')).to.equal('Replacement response');
            });

            it("can rewrite the response body as empty en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: async (res) => {
                        expect(await res.body.getText()).to.equal('Real HTTP/2 response');

                        return {
                            statusCode: 204, // 204 must not have a response body
                            headers: res.headers,
                            body: ''
                        };
                    }
                });

                const response = await http2ProxyRequest(
                    server,
                    `https://localhost:${targetPort}/`,
                    {
                        // HEAD must not have a response body
                        headers: { method: 'HEAD' }
                    }
                );

                expect(response.headers[':status']).to.equal(204);
                expect(response.headers['received-body']).to.equal('');
            });

            it("can rewrite a response body as JSON en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: async (res) => {
                        expect(await res.body.getText()).to.equal('Real HTTP/2 response');

                        return { json: { replaced: true } };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['content-type']).to.equal('application/json');
                expect(response.body.toString('utf8')).to.equal(JSON.stringify({ replaced: true }));
            });

            it("can rewrite a response body as JSON and encode it automatically en route", async () => {
                await server.forAnyRequest().thenPassThrough({
                    ignoreHostHttpsErrors: ['localhost'],
                    beforeResponse: async (res) => {
                        expect(await res.body.getText()).to.equal('Real HTTP/2 response');
                        return {
                            headers: {
                                'content-encoding': 'gzip'
                            },
                            json: { replaced: true } // Should be automatically encoded due to header:
                        };
                    }
                });

                const response = await http2ProxyRequest(server, `https://localhost:${targetPort}/`);

                expect(response.headers[':status']).to.equal(200);
                expect(response.headers['content-type']).to.equal('application/json');
                expect(response.headers['content-encoding']).to.equal('gzip');
                expect(response.body.toString('utf-8')).to.deep.equal(
                    zlib.gzipSync(JSON.stringify({ replaced: true }), { level: 1 }).toString()
                );

                const decodedResponse = zlib.gunzipSync(response.body).toString('utf-8');
                expect(decodedResponse).to.equal(JSON.stringify({ replaced: true }));
            });

            it("should allow forwarding the request", async () => {
                await server.forAnyRequest().thenForwardTo(`localhost:${targetPort}`, {
                    ignoreHostHttpsErrors: ['localhost']
                });

                const response = await http2ProxyRequest(server, "https://example.com");

                expect(response.headers[':status']).to.equal(200);
                expect(response.body.toString()).to.equal("Real HTTP/2 response");

                const serverReceivedHeaders = JSON.parse(response.headers['received-headers'] as string);
                expect(serverReceivedHeaders[':authority']).to.equal(`localhost:${targetPort}`);
            });

            it("should be able to pass socket metadata by CONNECT username + password", async () => {
                const rule = await server.forAnyRequest().thenReply(200, "mocked data");

                const authHeader = `Basic ${
                    Buffer.from(
                        `metadata:${JSON.stringify({"tags":["base64-http-proxy-tag"]})}`
                    ).toString('base64')
                }`

                const response = await http2ProxyRequest(server, "https://example.com", {
                    proxyHeaders: { 'proxy-authorization': authHeader }
                });
                expect(response.headers[':status']).to.equal(200);
                expect(response.body.toString('utf8')).to.equal("mocked data");

                const seenRequests = await rule.getSeenRequests();
                expect(seenRequests.length).to.equal(1);
                const seenRequest = seenRequests[0];
                expect(seenRequest.tags).to.deep.equal(["socket-metadata:base64-http-proxy-tag"]);
            });

            it("should be able to pass socket metadata by CONNECT username + base64url password", async () => {
                const rule = await server.forAnyRequest().thenReply(200, "mocked data");

                const authHeader = `Basic ${
                    Buffer.from(`metadata:${
                        Buffer.from(JSON.stringify({"tags":["base64-http-proxy-tag"]})).toString('base64url')
                    }`).toString('base64')
                }`

                const response = await http2ProxyRequest(server, "https://example.com", {
                    proxyHeaders: { 'proxy-authorization': authHeader }
                });
                expect(response.headers[':status']).to.equal(200);
                expect(response.body.toString('utf8')).to.equal("mocked data");

                const seenRequests = await rule.getSeenRequests();
                expect(seenRequests.length).to.equal(1);
                const seenRequest = seenRequests[0];
                expect(seenRequest.tags).to.deep.equal(["socket-metadata:base64-http-proxy-tag"]);
            });

            describe("to an HTTP/1 server", () => {

                const remoteH1Server = getLocal({
                    https: {
                        keyPath: './test/fixtures/test-ca.key',
                        certPath: './test/fixtures/test-ca.pem'
                    }
                });

                beforeEach(() => remoteH1Server.start());
                afterEach(() => remoteH1Server.stop());

                it("should translate to HTTP/1 successfully", async () => {
                    await remoteH1Server.forAnyRequest().thenReply(200, "HTTP/1 response");
                    await server.forAnyRequest().thenPassThrough();

                    const response = await http2ProxyRequest(server, remoteH1Server.url);

                    expect(response.headers[':status']).to.equal(200);
                    expect(response.body.toString()).to.equal("HTTP/1 response");
                });

                it("should drop connection-specific response trailers", async () => {
                    await remoteH1Server.forAnyRequest().thenReply(200, "HTTP/1 response", {
                        'Transfer-Encoding': 'chunked'
                    }, {
                        'Keep-Alive': 'timeout=5',
                        'Transfer-Encoding': 'chunked',
                        'Upgrade': 'websocket',
                        'HTTP2-Settings': 'AAMAAABkAARAAAAAAAIAAAAA',
                        'TE': 'gzip',
                        'Test-Trailer': 'trailer-value'
                    });
                    await server.forAnyRequest().thenPassThrough();

                    const response = await http2ProxyRequest(server, remoteH1Server.url);

                    expect(response.headers[':status']).to.equal(200);
                    expect(response.body.toString()).to.equal("HTTP/1 response");
                    expect(_.omit(response.trailers, Object.getOwnPropertySymbols(response.trailers))).to.deep.equal({
                        'test-trailer': 'trailer-value'
                    });
                });

                it("should allow rewriting the request", async () => {
                    await remoteH1Server.forGet().thenReply(200, "HTTP/1 GET response");
                    await remoteH1Server.forPost().thenReply(200, "HTTP/1 POST response");

                    await server.forAnyRequest().thenPassThrough({
                        beforeRequest: (req) => {
                            expect(req.headers).to.deep.equal({
                                ':scheme': 'https',
                                ':authority': `localhost:${remoteH1Server.port}`,
                                ':method': 'GET',
                                ':path': '/'
                            });

                            return {
                                method: 'POST'
                            }
                        }
                    });

                    const response = await http2ProxyRequest(server, remoteH1Server.url);

                    expect(response.headers[':status']).to.equal(200);
                    expect(response.body.toString()).to.equal("HTTP/1 POST response");
                });

                it("should allow forwarding the request", async () => {
                    const h1Endpoint = await remoteH1Server.forGet().thenReply(200, "HTTP/1 response");

                    await server.forAnyRequest().thenForwardTo(remoteH1Server.url);

                    const response = await http2ProxyRequest(server, "https://example.com");

                    expect(response.headers[':status']).to.equal(200);
                    expect(response.body.toString()).to.equal("HTTP/1 response");

                    const receivedRequest = (await h1Endpoint.getSeenRequests())[0];
                    expect(receivedRequest.headers['host']).to.equal(`localhost:${remoteH1Server.port}`);
                });

                it("should handle overridden HTTP/2 pseudoheaders", async () => {
                    await remoteH1Server.forAnyRequest().thenCallback((req) => {
                        return {
                            statusCode: 200,
                            body: `Host was ${req.headers['host']}`
                        };
                    });

                    await server.forAnyRequest().thenPassThrough({
                        beforeRequest: (req) => {
                            return {
                                headers: Object.assign(req.headers, {
                                    ':authority': 'example.com'
                                })
                            }
                        }
                    });

                    const response = await http2ProxyRequest(server, remoteH1Server.url);

                    expect(response.headers[':status']).to.equal(200);
                    expect(response.body.toString()).to.equal("Host was example.com");
                });
            });
        });
    });
});
