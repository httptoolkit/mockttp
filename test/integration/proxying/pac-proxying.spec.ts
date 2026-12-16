import { getLocal } from "../../..";
import { expect } from "../../test-utils";

// These run in browsers too, where they test against the bundled admin server, which checks that
// PAC support (and its worker) still works when Mockttp is bundled.
describe("Forwarding via a PAC file", () => {

    const server = getLocal();
    const remoteServer = getLocal();
    const intermediateProxy = getLocal();

    beforeEach(() => Promise.all([
        server.start(),
        remoteServer.start(),
        intermediateProxy.start()
    ]));

    afterEach(() => Promise.all([
        server.stop(),
        remoteServer.stop(),
        intermediateProxy.stop()
    ]));

    // Each test uses its own PAC URL, since failures are remembered per URL:
    const forwardViaPac = async (pacPath: string, pacFindProxy: string) => {
        await remoteServer.forGet(pacPath).thenReply(200, `
            function FindProxyForURL(url, host) { ${pacFindProxy} }
        `);
        await remoteServer.forGet('/remote-response').thenReply(200, 'Remote response');
        await server.forGet('/remote-response').thenForwardTo(remoteServer.url, {
            proxyConfig: { proxyUrl: `pac+${remoteServer.urlFor(pacPath)}` }
        });
    };

    it("should forward via the proxy chosen by the PAC file", async () => {
        const proxyEndpoint = await intermediateProxy.forAnyRequest().thenPassThrough();
        await forwardViaPac('/via-proxy.pac', `
            return "PROXY localhost:${intermediateProxy.port}";
        `);

        const response = await fetch(server.urlFor('/remote-response'));

        expect(response.status).to.equal(200);
        expect(await response.text()).to.equal('Remote response');
        expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
    });

    it("should support DNS lookups in PAC files", async () => {
        await forwardViaPac('/dns.pac', `
            return isInNet(dnsResolve("localhost"), "127.0.0.0", "255.0.0.0") && isResolvable(host)
                ? "DIRECT"
                : "PROXY invalid-proxy.invalid:8080";
        `);

        const response = await fetch(server.urlFor('/remote-response'));

        expect(response.status).to.equal(200);
        expect(await response.text()).to.equal('Remote response');
    });

    it("should quickly fail, and then recover, if a PAC script blocks", async function () {
        this.timeout(5000);
        await forwardViaPac('/blocking.pac', `
            var x = (1n << 60003n) - 1n; for (;;) x.toString();
        `);

        const start = Date.now();
        const blockedResponse = await fetch(server.urlFor('/remote-response'));
        expect(blockedResponse.status).to.equal(502);
        expect(Date.now() - start).to.be.lessThan(2000);

        // The worker is replaced, so other PAC files continue to work:
        await server.reset();
        await forwardViaPac('/direct.pac', 'return "DIRECT";');
        const response = await fetch(server.urlFor('/remote-response'));
        expect(await response.text()).to.equal('Remote response');
    });
});
