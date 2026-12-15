// These break because they use synthetic default imports internally for core node
// packages, so we declare the parts we use here instead:
declare module 'https-proxy-agent' {
    import type * as net from 'net';
    import type * as tls from 'tls';
    import type * as http from 'http';
    import { Agent, AgentConnectOpts } from 'agent-base';

    export class HttpsProxyAgent extends Agent {
        constructor(proxy: string | URL, opts?: http.AgentOptions & tls.ConnectionOptions);
        connect(req: http.ClientRequest, opts: AgentConnectOpts): Promise<net.Socket>;
    }
}

declare module 'socks-proxy-agent';
