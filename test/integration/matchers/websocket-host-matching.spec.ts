import WebSocket from 'isomorphic-ws';

import { getLocal, Mockttp } from "../../..";
import { nodeOnly } from "../../test-utils";

nodeOnly(() => {
    describe("WebSocket host & port matching", () => {

        // Connects directly, but with a Host header naming the target. Resolves if a rule
        // accepts the connection, and rejects otherwise.
        const connect = (server: Mockttp, protocol: 'ws' | 'wss', host: string) =>
            new Promise<void>((resolve, reject) => {
                const ws = new WebSocket(`${protocol}://localhost:${server.port}`, {
                    headers: { host }
                });
                ws.on('open', () => {
                    ws.close();
                    resolve();
                });
                ws.on('error', reject);
            });

        ([
            ['ws', 80, {}],
            ['wss', 443, {
                https: {
                    keyPath: 'test/fixtures/test-ca.key',
                    certPath: 'test/fixtures/test-ca.pem'
                }
            }]
        ] as const).forEach(([protocol, defaultPort, options]) => {
            describe(`for ${protocol} requests on the default port`, () => {
                const server = getLocal(options);

                beforeEach(() => server.start());
                afterEach(() => server.stop());

                it("should match forPort", async () => {
                    await server.forAnyWebSocket().forPort(defaultPort).thenPassivelyListen();
                    await connect(server, protocol, 'example.com');
                });

                it("should match forHost with an explicit default port", async () => {
                    await server.forAnyWebSocket()
                        .forHost(`example.com:${defaultPort}`)
                        .thenPassivelyListen();
                    await connect(server, protocol, 'example.com');
                });

                it("should match forHost regardless of case", async () => {
                    await server.forAnyWebSocket().forHost('Example.com').thenPassivelyListen();
                    await connect(server, protocol, 'example.com');
                });

                it("should match forHostname regardless of case", async () => {
                    await server.forAnyWebSocket().forHostname('Example.com').thenPassivelyListen();
                    await connect(server, protocol, 'example.com');
                });
            });
        });
    });
});
