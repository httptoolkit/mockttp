import { getLocal } from "../../..";
import { expect } from "../../test-utils";

// This runs in browsers too, where it tests against the bundled admin server, which checks that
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

    it("should forward via the proxy chosen by the PAC file, using DNS", async () => {
        const proxyEndpoint = await intermediateProxy.forAnyRequest().thenPassThrough();
        await remoteServer.forGet('/proxy.pac').thenReply(200, `function FindProxyForURL(url, host) {
            return isInNet(host, "127.0.0.0", "255.0.0.0") && dnsResolve("unresolvable.invalid") === null
                ? "PROXY localhost:${intermediateProxy.port}"
                : "DIRECT";
        }`);
        await remoteServer.forGet('/remote-response').thenReply(200, 'Remote response');
        await server.forGet('/remote-response').thenForwardTo(remoteServer.url, {
            proxyConfig: { proxyUrl: `pac+${remoteServer.urlFor('/proxy.pac')}` }
        });

        const response = await fetch(server.urlFor('/remote-response'));

        expect(response.status).to.equal(200);
        expect(await response.text()).to.equal('Remote response');
        expect((await proxyEndpoint.getSeenRequests()).length).to.equal(1);
    });
});
