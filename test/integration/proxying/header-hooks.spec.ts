import * as http from 'http';

import { getLocal, Mockttp } from "../../..";
import { expect, nodeOnly } from "../../test-utils";
import { streamToBuffer } from "../../../src/util/buffer-utils";

nodeOnly(() => {
    describe("Passthrough header-only hooks", function () {

        let server: Mockttp;
        let upstream: http.Server;
        let upstreamUrl: string;
        let received: { url?: string, headers?: http.IncomingHttpHeaders, body?: string };

        beforeEach(async () => {
            received = {};

            upstream = http.createServer((req, res) => {
                received.url = req.url;
                received.headers = req.headers;
                streamToBuffer(req).then((body) => {
                    received.body = body.toString('utf8');
                    res.writeHead(200, { 'content-type': 'text/plain' });
                    res.end(`upstream:${received.body}`);
                });
            });

            await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
            const address = upstream.address() as { port: number };
            upstreamUrl = `http://127.0.0.1:${address.port}`;

            server = getLocal();
            await server.start();
        });

        afterEach(async () => {
            await server.stop();
            await new Promise<void>((resolve) => upstream.close(() => resolve()));
        });

        it("rewrites request URLs & headers, keeping the original Host header", async () => {
            await server.forAnyRequest().thenPassThrough({
                beforeRequestHeaders: (req) => {
                    expect(req.url).to.equal('http://example.com/start?x=1');
                    expect(req.headers['x-original']).to.equal('yes');

                    return {
                        url: `${upstreamUrl}/rewritten?from=hook`,
                        headers: {
                            ...req.headers,
                            host: 'example.com',
                            'x-added': 'hook'
                        }
                    };
                }
            });

            const response = await new Promise<{ status: number, body: string }>((resolve, reject) => {
                const req = http.request({
                    host: '127.0.0.1',
                    port: server.port,
                    method: 'POST',
                    path: 'http://example.com/start?x=1',
                    headers: {
                        'x-original': 'yes',
                        'content-length': '5'
                    }
                }, (res) => {
                    streamToBuffer(res).then((body) => resolve({
                        status: res.statusCode!,
                        body: body.toString('utf8')
                    }), reject);
                });
                req.on('error', reject);
                req.end('hello');
            });

            expect(response.status).to.equal(200);
            expect(response.body).to.equal('upstream:hello');
            expect(received.url).to.equal('/rewritten?from=hook');
            expect(received.headers!['x-added']).to.equal('hook');
            expect(received.headers!.host).to.equal('example.com');
            expect(received.body).to.equal('hello');
        });

        it("composes with fixed transforms, applying the header hook first", async () => {
            await server.forAnyRequest().thenPassThrough({
                beforeRequestHeaders: (req) => ({
                    headers: { ...req.headers, 'x-hook': 'hook-value' }
                }),
                transformRequest: {
                    updateHeaders: { 'x-static': 'static-value' }
                }
            });

            await new Promise<void>((resolve, reject) => {
                const req = http.request({
                    host: '127.0.0.1',
                    port: server.port,
                    method: 'GET',
                    path: `${upstreamUrl}/combined`
                }, (res) => {
                    res.resume();
                    res.on('end', () => resolve());
                });
                req.on('error', reject);
                req.end();
            });

            expect(received.url).to.equal('/combined');
            expect(received.headers!['x-hook']).to.equal('hook-value');
            expect(received.headers!['x-static']).to.equal('static-value');
        });

        it("rewrites response status & headers without buffering streaming bodies", async () => {
            upstream.removeAllListeners('request');
            upstream.on('request', (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.write('first');
                setTimeout(() => res.end('second'), 1000);
            });

            await server.forAnyRequest().thenPassThrough({
                beforeResponseHeaders: (res) => ({
                    statusCode: 201,
                    headers: {
                        ...res.headers,
                        'x-rewritten': 'yes'
                    }
                })
            });

            const startedAt = Date.now();
            const result = await new Promise<{
                status: number,
                headers: http.IncomingHttpHeaders,
                firstChunkAt: number,
                body: string
            }>((resolve, reject) => {
                const req = http.request({
                    host: '127.0.0.1',
                    port: server.port,
                    path: `${upstreamUrl}/stream`
                }, (res) => {
                    let firstChunkAt = 0;
                    let body = '';
                    res.on('data', (chunk: Buffer) => {
                        if (!firstChunkAt) firstChunkAt = Date.now() - startedAt;
                        body += chunk.toString('utf8');
                    });
                    res.on('end', () => resolve({
                        status: res.statusCode!,
                        headers: res.headers,
                        firstChunkAt,
                        body
                    }));
                });
                req.on('error', reject);
                req.end();
            });

            expect(result.status).to.equal(201);
            expect(result.headers['x-rewritten']).to.equal('yes');
            expect(result.body).to.equal('firstsecond');

            // The first chunk must arrive before the upstream finishes the body.
            // If the hook buffered the response, this would be >= ~1000ms.
            expect(result.firstChunkAt).to.be.lessThan(700);
        });

    });
});
