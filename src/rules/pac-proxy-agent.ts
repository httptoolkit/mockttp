import * as net from 'net';
import * as tls from 'tls';
import * as http from 'http';
import * as https from 'https';
import * as crypto from 'crypto';
import { once } from 'events';
import type { Duplex } from 'stream';

import { Agent, AgentConnectOpts } from 'agent-base';
import { SocksProxyAgent } from 'socks-proxy-agent';

import { ConnectProxyAgent } from './connect-proxy-agent';
import { runPacScript, PacScript } from './pac-runner';

// PAC files are untrusted code, so everything about them is tightly limited:
const PAC_FETCH_TIMEOUT_MS = 10_000;
const PAC_MAX_REDIRECTS = 5;
const PAC_MAX_SIZE_BYTES = 1024 * 1024;
const PAC_MAX_PROXIES = 10;

const CONNECT_TIMEOUT_MS = 10_000;

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

const errorWithCode = (message: string, code: string) =>
    Object.assign(new Error(message), { code });

async function fetchPacFile(url: URL, ca: string[] | undefined): Promise<string> {
    try {
        return await fetchPacFileUnsafe(url, ca);
    } catch (e) {
        // PAC URLs may contain credentials, so we expose only standard error codes:
        const code = (e as { code?: unknown }).code;
        throw new Error(`Failed to load PAC file${
            typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ''
        }`);
    }
}

async function fetchPacFileUnsafe(url: URL, ca: string[] | undefined): Promise<string> {
    const signal = AbortSignal.timeout(PAC_FETCH_TIMEOUT_MS);

    for (let redirects = 0; ; redirects++) {
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const req = url.protocol === 'https:'
                ? https.get(url, { ca, signal }, resolve)
                : http.get(url, { signal }, resolve);
            req.on('error', reject);
        });

        const { statusCode, headers: { location } } = response;
        if (statusCode && REDIRECT_STATUSES.includes(statusCode) && location) {
            response.destroy();
            if (redirects >= PAC_MAX_REDIRECTS) {
                throw errorWithCode('Too many PAC file redirects', 'PAC_TOO_MANY_REDIRECTS');
            }

            const nextUrl = new URL(location, url);
            const isHttp = nextUrl.protocol === 'http:' || nextUrl.protocol === 'https:';
            const isDowngrade = url.protocol === 'https:' && nextUrl.protocol !== 'https:';
            if (!isHttp || isDowngrade) {
                throw errorWithCode('Unsafe PAC file redirect', 'PAC_UNSAFE_REDIRECT');
            }

            url = nextUrl;
            continue;
        }

        if (statusCode !== 200) {
            response.destroy();
            throw errorWithCode('Unexpected PAC file response', `HTTP_${statusCode}`);
        }

        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response as AsyncIterable<Buffer>) {
            size += chunk.length;
            if (size > PAC_MAX_SIZE_BYTES) {
                response.destroy();
                throw errorWithCode('PAC file is too large', 'PAC_TOO_LARGE');
            }
            chunks.push(chunk);
        }
        return Buffer.concat(chunks).toString('utf8');
    }
}

// HTTP proxies are always used via CONNECT, like our non-PAC proxy support:
const PAC_PROXY_SCHEMES: { [type: string]: string | undefined } = {
    PROXY: 'http',
    HTTP: 'http',
    HTTPS: 'https',
    SOCKS: 'socks5h',
    SOCKS5: 'socks5h',
    SOCKS4: 'socks4a'
};

// Host & port only - no credentials, paths or other URL syntax:
const PAC_PROXY_TARGET_REGEX = /^(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.\-_]+):\d{1,5}$/;

export interface PacProxyAgentOptions extends http.AgentOptions {
    /**
     * CAs to trust when loading the PAC file and when connecting to HTTPS proxies it returns.
     */
    ca?: string[];
}

