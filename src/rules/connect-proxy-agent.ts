import type * as net from 'net';
import type * as http from 'http';

import { CustomError } from '@httptoolkit/util';
import { AgentConnectOpts } from 'agent-base';
import { HttpsProxyAgent } from 'https-proxy-agent';

interface ProxyConnectResponse {
    statusCode: number;
    statusText: string;
}

/**
 * An agent that tunnels connections through an HTTP(S) proxy via CONNECT.
 *
 * When a proxy refuses a CONNECT, https-proxy-agent replays the proxy's response as if the
 * target had sent it, unauthenticated even for HTTPS targets. We fail the connection instead.
 */
export class ConnectProxyAgent extends HttpsProxyAgent<string> {
    async connect(req: http.ClientRequest, opts: AgentConnectOpts): Promise<net.Socket> {
        let response: ProxyConnectResponse | undefined;
        const onProxyConnect = (connect: ProxyConnectResponse) => { response = connect; };
        req.once('proxyConnect', onProxyConnect);
        const initialSocketListeners = req.listeners('socket');

        try {
            const socket = await super.connect(req, opts);
            if (response?.statusCode !== 200) {
                socket.destroy();

                // A refusal adds a listener to replay the proxy's response into the request's
                // eventual socket. That could be a later connection (e.g. via a fallback proxy).
                for (const listener of req.listeners('socket')) {
                    if (!initialSocketListeners.includes(listener)) {
                        req.removeListener('socket', listener as (...args: unknown[]) => void);
                    }
                }

                throw new CustomError(
                    `Upstream proxy refused to connect: ${response?.statusCode} ${response?.statusText}`,
                    { code: 'E_PROXY_CONNECT_REFUSED' }
                );
            }
            return socket;
        } finally {
            req.removeListener('proxyConnect', onProxyConnect);
        }
    }
}
