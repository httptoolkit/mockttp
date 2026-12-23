import * as tls from 'tls';
import * as crypto from 'crypto';
import * as http from 'http';
import * as https from 'https';
import * as http2 from 'http2';
import * as fs from 'fs/promises';
import * as tmp from 'tmp-promise';
import WebSocket from 'isomorphic-ws';

import { getLocal, Mockttp, TlsHandshakeFailure } from "../..";
import {
    expect,
    nodeOnly,
    delay,
    getDeferred,
    openConnectTunnel,
    openRawTlsSocket,
    http2ProxyRequest,
    getHttp2Response
} from "../test-utils";
import { streamToBuffer } from '../../src/util/buffer-utils';

describe("When configured for HTTPS", () => {
    describe("with key & cert paths", () => {
        let server = getLocal({
            https: {
                keyPath: './test/fixtures/test-ca.key',
                certPath: './test/fixtures/test-ca.pem'
            }
        });

        beforeEach(() => server.start());
        afterEach(() => server.stop());

        it("returns a HTTPS serverUrl", () => {
            expect(server.url.split('://')[0]).to.equal('https');
        });

        it("can handle HTTPS requests", async () => {
            await server.forGet('/').thenReply(200, "Super secure response");
            await expect(fetch(server.url)).to.have.responseText("Super secure response");
        });

        it("can handle HTTP requests", async () => {
            await server.forGet('/').thenReply(200, "Super secure response");
            await expect(fetch(server.url.replace('https', 'http'))).to.have.responseText("Super secure response");
        });

        it("matches HTTPS requests against protocol-less URL matchers", async () => {
            await server.forGet(`localhost:${server.port}/file.txt`).thenReply(200, 'Fake file');

            let result = await fetch(server.urlFor('/file.txt'));

            await expect(result).to.have.responseText('Fake file');
        });
    });

    nodeOnly(() => {
        // These tests can't be run in browsers since we can't configure SNI/CONNECT params:

        describe("with overriden cert parameters", () => {

            let server = getLocal({
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem',
                    defaultDomain: 'test.example',
                    countryName: 'UK',
                    localityName: 'London',
                    organizationName: 'Test Organiation'
                }
            });

            beforeEach(() => server.start());
            afterEach(() => server.stop());

            it("should use the default domain when no SNI is provided", async () => {
                const tlsSocket = tls.connect({
                    ca: await fs.readFile('./test/fixtures/test-ca.pem'),
                    key: await fs.readFile('./test/fixtures/test-ca.key'),
                    cert: await fs.readFile('./test/fixtures/test-ca.pem'),

                    host: 'localhost',
                    port: server.port,
                    rejectUnauthorized: false // Don't fail even though the hostname is wrong
                }).on('error', () => {}); // Ignore failure when this is closed later

                await new Promise((resolve) => tlsSocket.once('secureConnect', resolve));

                // The server uses the default name, when no 'servername' option is set:
                expect(tlsSocket.getPeerCertificate().subject.CN).to.equal("test.example");
                expect(tlsSocket.getPeerCertificate().subject.C).to.equal("UK");
            });

            it("should still use the SNI name if one is provided", async () => {
                const tlsSocket = tls.connect({
                    ca: await fs.readFile('./test/fixtures/test-ca.pem'),
                    key: await fs.readFile('./test/fixtures/test-ca.key'),
                    cert: await fs.readFile('./test/fixtures/test-ca.pem'),

                    host: 'localhost',
                    servername: 'sni-name.example', // <-- Set a name via SNI
                    port: server.port,
                    rejectUnauthorized: false // Don't fail even though the hostname is wrong
                }).on('error', () => {}); // Ignore failure when this is closed later

                await new Promise((resolve) => tlsSocket.once('secureConnect', resolve));

                // The SNI name is used, not the default:
                expect(tlsSocket.getPeerCertificate().subject.CN).to.equal("sni-name.example");
                expect(tlsSocket.getPeerCertificate().subject.C).to.equal("UK");
            });

            const getCertSerial = async (servername: string) => {
                const tlsSocket = tls.connect({
                    host: 'localhost',
                    servername,
                    port: server.port,
                    rejectUnauthorized: false
                }).on('error', () => {});

                await new Promise((resolve) => tlsSocket.once('secureConnect', resolve));
                const serial = tlsSocket.getPeerCertificate().serialNumber;
                tlsSocket.destroy();
                return serial;
            };

            it("should reuse a single certificate for concurrent handshakes to the same name", async () => {
                const serials = await Promise.all(
                    Array.from({ length: 5 }, () => getCertSerial('concurrent.example'))
                );

                expect(new Set(serials).size).to.equal(1);
            });

            it("should reflect the SNI casing in generated certificates", async () => {
                const tlsSocket = tls.connect({
                    host: 'localhost',
                    servername: 'MiXeD-Case.Example',
                    port: server.port,
                    rejectUnauthorized: false
                }).on('error', () => {});

                await new Promise((resolve) => tlsSocket.once('secureConnect', resolve));
                const cert = tlsSocket.getPeerCertificate();
                tlsSocket.destroy();

                expect(cert.subject.CN).to.equal('MiXeD-Case.Example');
                expect(cert.subjectaltname).to.equal('DNS:MiXeD-Case.Example');
            });

            it("should generate certificates for IPs in CONNECT tunnels, where clients send no SNI", async () => {
                // Verified against the IP, as clients would:
                const ipv4Socket = await openRawTlsSocket(await openConnectTunnel(server, '127.0.0.1:443'), {
                    host: '127.0.0.1',
                    servername: ''
                });
                expect(ipv4Socket.getPeerCertificate().subjectaltname).to.equal('IP Address:127.0.0.1');
                ipv4Socket.destroy();

                // Node 22's checkServerIdentity rejects all IPv6 certs, so we check this one directly:
                const ipv6Socket = await openRawTlsSocket(await openConnectTunnel(server, '[::1]:443'), {
                    host: '::1',
                    servername: '',
                    rejectUnauthorized: false
                });
                const ipv6Cert = new crypto.X509Certificate(ipv6Socket.getPeerCertificate().raw);
                expect(ipv6Cert.checkIP('::1')).to.equal('::1');
                ipv6Socket.destroy();
            });

            it("should report TLS errors for names that can't have certificates", async () => {
                const tlsError = getDeferred<TlsHandshakeFailure>();
                await server.on('tls-client-error', (error) => tlsError.resolve(error));

                // Certificates can't cover underscores, other than in wildcarded subdomains:
                const tlsSocket = tls.connect({
                    host: 'localhost',
                    port: server.port,
                    servername: 'a_b.com',
                    rejectUnauthorized: false
                });
                await new Promise((resolve) => tlsSocket.once('error', resolve));

                expect((await tlsError).tlsMetadata.sniHostname).to.equal('a_b.com');
            });

            it("should use the default certificate for unparseable CONNECT targets", async () => {
                const tlsSocket = await openRawTlsSocket(await openConnectTunnel(server, '1.2.3.4:abc'), {
                    servername: '',
                    rejectUnauthorized: false
                });
                expect(tlsSocket.getPeerCertificate().subjectaltname).to.equal('DNS:test.example');
                tlsSocket.destroy();
            });

            it("should generate certificates for default domains that are IPs", async () => {
                const ipServer = getLocal({
                    https: {
                        keyPath: './test/fixtures/test-ca.key',
                        certPath: './test/fixtures/test-ca.pem',
                        defaultDomain: '127.0.0.1'
                    }
                });
                await ipServer.start();

                try {
                    const tlsSocket = await openRawTlsSocket(ipServer, { host: '127.0.0.1', servername: '' });
                    expect(tlsSocket.getPeerCertificate().subjectaltname).to.equal('IP Address:127.0.0.1');
                    tlsSocket.destroy();
                } finally {
                    await ipServer.stop();
                }
            });

        });

        describe("with some hostnames excluded", () => {

            let server = getLocal({
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem',
                    tlsPassthrough: [
                        { hostname: 'example.testserver.host' },
                        // For tunnels to a local server, which can't use SNI:
                        { hostname: '127.0.0.1' }
                    ]
                }
            });

            beforeEach(async () => {
                await server.start();
                await server.forGet('/').thenReply(200, "Mock response");
            });

            afterEach(async () => {
                await server.stop()
            });

            it("still handles non-matching HTTPS requests", async () => {
                const response: http.IncomingMessage = await new Promise((resolve) =>
                    https.get({ port: server.port }).on('response', resolve)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.equal("Mock response");
            });

            it("skips the server for matching HTTPS requests", async function () {
                const response: http.IncomingMessage = await new Promise((resolve, reject) =>
                    https.get({
                        host: 'localhost',
                        port: server.port,
                        servername: 'example.testserver.host',
                        headers: { 'Host': 'example.testserver.host' }
                    }).on('response', resolve).on('error', reject)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.include(
                    "This domain is for use in illustrative examples in documents."
                );
            });

            it("still handles matching direct plain-HTTP requests", async () => {
                const response: http.IncomingMessage = await new Promise((resolve) =>
                    http.get({
                        port: server.port,
                        headers: { 'Host': 'example.testserver.host' }
                    }).on('response', resolve)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.equal("Mock response");
            });

            it("still accepts TLS connections with other SNI", async () => {
                const tlsSocket = await openRawTlsSocket(server, {
                    rejectUnauthorized: false,
                    servername: 'unmatched.example'
                });

                const cert = tlsSocket.getPeerCertificate();
                expect(cert.subject.CN).to.equal('unmatched.example');
                expect(cert.issuer.CN).to.include('Mockttp');
            });

            it("still accepts TLS connections without SNI", async () => {
                const tlsSocket = await openRawTlsSocket(server);

                const cert = tlsSocket.getPeerCertificate();
                expect(cert.subject.CN).to.equal('localhost');
                expect(cert.issuer.CN).to.include('Mockttp');
            });

            it("bypasses Mockttp for TLS connections with matching SNI", async () => {
                const tlsSocket = await openRawTlsSocket(server, {
                    servername: 'example.testserver.host'
                });

                const cert = tlsSocket.getPeerCertificate();
                expect(cert.subject.CN).to.include('testserver.host');
                expect(cert.issuer.O).to.include('Google Trust Services');
            });

            it("bypasses Mockttp for TLS connections inside matching HTTP/1 CONNECT tunnel", async () => {
                // A TLS server with its own certificate, unlike any that Mockttp would generate:
                const targetServer = tls.createServer({
                    key: await fs.readFile('./test/fixtures/untrusted-ca.key'),
                    cert: await fs.readFile('./test/fixtures/untrusted-ca.pem')
                }, (socket) => socket.end());
                await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));

                try {
                    const { port } = targetServer.address() as { port: number };
                    const tunnel = await openConnectTunnel(server, `127.0.0.1:${port}`);

                    const tlsSocket = await openRawTlsSocket(tunnel, {
                        host: '127.0.0.1', // No SNI sent for IPs
                        rejectUnauthorized: false
                    });

                    const cert = tlsSocket.getPeerCertificate();
                    expect(cert.subject.CN).to.equal('HTTP Toolkit Untrusted Test Certificate');
                    tlsSocket.destroy();
                } finally {
                    targetServer.close();
                }
            });

            it("still handles matching CONNECT-tunnelled plain-HTTP requests", async () => {
                const tunnel = await openConnectTunnel(server, 'example.testserver.host:80');

                const response: http.IncomingMessage = await new Promise((resolve) =>
                    http.get({
                        createConnection: () => tunnel,
                        headers: { 'Host': 'example.testserver.host' }
                    }).on('response', resolve)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.equal("Mock response"); // <-- Still intercepted by Mockttp
            });

            it("bypasses Mockttp for TLS connections inside matching HTTP/2 CONNECT tunnel", async function () {
                const response = await http2ProxyRequest(server, 'https://example.testserver.host');

                expect(response.body.toString()).to.include(
                    "This domain is for use in illustrative examples in documents."
                );
            });
        });

        describe("with wildcards hostnames excluded", () => {
            let server = getLocal({
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem',
                    tlsPassthrough: [
                        { hostname: '*.testserver.host' }
                    ]
                }
            });

            beforeEach(async () => {
                await server.start();
                await server.forGet('/').thenReply(200, "Mock response");
            });

            afterEach(async () => {
                await server.stop()
            });

            it("handles matching HTTPS requests", async () => {
                const response: http.IncomingMessage = await new Promise((resolve) =>
                    https.get({
                        host: 'localhost',
                        port: server.port,
                        servername: 'wikipedia.org',
                        headers: { 'Host': 'wikipedia.org' }
                    }).on('response', resolve)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.equal("Mock response");
            });

            it("skips the server for non-matching HTTPS requests", async function () {
                const response: http.IncomingMessage = await new Promise((resolve, reject) =>
                    https.get({
                        host: 'localhost',
                        port: server.port,
                        servername: 'example.testserver.host',
                        headers: { 'Host': 'example.testserver.host' }
                    }).on('response', resolve).on('error', reject)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.include(
                    "This domain is for use in illustrative examples in documents."
                );
            });
        });

        describe("with some hostnames included", () => {
            let server = getLocal({
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem',
                    tlsInterceptOnly: [
                        { hostname: 'wikipedia.org' }
                    ]
                }
            });

            beforeEach(async () => {
                await server.start();
                await server.forGet('/').thenReply(200, "Mock response");
            });

            afterEach(async () => {
                await server.stop()
            });

            it("handles matching HTTPS requests", async () => {
                const response: http.IncomingMessage = await new Promise((resolve) =>
                    https.get({
                        host: 'localhost',
                        port: server.port,
                        servername: 'wikipedia.org',
                        headers: { 'Host': 'wikipedia.org' }
                    }).on('response', resolve)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.equal("Mock response");
            });

            it("skips the server for non-matching HTTPS requests", async function () {
                const response: http.IncomingMessage = await new Promise((resolve, reject) =>
                    https.get({
                        host: 'localhost',
                        port: server.port,
                        servername: 'example.testserver.host',
                        headers: { 'Host': 'example.testserver.host' }
                    }).on('response', resolve).on('error', reject)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.include(
                    "This domain is for use in illustrative examples in documents."
                );
            });
        });

        describe("with wildcards hostnames included", () => {
            let server = getLocal({
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem',
                    tlsInterceptOnly: [
                        { hostname: '*.org' }
                    ]
                }
            });

            beforeEach(async () => {
                await server.start();
                await server.forGet('/').thenReply(200, "Mock response");
            });

            afterEach(async () => {
                await server.stop()
            });

            it("handles matching HTTPS requests", async () => {
                const response: http.IncomingMessage = await new Promise((resolve) =>
                    https.get({
                        host: 'localhost',
                        port: server.port,
                        servername: 'wikipedia.org',
                        headers: { 'Host': 'wikipedia.org' }
                    }).on('response', resolve)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.equal("Mock response");
            });

            it("skips the server for non-matching HTTPS requests", async function () {
                const response: http.IncomingMessage = await new Promise((resolve, reject) =>
                    https.get({
                        host: 'localhost',
                        port: server.port,
                        servername: 'example.testserver.host',
                        headers: { 'Host': 'example.testserver.host' }
                    }).on('response', resolve).on('error', reject)
                );

                expect(response.statusCode).to.equal(200);
                const body = (await streamToBuffer(response)).toString();
                expect(body).to.include(
                    "This domain is for use in illustrative examples in documents."
                );
            });
        });

        describe("with TLS version restrictions", () => {
            const server = getLocal({
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem',
                    tlsServerOptions: {
                        minVersion: 'TLSv1.2'
                    } as any
                }
            });

            beforeEach(async () => {
                await server.start();
                await server.forAnyRequest().thenReply(200, "Mock response");
            });

            afterEach(async () => {
                await server.stop();
            });

            it("should accept TLS 1.2 connections", async () => {
                const tlsSocket = await openRawTlsSocket(server, {
                    rejectUnauthorized: false,
                    minVersion: 'TLSv1.2',
                    maxVersion: 'TLSv1.2',
                    ciphers: 'DEFAULT@SECLEVEL=0'
                });

                expect(tlsSocket.getProtocol()).to.equal('TLSv1.2');
                tlsSocket.destroy();
            });

            it("should reject TLS 1.0 connections", async () => {
                try {
                    await openRawTlsSocket(server, {
                        rejectUnauthorized: false,
                        minVersion: 'TLSv1',
                        maxVersion: 'TLSv1',
                        ciphers: 'DEFAULT@SECLEVEL=0'
                    });
                    throw new Error('Expected connection to fail');
                } catch (e: any) {
                    expect(e.code).to.equal('ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION');

                }
            });

            it("should reject TLS 1.1 connections", async () => {
                try {
                    await openRawTlsSocket(server, {
                        rejectUnauthorized: false,
                        minVersion: 'TLSv1.1',
                        maxVersion: 'TLSv1.1',
                        ciphers: 'DEFAULT@SECLEVEL=0'
                    });
                    throw new Error('Expected connection to fail');
                } catch (e: any) {
                    expect(e.code).to.equal('ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION');
                }
            });

            it("should accept TLS 1.3 connections when TLS 1.2 is minimum", async () => {
                const tlsSocket = await openRawTlsSocket(server, {
                    rejectUnauthorized: false,
                    minVersion: 'TLSv1.3',
                    maxVersion: 'TLSv1.3',
                    ciphers: 'DEFAULT@SECLEVEL=0'
                });

                expect(tlsSocket.getProtocol()).to.equal('TLSv1.3');
                tlsSocket.destroy();
            });
        });

        describe("with a keylog file configured", () => {

            const remoteNonLoggingServer = getLocal({
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem',
                }
            });

            let server: Mockttp;
            let keyLogFile!: string;

            beforeEach(async () => {
                keyLogFile = await tmp.tmpName();
                server = getLocal({
                    https: {
                        keyPath: './test/fixtures/test-ca.key',
                        certPath: './test/fixtures/test-ca.pem',
                        keyLogFile
                    }
                });
                await server.start();
                await remoteNonLoggingServer.start();
            });

            afterEach(async () => {
                await server.stop().catch(() => {});
                await remoteNonLoggingServer.stop().catch(() => {});
                await fs.unlink(keyLogFile).catch(() => {});
            });

            const expectedKeyTypes = [
                'CLIENT_HANDSHAKE_TRAFFIC_SECRET',
                'SERVER_HANDSHAKE_TRAFFIC_SECRET',
                'CLIENT_TRAFFIC_SECRET_0',
                'SERVER_TRAFFIC_SECRET_0'
            ];

            // To manage slow disks with very quick start/stop cycles (mainly in CI)
            // we poll until the expected content is in the keylog file:
            const readKeyLogWhenReady = async () => {
                const deadline = Date.now() + 1000;
                let contents = '';
                while (Date.now() < deadline) {
                    contents = await fs.readFile(keyLogFile, 'utf8').catch(() => '');
                    if (expectedKeyTypes.every(k => contents.includes(k))) return contents;
                    await delay(50);
                }
                return contents;
            };

            it("should log downstream TLS keys to the file", async () => {
                await server.forGet('/').thenReply(200);
                await fetch(server.url);

                const keyLogContents = await readKeyLogWhenReady();

                for (const keyType of expectedKeyTypes) {
                    expect(keyLogContents).to.include(keyType);
                }
            });

            it("should log upstream TLS keys to the file", async () => {
                // Make an HTTP request, but proxy to an HTTPS server:
                await server.forGet('/').thenForwardTo(remoteNonLoggingServer.url);
                await fetch(`http://localhost:${server.port}/`);

                const keyLogContents = await readKeyLogWhenReady();

                for (const keyType of expectedKeyTypes) {
                    expect(keyLogContents).to.include(keyType);
                }
            });

            it("should log upstream HTTP/2 TLS keys to the file", async function () {
                this.timeout(10000); // Real external request, can be slow in CI

                // Make an HTTP request, but proxy to an HTTP2-only HTTPS server:
                await server.forAnyRequest().thenForwardTo('https://http2.testserver.host');

                const client = http2.connect(`http://localhost:${server.port}/`);
                const req = client.request({ ':path': '/status/200' });
                const res = await getHttp2Response(req);
                expect(res[':status']).to.equal(200);

                const keyLogContents = await readKeyLogWhenReady();

                for (const keyType of expectedKeyTypes) {
                    expect(keyLogContents).to.include(keyType);
                }
            });

            it("should log upstream WebSocket HTTP/2 TLS keys to the file", async () => {
                await server.forAnyWebSocket().thenForwardTo(remoteNonLoggingServer.url);
                await remoteNonLoggingServer.forAnyWebSocket().thenEcho();

                const ws = new WebSocket(`ws://localhost:${server.port}/`);
                await new Promise((resolve, reject) => {
                    ws.addEventListener('open', resolve);
                    ws.addEventListener('error', reject);
                });
                ws.close(1000);
                await new Promise((resolve) => ws.addEventListener('close', resolve));

                const keyLogContents = await readKeyLogWhenReady();

                for (const keyType of expectedKeyTypes) {
                    expect(keyLogContents).to.include(keyType);
                }
            });

        });
    });
});
