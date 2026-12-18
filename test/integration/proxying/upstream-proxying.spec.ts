import _ from 'lodash';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as dns from 'dns';
import request from 'request-promise-native';
import * as url from 'url';

import {
    getLocal,
    Mockttp,
    MockedEndpoint,
    RuleEvent,
    getAdminServer,
    getRemote,
    generateCACertificate
} from "../../..";
import {
    expect,
    nodeOnly,
    delay,
    pollUntil,
    TEST_ADMIN_SERVER_PORT,
    TEST_ADMIN_SERVER_URL
} from "../../test-utils";
import { startTestProxy, TestProxy } from "../../fixtures/test-connect-proxy";

const INITIAL_ENV = _.cloneDeep(process.env);

nodeOnly(() => {
    describe("Mockttp configured to proxy traffic upstream", function () {

        let server: Mockttp;
        let remoteServer = getLocal();

        beforeEach(async () => {
            await remoteServer.start();
        });

        afterEach(async () => {
            await server.stop();
            await remoteServer.stop();
            process.env = INITIAL_ENV;
        });

        describe("to an HTTP proxy", () => {

            const intermediateProxy = getLocal();
            let proxyEndpoint: MockedEndpoint;

            beforeEach(async () => {
                server = getLocal();
                await server.start();

                await intermediateProxy.start();
                proxyEndpoint = await intermediateProxy.forAnyRequest().thenPassThrough(); // Totally neutral proxy

                // Configure Request to use the *first* server as a proxy
                process.env = _.merge({}, process.env, server.proxyEnv);
            });

            afterEach(() => intermediateProxy.stop());

            it("should forward traffic through the remote proxy", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url
                    }
                });

                const response = await request.get(remoteServer.urlFor("/test-url"));

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");
                // And it went via the intermediate proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
            });

            it("should send the target hostname to the proxy, rather than resolving it locally", async () => {
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                const proxy = await startTestProxy();
                try {
                    await server.forAnyRequest().thenPassThrough({
                        proxyConfig: { proxyUrl: proxy.url }
                    });

                    expect(await request.get(remoteServer.urlFor("/test-url")))
                        .to.equal("Remote server says hi!");

                    // 'localhost' must reach the proxy as a name, so that remote resolution
                    // stays meaningful:
                    expect(proxy.connectRequests.map(({ target }) => target))
                        .to.deep.equal([`localhost:${remoteServer.port}`]);
                } finally {
                    await proxy.stop();
                }
            });

            it("should skip the proxy if the target is in the no-proxy list", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        noProxy: ['localhost']
                    }
                });

                const response = await request.get(remoteServer.urlFor("/test-url"));

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");

                // And it didn't use the proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(0);
            });

            it("should skip the proxy if the target is in the no-proxy list with a matching port", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        noProxy: [`localhost:${remoteServer.port}`]
                    }
                });

                const response = await request.get(remoteServer.urlFor("/test-url"));

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");

                // And it didn't use the proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(0);
            });

            it("should skip the proxy if the target's implicit port is in the no-proxy list", async () => {
                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        noProxy: ['example.testserver.host:80']
                    }
                });

                await request.get('http://example.testserver.host/').catch(() => {});

                // And it didn't use the proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(0);
            });

            it("should skip the proxy if a suffix of the target is in the no-proxy list", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        noProxy: ['localhost']
                    }
                });

                const response = await request.get(
                    `http://test-subdomain.localhost:${remoteServer.port}/test-url`
                );

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");

                // And it didn't use the proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(0);
            });

            it("should not skip the proxy if an unrelated URL is in the no-proxy list", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        noProxy: ['example.testserver.host']
                    }
                });

                const response = await request.get(remoteServer.urlFor("/test-url"));

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");

                // And it went via the intermediate proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
            });

            it("should not skip the proxy if the target's port is not in the no-proxy list", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        noProxy: ['localhost:1234']
                    }
                });

                const response = await request.get(remoteServer.urlFor("/test-url"));

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");

                // And it went via the intermediate proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
            });

            it("should not skip the proxy if the target's implicit port is not in the no-proxy list", async () => {
                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        noProxy: ['example.testserver.host:443']
                    }
                });

                await request.get('http://example.com/').catch(() => {});

                // And it went via the intermediate proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
            });

            it("should route different hostnames to different proxies", async () => {
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                const otherProxy = getLocal();
                await otherProxy.start();
                const otherProxyEndpoint = await otherProxy.forAnyRequest().thenPassThrough();

                try {
                    // The callback only receives a hostname, so we address the same server
                    // by two different names, to check each is routed independently:
                    const seenHostnames: string[] = [];
                    await server.forAnyRequest().thenPassThrough({
                        proxyConfig: ({ hostname }) => {
                            seenHostnames.push(hostname);
                            return {
                                proxyUrl: hostname === 'localhost'
                                    ? intermediateProxy.url
                                    : otherProxy.url
                            };
                        }
                    });

                    expect(await request.get(`http://localhost:${remoteServer.port}/test-url`))
                        .to.equal("Remote server says hi!");
                    expect(await request.get(`http://127.0.0.1:${remoteServer.port}/test-url`))
                        .to.equal("Remote server says hi!");

                    expect((await proxyEndpoint.getSeenRequests()).map((r) => r.url))
                        .to.deep.equal([`http://localhost:${remoteServer.port}/test-url`]);
                    expect((await otherProxyEndpoint.getSeenRequests()).map((r) => r.url))
                        .to.deep.equal([`http://127.0.0.1:${remoteServer.port}/test-url`]);
                    expect(_.uniq(seenHostnames)).to.deep.equal(['localhost', '127.0.0.1']);
                } finally {
                    await otherProxy.stop();
                }
            });
        });

        describe("to an HTTPS proxy", () => {

            const intermediateProxy = getLocal({
                https: {
                    keyPath: './test/fixtures/untrusted-ca.key',
                    certPath: './test/fixtures/untrusted-ca.pem'
                }
            });
            // HTTPS proxy - note that the remote server is plain HTTP.

            let proxyEndpoint: MockedEndpoint;

            beforeEach(async () => {
                server = getLocal();
                await server.start();

                await intermediateProxy.start();
                proxyEndpoint = await intermediateProxy.forAnyRequest().thenPassThrough(); // Totally neutral proxy

                // Configure Request to use the *first* server as a proxy
                process.env = _.merge({}, process.env, server.proxyEnv);
            });

            afterEach(() => intermediateProxy.stop());

            it("should not trust unknown proxy CAs by default", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url
                    }
                });

                const result = await request.get(remoteServer.urlFor("/test-url")).catch(e => e);

                expect(result).to.be.instanceOf(Error);
                expect(result.message).to.match(/self(-| )signed certificate/); // Dash varies by Node version
            });

            it("should trust the remote proxy's CA if explicitly specified by content", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        trustedCAs: [
                            { cert: await fs.readFile('./test/fixtures/untrusted-ca.pem') }
                        ]
                    }
                });

                const response = await request.get(remoteServer.urlFor("/test-url"));

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");
                // And it went via the intermediate proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
            });

            it("should trust the remote proxy's CA if explicitly specified by file path", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        trustedCAs: [
                            { certPath: './test/fixtures/untrusted-ca.pem' }
                        ]
                    }
                });

                const response = await request.get(remoteServer.urlFor("/test-url"));

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");
                // And it went via the intermediate proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
            });

            it("should trust the remote proxy's CA if explicitly specified as additional", async () => {
                // Remote server sends fixed response on this one URL:
                await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                // Mockttp forwards requests via our intermediate proxy
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: intermediateProxy.url,
                        additionalTrustedCAs: [
                            { cert: (await fs.readFile('./test/fixtures/untrusted-ca.pem')).toString() }
                        ]
                    }
                });

                const response = await request.get(remoteServer.urlFor("/test-url"));

                // We get a successful response
                expect(response).to.equal("Remote server says hi!");
                // And it went via the intermediate proxy
                expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
            });
        });

        describe("to a SOCKS proxy", () => {

            // Mockttp can act as a SOCKS server itself, so we use a second instance as the
            // upstream SOCKS proxy, which then passes traffic through to the remote server.
            const intermediateProxy = getLocal({
                socks: true,
                https: {
                    keyPath: './test/fixtures/test-ca.key',
                    certPath: './test/fixtures/test-ca.pem'
                }
            });

            let proxyEndpoint: MockedEndpoint;

            beforeEach(async () => {
                server = getLocal();
                await server.start();

                await intermediateProxy.start();
                proxyEndpoint = await intermediateProxy.forAnyRequest().thenPassThrough();

                process.env = _.merge({}, process.env, server.proxyEnv);
            });

            afterEach(() => intermediateProxy.stop());

            [
                // SOCKS4 has no hostname support, so it resolves locally and can only send
                // an IPv4 address upstream. The rest can all take a hostname directly.
                { scheme: 'socks4', targetHost: '127.0.0.1' },
                { scheme: 'socks', targetHost: 'localhost' },
                { scheme: 'socks4a', targetHost: 'localhost' },
                { scheme: 'socks5', targetHost: 'localhost' },
                { scheme: 'socks5h', targetHost: 'localhost' }
            ].forEach(({ scheme, targetHost }) => {
                it(`should forward traffic through a ${scheme}: proxy`, async () => {
                    await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                    await server.forAnyRequest().thenPassThrough({
                        proxyConfig: {
                            proxyUrl: `${scheme}://localhost:${intermediateProxy.port}`
                        }
                    });

                    const response = await request.get(
                        `http://${targetHost}:${remoteServer.port}/test-url`
                    );

                    expect(response).to.equal("Remote server says hi!");
                    expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
                });
            });

        });

        describe("authenticating to an upstream proxy", () => {

            // Mockttp consumes & strips the CONNECT's Proxy-Authorization header, so we use
            // a raw proxy here to check the credentials we send actually reach the wire.

            const testCa = {
                keyPath: './test/fixtures/test-ca.key',
                certPath: './test/fixtures/test-ca.pem'
            };

            let proxy: TestProxy;
            let httpsRemoteServer: Mockttp;
            let remoteEndpoint: MockedEndpoint;

            beforeEach(async () => {
                server = getLocal({ https: testCa });
                await server.start();

                proxy = await startTestProxy({ requireAuth: 'username:password' });

                httpsRemoteServer = getLocal({ https: testCa });
                await httpsRemoteServer.start();
                remoteEndpoint = await httpsRemoteServer.forGet('/test-url')
                    .thenReply(200, "Remote HTTPS server says hi!");

                process.env = _.merge({}, process.env, server.proxyEnv);
            });

            afterEach(async () => {
                await proxy.stop();
                await httpsRemoteServer.stop();
            });

            it("should send proxy credentials in the CONNECT request", async () => {
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: proxy.url.replace('://', '://username:password@')
                    }
                });

                const response = await request.get(httpsRemoteServer.urlFor('/test-url'));
                expect(response).to.equal("Remote HTTPS server says hi!");

                const authHeader = proxy.connectRequests[0].headers
                    .find(([key]) => key.toLowerCase() === 'proxy-authorization');
                expect(authHeader?.[1]).to.equal(
                    `Basic ${Buffer.from('username:password').toString('base64')}`
                );
            });

            it("should return a 502 if the proxy rejects the credentials", async () => {
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: proxy.url.replace('://', '://wrong:credentials@')
                    }
                });

                const response = await request.get({
                    url: httpsRemoteServer.urlFor('/test-url'),
                    simple: false,
                    resolveWithFullResponse: true
                });

                // The challenge was for our proxy configuration, not the client's, so it must
                // not be passed on as if the target had sent it:
                expect(response.statusCode).to.equal(502);
                expect(response.headers['proxy-authenticate']).to.equal(undefined);
                expect(proxy.connectRequests.length).to.equal(1);
                expect((await remoteEndpoint.getSeenRequests()).length).to.equal(0);
            });

        });

        describe("tunnelling through a proxy to an untrusted upstream", () => {

            // The intermediate proxy tunnels all TLS through without intercepting it, so
            // the upstream server's own certificate reaches us. That lets us check that
            // upstream trust is required & configured independently of the proxy connection
            // itself. We talk to the proxy in plaintext, so that passing everything through
            // doesn't also capture the inbound connection to the proxy.

            const testCa = {
                keyPath: './test/fixtures/test-ca.key',
                certPath: './test/fixtures/test-ca.pem'
            };

            let upstreamCa: { key: string, cert: string };
            let intermediateProxy: Mockttp;
            let upstreamServer: Mockttp;
            let tunnelledConnections: number;

            before(async () => {
                upstreamCa = await generateCACertificate();
            });

            beforeEach(async () => {
                server = getLocal({ https: testCa });
                await server.start();

                intermediateProxy = getLocal({
                    https: { ...testCa, tlsPassthrough: [{ hostname: '*' }] }
                });
                await intermediateProxy.start();

                tunnelledConnections = 0;
                await intermediateProxy.on('tls-passthrough-opened', () => {
                    tunnelledConnections += 1;
                });

                upstreamServer = getLocal({ https: upstreamCa });
                await upstreamServer.start();
                await upstreamServer.forGet('/test-url').thenReply(200, "Upstream says hi!");

                process.env = _.merge({}, process.env, server.proxyEnv);
            });

            afterEach(async () => {
                await intermediateProxy.stop();
                await upstreamServer.stop();
            });

            const proxyConfig = () => ({
                proxyUrl: `http://localhost:${intermediateProxy.port}`
            });

            it("should not trust an unknown upstream CA, even through a tunnel", async () => {
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: proxyConfig()
                });

                const result = await request.get(upstreamServer.urlFor('/test-url'))
                    .catch(e => e);

                expect(result).to.be.instanceOf(Error);
                // The tunnel itself was fine - it's the upstream certificate we reject:
                expect(tunnelledConnections).to.equal(1);
            });

            it("should trust the upstream CA when it is explicitly configured", async () => {
                await server.forAnyRequest().thenPassThrough({
                    additionalTrustedCAs: [{ cert: upstreamCa.cert }],
                    proxyConfig: proxyConfig()
                });

                expect(await request.get(upstreamServer.urlFor('/test-url')))
                    .to.equal("Upstream says hi!");
                expect(tunnelledConnections).to.equal(1);
            });

        });

        describe("when the upstream proxy fails", () => {

            const testCa = {
                keyPath: './test/fixtures/test-ca.key',
                certPath: './test/fixtures/test-ca.pem'
            };

            let proxy: TestProxy;
            let httpsRemoteServer: Mockttp;
            let remoteEndpoint: MockedEndpoint;

            beforeEach(async () => {
                httpsRemoteServer = getLocal({ https: testCa });
                await httpsRemoteServer.start();
                remoteEndpoint = await httpsRemoteServer.forGet('/test-url')
                    .thenReply(200, "Remote HTTPS server says hi!");
            });

            afterEach(async () => {
                await proxy.stop();
                await httpsRemoteServer.stop();
            });

            const startServer = async (options: { simulateConnectionErrors?: boolean } = {}) => {
                server = getLocal({ https: testCa });
                await server.start();
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: { proxyUrl: proxy.url },
                    ...options
                });
                process.env = _.merge({}, process.env, server.proxyEnv);
            };

            it("should treat a refused CONNECT as a failure to reach the upstream", async () => {
                proxy = await startTestProxy({ behaviour: 'reject-502' });
                await startServer();

                const ruleEvents: RuleEvent[] = [];
                await server.on('rule-event', (event) => ruleEvents.push(event));

                const response = await request.get({
                    url: httpsRemoteServer.urlFor('/test-url'),
                    simple: false,
                    resolveWithFullResponse: true
                });

                // We never reached the target, so this is our own connection failure, not a
                // response to pass on as if the target had sent it:
                expect(response.statusCode).to.equal(502);
                expect(response.headers['x-test-proxy']).to.equal(undefined);
                expect((await remoteEndpoint.getSeenRequests()).length).to.equal(0);

                const isAbortEvent = ({ eventType }: RuleEvent) => eventType === 'passthrough-abort';
                await pollUntil(() => ruleEvents.some(isAbortEvent));
            });

            it("should return a 502 and report an upstream abort if the proxy drops the connection", async () => {
                proxy = await startTestProxy({ behaviour: 'drop' });
                await startServer();

                const ruleEvents: RuleEvent[] = [];
                await server.on('rule-event', (event) => ruleEvents.push(event));

                const result: Error & { statusCode?: number } = await request
                    .get(httpsRemoteServer.urlFor('/test-url'))
                    .catch(e => e);

                expect(result).to.be.instanceOf(Error);
                expect(result.statusCode).to.equal(502);
                expect((await remoteEndpoint.getSeenRequests()).length).to.equal(0);

                const isAbortEvent = ({ eventType }: RuleEvent) => eventType === 'passthrough-abort';
                await pollUntil(() => ruleEvents.some(isAbortEvent));
                const eventData = ruleEvents.find(isAbortEvent)!.eventData as {
                    downstreamAborted: boolean,
                    tags: string[]
                };
                expect(eventData.downstreamAborted).to.equal(false);
                // Proxy failures are tagged just like upstream server failures,
                // with no way to tell the two apart:
                expect(eventData.tags.some((tag) => tag.startsWith('passthrough-error:')))
                    .to.equal(true);
            });

            it("should reset the downstream connection if simulateConnectionErrors is set", async () => {
                proxy = await startTestProxy({ behaviour: 'drop' });
                await startServer({ simulateConnectionErrors: true });

                const result: Error & { statusCode?: number } = await request
                    .get(httpsRemoteServer.urlFor('/test-url'))
                    .catch(e => e);

                expect(result).to.be.instanceOf(Error);
                // A connection-level failure, rather than a 502 response:
                expect(result.statusCode).to.equal(undefined);
            });

        });

        describe("with a remote client", () => {

            const adminServer = getAdminServer();

            before(() => adminServer.start(TEST_ADMIN_SERVER_PORT));
            after(() => adminServer.stop());

            beforeEach(async () => {
                server = getRemote({ adminServerUrl: TEST_ADMIN_SERVER_URL });
                await server.start();

                // Configure Request to use the *first* server as a proxy
                process.env = _.merge({}, process.env, server.proxyEnv);
            });

            describe("to an HTTPS proxy", () => {

                const intermediateProxy = getLocal({
                    https: {
                        keyPath: './test/fixtures/untrusted-ca.key',
                        certPath: './test/fixtures/untrusted-ca.pem'
                    }
                });
                // HTTPS proxy - note that the remote server is plain HTTP.

                let proxyEndpoint: MockedEndpoint;

                beforeEach(async () => {
                    await intermediateProxy.start();
                    proxyEndpoint = await intermediateProxy.forAnyRequest().thenPassThrough(); // Totally neutral proxy
                });

                afterEach(() => intermediateProxy.stop());

                it("should not trust unknown proxy CAs by default", async () => {
                    // Remote server sends fixed response on this one URL:
                    await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                    // Mockttp forwards requests via our intermediate proxy
                    await server.forAnyRequest().thenPassThrough({
                        proxyConfig: {
                            proxyUrl: intermediateProxy.url
                        }
                    });

                    const result = await request.get(remoteServer.urlFor("/test-url")).catch(e => e);

                    expect(result).to.be.instanceOf(Error);
                    expect(result.message).to.match(/self(-| )signed certificate/); // Dash varies by Node version
                });

                it("should trust the remote proxy's CA if explicitly specified", async () => {
                    // Remote server sends fixed response on this one URL:
                    await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                    // Mockttp forwards requests via our intermediate proxy
                    await server.forAnyRequest().thenPassThrough({
                        proxyConfig: {
                            proxyUrl: intermediateProxy.url,
                            trustedCAs: [
                                { cert: await fs.readFile('./test/fixtures/untrusted-ca.pem') }
                            ]
                        }
                    });

                    const response = await request.get(remoteServer.urlFor("/test-url"));

                    // We get a successful response
                    expect(response).to.equal("Remote server says hi!");
                    // And it went via the intermediate proxy
                    expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
                });

                it("should trust the remote proxy's CA if explicitly specified as additional", async () => {
                    // Remote server sends fixed response on this one URL:
                    await remoteServer.forGet('/test-url').thenReply(200, "Remote server says hi!");

                    // Mockttp forwards requests via our intermediate proxy
                    await server.forAnyRequest().thenPassThrough({
                        proxyConfig: {
                            proxyUrl: intermediateProxy.url,
                            additionalTrustedCAs: [
                                { cert: (await fs.readFile('./test/fixtures/untrusted-ca.pem')).toString() }
                            ]
                        }
                    });

                    const response = await request.get(remoteServer.urlFor("/test-url"));

                    // We get a successful response
                    expect(response).to.equal("Remote server says hi!");
                    // And it went via the intermediate proxy
                    expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
                });

            });

        });

        describe("with a PAC file", () => {
            const https = {
                keyPath: './test/fixtures/test-ca.key',
                certPath: './test/fixtures/test-ca.pem'
            };

            const intermediateProxy = getLocal({ https });

            beforeEach(async () => {
                server = getLocal({ https });
                await server.start();

                await intermediateProxy.start();

                process.env = _.merge({}, process.env, server.proxyEnv);
            });

            afterEach(async () => {
                await intermediateProxy.stop();
            });

            const requestWithPac = async (
                pacFile: string,
                targetUrl = 'http://example.com/',
                pacPath = '/proxy.pac'
            ) => {
                await remoteServer.forGet(pacPath).thenReply(200, pacFile);
                await server.forAnyRequest().thenPassThrough({
                    proxyConfig: {
                        proxyUrl: `pac+${remoteServer.url}${pacPath}`
                    }
                });

                return request.get({
                    url: targetUrl,
                    // Each request gets a fresh connection, and so fresh PAC agent & results:
                    headers: { connection: 'close' },
                    simple: false,
                    resolveWithFullResponse: true
                });
            };

            // Goes direct to the remote server if all conditions hold, or fails, reporting which didn't:
            const expectPacCondition = async (condition: string | string[], topLevel = '') => {
                const conditions = [condition].flat();
                await remoteServer.forGet('/remote-response').thenReply(200, 'Remote response');
                const start = Date.now();
                const response = await requestWithPac(`${topLevel}
                    function FindProxyForURL(url, host) {
                        var failed = [${conditions.map((c) => `(${c}) === true`).join(', ')}]
                            .map(function (passed, i) { return passed ? null : i; })
                            .filter(function (i) { return i !== null; });
                        return failed.length ? "PROXY failed-" + failed.join("-") + ".invalid:8080" : "DIRECT";
                    }
                `, remoteServer.urlFor('/remote-response'));

                const body: string = response.body;
                const failed = body.match(/failed-([\d-]+)\.invalid/)?.[1].split('-').map(Number) ?? [];
                expect(body).to.equal('Remote response',
                    `Expected ${failed.length ? failed.map((i) => conditions[i]).join(', ') : condition} ` +
                    `to be true (after ${Date.now() - start}ms)`
                );
            };

            it("should use the first PAC proxy that connects, including SOCKS proxies", async () => {
                const refusingProxy = await startTestProxy({ behaviour: 'reject-502' });
                const socksProxy = getLocal({ socks: true });
                await socksProxy.start();

                try {
                    await intermediateProxy.forAnyRequest().thenReply(200, 'Proxied');
                    const socksEndpoint = await socksProxy.forAnyRequest().thenPassThrough();
                    await remoteServer.forGet('/remote-response').thenReply(200, 'Remote response');

                    await remoteServer.forGet('/proxy.pac').thenReply(200, `function FindProxyForURL(url, host) {
                        return host === "example.com"
                            ? "PROXY invalid-proxy.invalid:8080; " +
                                "PROXY localhost:${refusingProxy.port}; " +
                                "PROXY ${url.parse(intermediateProxy.url).host}"
                            : "SOCKS5 localhost:${socksProxy.port}";
                    }`);
                    await server.forAnyRequest().thenPassThrough({
                        proxyConfig: { proxyUrl: `pac+${remoteServer.urlFor('/proxy.pac')}` }
                    });

                    expect(await request.get('http://example.com/')).to.equal('Proxied');
                    expect(refusingProxy.connectRequests.length).to.equal(1);

                    expect(await request.get(remoteServer.urlFor('/remote-response'))).to.equal('Remote response');
                    expect((await socksEndpoint.getSeenRequests()).length).to.equal(1);
                } finally {
                    await refusingProxy.stop();
                    await socksProxy.stop();
                }
            });

            it("should connect directly with strict TLS checks, showing only the target origin to the PAC script", async () => {
                const httpsTarget = getLocal({ https });
                await httpsTarget.start();

                try {
                    await httpsTarget.forGet('/test-url').thenReply(200, "HTTPS target says hi!");
                    const response = await requestWithPac(`function FindProxyForURL(url, host) {
                        return url === "https://localhost:${httpsTarget.port}/" && host === "localhost"
                            ? "DIRECT"
                            : "PROXY invalid-proxy.invalid:8080";
                    }`, httpsTarget.urlFor('/test-url?secret-token=1'));

                    expect(response.body).to.equal("HTTPS target says hi!");
                } finally {
                    await httpsTarget.stop();
                }
            });

            it("should use the configured trusted CAs to fetch the PAC file", async () => {
                const pacServer = getLocal({
                    https: {
                        keyPath: './test/fixtures/untrusted-ca.key',
                        certPath: './test/fixtures/untrusted-ca.pem'
                    }
                });
                await pacServer.start();

                try {
                    const pacFile = `function FindProxyForURL(url, host) { return "PROXY ${url.parse(intermediateProxy.url).host}"; }`;
                    await pacServer.forGet('/proxy-all').thenReply(200, pacFile);
                    await intermediateProxy.forAnyRequest().thenReply(200, 'Proxied');

                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: true,
                        proxyConfig: {
                            proxyUrl: `pac+${pacServer.url}/proxy-all`
                        }
                    });

                    const untrustedResult = await request.get('https://example.com/').catch(e => e);
                    expect(untrustedResult).to.be.instanceOf(Error);
                    expect(untrustedResult.message).to.include('502');

                    await server.reset();
                    await server.forAnyRequest().thenPassThrough({
                        ignoreHostHttpsErrors: true,
                        proxyConfig: {
                            proxyUrl: `pac+${pacServer.url}/proxy-all`,
                            additionalTrustedCAs: [{ certPath: './test/fixtures/untrusted-ca.pem' }]
                        }
                    });

                    expect(await request.get('https://example.com/')).to.equal('Proxied');
                } finally {
                    await pacServer.stop();
                }
            });

            it("should follow up to 5 PAC file redirects, but never to HTTP from HTTPS, and refuse huge PAC files", async () => {
                const pacServer = getLocal({ https });
                await pacServer.start();

                try {
                    const directPac = `function FindProxyForURL(url, host) { return "DIRECT"; }`;
                    await remoteServer.forGet('/remote-response').thenReply(200, 'Remote response');
                    await remoteServer.forGet('/proxy.pac').thenReply(200, directPac);
                    await pacServer.forGet('/proxy.pac').thenReply(200, directPac);

                    const addRedirects = async (name: string, count: number, finalUrl: string) => {
                        for (let i = 0; i < count; i++) {
                            await remoteServer.forGet(`/${name}-${i}`).thenReply(302, '', {
                                location: i === count - 1 ? finalUrl : `/${name}-${i + 1}`
                            });
                        }
                    };
                    await addRedirects('five', 5, pacServer.urlFor('/proxy.pac'));
                    await addRedirects('six', 6, '/proxy.pac');
                    await pacServer.forGet('/downgrade').thenReply(302, '', {
                        location: remoteServer.urlFor('/proxy.pac')
                    });
                    await remoteServer.forGet('/huge.pac').thenReply(200,
                        `${directPac} //${'x'.repeat(2 * 1024 * 1024)}`
                    );

                    for (const [pacUrl, expectedStatus] of [
                        [remoteServer.urlFor('/five-0'), 200],
                        [remoteServer.urlFor('/six-0'), 502],
                        [pacServer.urlFor('/downgrade'), 502],
                        [remoteServer.urlFor('/huge.pac'), 502]
                    ] as const) {
                        await server.reset();
                        await server.forAnyRequest().thenPassThrough({
                            proxyConfig: { proxyUrl: `pac+${pacUrl}` }
                        });
                        const response = await request.get({
                            url: remoteServer.urlFor('/remote-response'),
                            simple: false,
                            resolveWithFullResponse: true
                        });
                        expect(response.statusCode).to.equal(expectedStatus, pacUrl);
                    }
                } finally {
                    await pacServer.stop();
                }
            });

            describe("with simulated DNS", () => {
                const realLookup = dns.promises.lookup;
                let lookups: string[];
                // Results are cached across runs, so each test uses its own unique hostnames:
                let id: string;

                beforeEach(() => {
                    lookups = [];
                    id = `t${Date.now()}`;
                    const fakeLookup = async (hostname: string, options: dns.LookupOptions) => {
                        if (!hostname.endsWith('.test')) return realLookup(hostname, options);

                        lookups.push(hostname);
                        if (hostname.endsWith('.fast.test')) return { address: '10.1.2.3', family: 4 };
                        if (hostname.endsWith('.missing.test')) throw Object.assign(new Error('Not found'), { code: 'ENOTFOUND' });
                        if (hostname.endsWith('.delayed.test')) {
                            await delay(600);
                            return { address: '10.4.5.6', family: 4 };
                        }
                        return new Promise<never>(() => {}); // Never resolves
                    };
                    dns.promises.lookup = fakeLookup as typeof realLookup;
                });

                afterEach(() => {
                    dns.promises.lookup = realLookup;
                });

                it("should wait briefly for PAC DNS in parallel, sharing & caching answers, without delaying other scripts", async () => {
                    const conditions = (i: number) => [
                        `dnsResolve("a.${id}.fast.test") === "10.1.2.3"`,
                        `dnsResolve("${i}.${id}.slow.test") === null`,
                        `dnsResolve("b.${id}.fast.test") === "10.1.2.3"`
                    ];
                    const delayed = (result: string) => `dnsResolve("${id}.delayed.test") === ${result}`;

                    const start = Date.now();
                    const firstRequests = Promise.all([
                        ...[1, 2, 3, 4, 5].map((i) => expectPacCondition(conditions(i))),
                        expectPacCondition(delayed('null'))
                    ]);
                    await delay(50);

                    const otherStart = Date.now();
                    await expectPacCondition('true');
                    expect(Date.now() - otherStart).to.be.lessThan(250);

                    // This joins the delayed lookup later, but shares its time limit:
                    await delay(250);
                    await Promise.all([firstRequests, expectPacCondition(delayed('null'))]);
                    expect(Date.now() - start).to.be.within(500, 1500);

                    // Timeouts are cached, and replaced by late answers:
                    await delay(150);
                    const cachedStart = Date.now();
                    await expectPacCondition([...conditions(1), delayed('"10.4.5.6"')]);
                    expect(Date.now() - cachedStart).to.be.lessThan(250);

                    expect(lookups.filter((hostname) => hostname.includes('delayed'))).to.have.length(1);
                    expect(_.uniq(lookups).sort()).to.deep.equal([
                        `a.${id}.fast.test`,
                        `b.${id}.fast.test`,
                        `${id}.delayed.test`,
                        ...[1, 2, 3, 4, 5].map((i) => `${i}.${id}.slow.test`)
                    ].sort());
                });

                it("should support PAC DNS lookups at the top level and in global state", async () => {
                    await expectPacCondition([
                        'topLevelIp === "10.1.2.3"',
                        `cachedResolve("${id}.fast.test") === "10.1.2.3"`,
                        `cachedResolve("${id}.missing.test") === null`,
                        `cachedResolve("other.${id}.fast.test") === "10.1.2.3"`
                    ], `
                        var topLevelIp = dnsResolve("top.${id}.fast.test");

                        var cache = {};
                        function cachedResolve(hostname) {
                            if (!(hostname in cache)) cache[hostname] = dnsResolve(hostname);
                            return cache[hostname];
                        }
                    `);
                });

                it("should fail clearly if a PAC script needs too many DNS lookups", async () => {
                    const response = await requestWithPac(`function FindProxyForURL(url, host) {
                        for (var i = 0; i < 5; i++) dnsResolve(i + ".${id}.fast.test");
                        return "DIRECT";
                    }`, remoteServer.urlFor('/'));

                    expect(response.statusCode).to.equal(502);
                    expect(response.body).to.include('PAC script needed too many DNS lookups');
                    expect(lookups).to.have.length(4);
                });
            });

            it("should support the standard PAC helper & date/time functions", async () => {
                const localIps = Object.values(os.networkInterfaces())
                    .flat()
                    .filter((iface) => iface?.family === 'IPv4')
                    .map((iface) => iface!.address);

                await expectPacCondition([
                    'isPlainHostName("www")',
                    '!isPlainHostName("www.example.com")',
                    'dnsDomainIs("www.example.com", ".example.com")',
                    '!dnsDomainIs("www", ".example.com")',
                    'localHostOrDomainIs("www", "www.example.com")',
                    '!localHostOrDomainIs("www.other.com", "www.example.com")',
                    'dnsDomainLevels("www.example.com") === 2',
                    'shExpMatch("http://a.example.com/x", "*.example.com/*")',
                    '!shExpMatch("a.exampleXcom", "*.example.com")',
                    'shExpMatch("abcdomain.com", "(*.abcdomain.com|abcdomain.com)")',
                    'shExpMatch("host1.corp", "host[0-9].corp")',
                    'isInNet("10.1.2.3", "10.0.0.0", "255.0.0.0")',
                    '!isInNet("11.1.2.3", "10.0.0.0", "255.0.0.0")',
                    'isInNet(host, "127.0.0.0", "255.0.0.0")',
                    'dnsResolve("LOCALHOST") === "127.0.0.1"',
                    'isResolvable("localhost")',
                    'dnsResolve("unresolvable.invalid") === null',
                    `${JSON.stringify(localIps)}.includes(myIpAddress())`,
                    'weekdayRange("TUE", "GMT")',
                    'weekdayRange("SAT", "TUE", "GMT")',
                    '!weekdayRange("WED", "MON", "GMT")',
                    'dateRange(15, "GMT")',
                    '!dateRange(16, "GMT")',
                    'dateRange("NOV", "JAN", "GMT")',
                    'dateRange(1, "JAN", 2026, 15, "DEC", 2026, "GMT")',
                    '!dateRange(1, "JAN", 2026, 14, "DEC", 2026, "GMT")',
                    'timeRange(10, "GMT")',
                    '!timeRange(11, "GMT")',
                    'timeRange(22, 11, "GMT")',
                    'timeRange(10, 30, 15, 10, 30, 16, "GMT")',
                    '!timeRange(10, 30, 16, 10, 30, 20, "GMT")',
                    'timeRange(new Date().getHours())' // Local time
                ], `
                    // Tuesday 15th December 2026, 10:30:15 GMT:
                    var RealDate = Date;
                    Date = class extends RealDate {
                        constructor(...args) {
                            if (args.length) super(...args);
                            else super(RealDate.UTC(2026, 11, 15, 10, 30, 15));
                        }
                    };
                `);
            });

            describe("that is malicious", () => {

                let unhandledRejections: unknown[];
                const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);

                beforeEach(() => {
                    unhandledRejections = [];
                    process.on('unhandledRejection', onUnhandledRejection);
                });

                afterEach(() => {
                    process.removeListener('unhandledRejection', onUnhandledRejection);
                    expect(unhandledRejections).to.deep.equal([]);
                });

                it("should quickly fail PAC scripts that exceed resource limits, and contain stack overflows", async function () {
                    this.timeout(5000);
                    for (const [description, script] of [
                        ['loops forever at the top level', 'while (true) {} function FindProxyForURL() {}'],
                        ['uses a catastrophic regex', `function FindProxyForURL() { return /^(a|a)+b$/.test("${'a'.repeat(40)}!") ? "DIRECT" : "DIRECT"; }`],
                        ['allocates unlimited memory', 'function FindProxyForURL() { var a = []; while (true) a.push("x".repeat(1e6)); }'],
                        ['is huge', `if (false) { ${'f(a, b);'.repeat(120_000)} } function FindProxyForURL() { while (true) {} }`],
                        ['returns a huge result', 'function FindProxyForURL() { return "DIRECT" + " ".repeat(2e6); }']
                    ]) {
                        await server.reset();
                        const start = Date.now();
                        const response = await requestWithPac(script, remoteServer.urlFor('/'), `/${description.replace(/\W+/g, '-')}.pac`);
                        expect(response.statusCode).to.equal(502, description);
                        expect(Date.now() - start).to.be.lessThan(1000, description);
                    }

                    await server.reset();
                    await expectPacCondition(`(() => {
                        try {
                            (function f() { return f() + 1; })();
                        } catch (e) {
                            return e instanceof RangeError;
                        }
                    })()`);
                });

                it("should kill blocking PAC scripts without delaying others for long, and retry them later", async function () {
                    this.timeout(5000);
                    // Blocks the first time it's fetched, but is fixed for later fetches:
                    let fetchCount = 0;
                    await remoteServer.forGet('/blocking.pac').always().thenCallback(() => ({
                        statusCode: 200,
                        body: fetchCount++ === 0
                            ? `function FindProxyForURL() { var x = (1n << 60001n) - 1n; for (;;) x.toString(); }`
                            : `function FindProxyForURL() { return "DIRECT"; }`
                    }));
                    await remoteServer.forGet('/direct.pac').thenReply(200,
                        `function FindProxyForURL() { return "DIRECT"; }`
                    );
                    await remoteServer.forGet('/remote-response').thenReply(200, 'Remote response');
                    await remoteServer.forGet('/blocked').thenReply(200, 'Recovered response');

                    await server.forGet(remoteServer.urlFor('/blocked')).thenPassThrough({
                        proxyConfig: { proxyUrl: `pac+${remoteServer.urlFor('/blocking.pac')}` }
                    });
                    await server.forGet(remoteServer.urlFor('/remote-response')).thenPassThrough({
                        proxyConfig: { proxyUrl: `pac+${remoteServer.urlFor('/direct.pac')}` }
                    });

                    const timedRequest = async (url: string) => {
                        const start = Date.now();
                        const response = await request.get({
                            url,
                            headers: { connection: 'close' },
                            simple: false,
                            resolveWithFullResponse: true
                        });
                        return { response, duration: Date.now() - start };
                    };

                    let lastTick = Date.now();
                    let maxEventLoopDelay = 0;
                    const ticker = setInterval(() => {
                        maxEventLoopDelay = Math.max(maxEventLoopDelay, Date.now() - lastTick);
                        lastTick = Date.now();
                    }, 5);

                    try {
                        const blocked = timedRequest(remoteServer.urlFor('/blocked'));
                        await delay(50); // Make sure the blocking script is running first
                        const other = await timedRequest(remoteServer.urlFor('/remote-response'));

                        expect((await blocked).response.statusCode).to.equal(502);
                        expect((await blocked).duration).to.be.greaterThan(900);
                        expect(other.response.body).to.equal('Remote response');
                        expect(other.duration).to.be.lessThan(2000);
                        expect(maxEventLoopDelay).to.be.lessThan(200);
                    } finally {
                        clearInterval(ticker);
                    }

                    // Once killed, the PAC URL fails immediately for a while, even if its content changes:
                    const repeated = await timedRequest(remoteServer.urlFor('/blocked'));
                    expect(fetchCount).to.equal(2);
                    expect(repeated.response.statusCode).to.equal(502);
                    expect(repeated.duration).to.be.lessThan(200);

                    // But it's eventually retried, so temporary problems recover:
                    const realNow = Date.now;
                    Date.now = () => realNow() + 10_000;
                    try {
                        const retried = await timedRequest(remoteServer.urlFor('/blocked'));
                        expect(retried.response.body).to.equal('Recovered response');
                    } finally {
                        Date.now = realNow;
                    }
                });

                it("should fail closed, without leaking secrets, if a PAC script gives no usable proxies", async () => {
                    const proxyEndpoint = await intermediateProxy.forAnyRequest().thenReply(200, 'Proxied');
                    const results = [
                        'undefined',
                        '" ; "',
                        '"PROXY invalid-proxy.invalid:8080; SOCKS invalid-proxy.invalid:1080"',
                        `"PROXY secret-user:secret-password@${url.parse(intermediateProxy.url).host}"`,
                        '(function () { throw new Error("secret-error"); })()'
                    ];

                    for (const [i, result] of results.entries()) {
                        await server.reset();
                        await remoteServer.forGet(`/secret-${i}.pac`).thenReply(200,
                            `function FindProxyForURL(url, host) { return ${result}; }`
                        );
                        await server.forAnyRequest().thenPassThrough({
                            proxyConfig: {
                                proxyUrl: `pac+http://secret-user:secret-password@localhost:${remoteServer.port}/secret-${i}.pac?secret-token`
                            }
                        });

                        const response = await request.get({
                            url: 'http://example.com/',
                            headers: { connection: 'close' },
                            simple: false,
                            resolveWithFullResponse: true
                        });
                        expect(response.statusCode).to.equal(502, result);
                        expect(response.body).to.not.include('secret', result);
                    }

                    expect((await proxyEndpoint.getSeenRequests()).length).to.equal(0);
                });
            });
        });

    });

});