/**
 * An agent that loads a PAC file over HTTP(S), and uses it to pick the proxy for each
 * connection. Like browsers, each proxy that the PAC file returns is tried in turn until
 * one connects successfully.
 */
export class PacProxyAgent extends Agent {

    private readonly pacUrl: URL;
    private readonly ca: string[] | undefined;
    private pacScript: Promise<PacScript> | undefined;

    constructor(pacUrl: string, opts: PacProxyAgentOptions = {}) {
        super(opts);
        this.pacUrl = new URL(pacUrl.replace(/^pac\+/i, ''));
        this.ca = opts.ca;
    }

    private getPacScript() {
        if (!this.pacScript) {
            this.pacScript = fetchPacFile(this.pacUrl, this.ca).then((script) => ({
                script,
                hash: crypto.createHash('sha256').update(script).digest('hex')
            }));
            this.pacScript.catch(() => { this.pacScript = undefined; });
        }
        return this.pacScript;
    }

    private async findProxies(targetUrl: URL): Promise<string[]> {
        const pac = await this.getPacScript();
        const targetHostname = targetUrl.hostname.replace(/^\[|\]$/g, '');

        const { result } = await runPacScript(pac, targetUrl.href, targetHostname);
        if (typeof result !== 'string') throw new Error('PAC script returned an invalid result');

        const proxies = result.split(';').map((proxy) => proxy.trim()).filter(Boolean);
        if (proxies.length === 0) throw new Error('PAC script returned no proxies');
        return proxies.slice(0, PAC_MAX_PROXIES);
    }

    async connect(req: http.ClientRequest, opts: AgentConnectOpts): Promise<Duplex> {
        const protocol = opts.secureEndpoint ? 'https:' : 'http:';
        const host = opts.host && net.isIPv6(opts.host) ? `[${opts.host}]` : opts.host;
        // PAC scripts see only the origin: paths & queries are often sensitive, and are never
        // visible to CONNECT proxies anyway.
        const targetUrl = new URL(`${protocol}//${host}:${opts.port}/`);

        const proxies = await this.findProxies(targetUrl);

        const errors: Error[] = [];
        for (const proxy of proxies) {
            try {
                return await this.connectVia(proxy, req, opts);
            } catch (e) {
                errors.push(e as Error);
            }
        }

        throw new AggregateError(errors,
            `Failed to connect to ${targetUrl.host} via any of ${proxies.length} PAC proxies`
        );
    }

    private async connectVia(
        proxy: string,
        req: http.ClientRequest,
        opts: AgentConnectOpts
    ): Promise<Duplex> {
        const [type, target, ...rest] = proxy.split(/\s+/);

        if (type.toUpperCase() === 'DIRECT' && target === undefined) {
            const socket = opts.secureEndpoint ? tls.connect(opts) : net.connect(opts);
            try {
                await once(socket, 'connect', {
                    signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS)
                });
            } catch (e) {
                socket.destroy();
                throw e;
            }
            return socket;
        }

        const scheme = PAC_PROXY_SCHEMES[type.toUpperCase()];
        if (!scheme || !target || rest.length || !PAC_PROXY_TARGET_REGEX.test(target)) {
            throw new Error('Invalid PAC proxy entry');
        }

        const proxyUrl = `${scheme}://${target}`;
        const proxyOptions = this.ca ? { ca: this.ca } : {};
        const proxyAgent: { connect(req: http.ClientRequest, opts: AgentConnectOpts): Promise<Duplex> } =
            scheme.startsWith('socks')
                ? new SocksProxyAgent(proxyUrl, proxyOptions)
                : new ConnectProxyAgent(proxyUrl, proxyOptions);

        const connection = proxyAgent.connect(req, opts);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                connection,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(
                        errorWithCode('PAC proxy connection timed out', 'ETIMEDOUT')
                    ), CONNECT_TIMEOUT_MS);
                })
            ]);
        } catch (e) {
            connection.then((socket) => socket.destroy(), () => {});
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }
}
