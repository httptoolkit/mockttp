import * as net from 'net';
import * as tls from 'tls';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as dns from 'dns';
import * as dgram from 'dgram';
import { once } from 'events';
import type { Duplex } from 'stream';
import { readFile } from 'fs/promises';
import { setTimeout as delay } from 'timers/promises';

import type { JSValueHandle } from 'quickjs-wasi';
import { Agent, AgentConnectOpts } from 'agent-base';
import { SocksProxyAgent } from 'socks-proxy-agent';

import { ConnectProxyAgent } from './connect-proxy-agent';
import { PAC_UTILS_SCRIPT } from './pac-utils';

// PAC files are untrusted code, so everything about them is tightly limited:
const PAC_FETCH_TIMEOUT_MS = 10_000;
const PAC_MAX_REDIRECTS = 5;
const PAC_MAX_SIZE_BYTES = 2 * 1024 * 1024;
const PAC_EXECUTION_TIMEOUT_MS = 100;
const PAC_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const PAC_DNS_TIMEOUT_MS = 5_000;
const PAC_MAX_PROXIES = 10;

const DIRECT_CONNECT_TIMEOUT_MS = 10_000;
const LOCAL_IP_CACHE_MS = 10_000;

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

const getInterfaceIpv4 = () =>
    Object.values(os.networkInterfaces())
        .flat()
        .find((iface) => iface?.family === 'IPv4' && !iface.internal)
        ?.address ?? '127.0.0.1';

// Connecting a UDP socket sends no packets, but gives us the local address the OS would use to
// reach the internet, which is the best answer when there are multiple interfaces.
async function lookupLocalIpv4(): Promise<string> {
    const socket = dgram.createSocket('udp4');
    try {
        await new Promise<void>((resolve, reject) => {
            socket.once('error', reject);
            socket.connect(53, '8.8.8.8', resolve);
        });
        const { address } = socket.address();
        if (net.isIPv4(address) && address !== '0.0.0.0') return address;
    } catch {
        // No route - fall back to the interface list
    } finally {
        socket.close();
    }
    return getInterfaceIpv4();
}

let localIpCache: { lookup: Promise<string>, result?: string, expires: number } | undefined;

function getLocalIpv4(): Promise<string> {
    if (!localIpCache || localIpCache.expires < Date.now()) {
        const entry: typeof localIpCache = {
            lookup: lookupLocalIpv4(),
            expires: Date.now() + LOCAL_IP_CACHE_MS
        };
        entry.lookup.then((ip) => { entry.result = ip; });
        localIpCache = entry;
    }
    return localIpCache.lookup;
}

const getCachedLocalIpv4 = () =>
    localIpCache && localIpCache.expires >= Date.now()
        ? localIpCache.result
        : undefined;

async function lookupIpv4(hostname: string): Promise<string | null> {
    const timeout = delay(PAC_DNS_TIMEOUT_MS, null, { ref: false });
    const lookup = dns.promises.lookup(hostname, { family: 4 })
        .then(({ address }) => address, () => null);
    return Promise.race([lookup, timeout]);
}

// The compiled engine is immutable, so it's safely shared. Each VM has its own memory & state.
let quickJsModule: Promise<WebAssembly.Module> | undefined;
function getQuickJsModule() {
    if (!quickJsModule) {
        quickJsModule = readFile(require.resolve('quickjs-wasi/quickjs.wasm'))
            .then((wasm) => WebAssembly.compile(wasm));
        quickJsModule.catch(() => { quickJsModule = undefined; });
    }
    return quickJsModule;
}

interface PacHostValues {
    dnsResolve(hostname: string): string | null;
    myIpAddress(): string;
}

type PacScript = (url: string, host: string, hostValues: PacHostValues) => unknown;

/**
 * Load a PAC script into a new sandbox. The returned function runs FindProxyForURL
 * synchronously, using the given values for the host-provided PAC functions.
 */
async function loadPacScript(script: string): Promise<PacScript> {
    const [{ QuickJS }, wasm] = await Promise.all([
        import('quickjs-wasi'), // ESM-only, and a whole JS engine, so loaded only when used
        getQuickJsModule()
    ]);

    let deadline = 0;
    const vm = await QuickJS.create({
        wasm,
        memoryLimit: PAC_MEMORY_LIMIT_BYTES,
        interruptHandler: () => Date.now() > deadline
    });

    let hostValues: PacHostValues | undefined;
    const returnedHandles: JSValueHandle[] = [];
    const toHandle = (value: string | null) => {
        if (value === null) return vm.null;
        const handle = vm.newString(value);
        returnedHandles.push(handle);
        return handle;
    };

    const defineHostFunction = (name: string, fn: (...args: JSValueHandle[]) => JSValueHandle) => {
        const handle = vm.newFunction(name, fn);
        vm.global.setProp(name, handle);
        handle.dispose();
    };
    defineHostFunction('dnsResolve', (hostname) => toHandle(
        hostValues && hostname?.isString ? hostValues.dnsResolve(hostname.toString()) : null
    ));
    defineHostFunction('myIpAddress', () => toHandle(hostValues?.myIpAddress() ?? '127.0.0.1'));

    let findProxyForUrl: JSValueHandle;
    deadline = Date.now() + PAC_EXECUTION_TIMEOUT_MS;
    try {
        vm.evalCode(PAC_UTILS_SCRIPT, 'pac-utils.js').dispose();
        vm.evalCode(script, 'proxy.pac').dispose();
        findProxyForUrl = vm.global.getProp('FindProxyForURL');
    } catch {
        // PAC errors may contain arbitrary content, so we don't expose them
        throw new Error('PAC script could not be loaded');
    }
    if (findProxyForUrl.typeof !== 'function') {
        throw new Error('PAC script does not define FindProxyForURL');
    }

    return (url, host, values) => {
        hostValues = values;
        const args = [vm.newString(url), vm.newString(host)];
        deadline = Date.now() + PAC_EXECUTION_TIMEOUT_MS;
        try {
            const result = vm.callFunction(findProxyForUrl, vm.undefined, ...args);
            try {
                return result.isString ? result.toString() : undefined;
            } finally {
                result.dispose();
            }
        } finally {
            hostValues = undefined;
            args.forEach((arg) => arg.dispose());
            returnedHandles.splice(0).forEach((handle) => handle.dispose());
        }
    };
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
            this.pacScript = fetchPacFile(this.pacUrl, this.ca).then(loadPacScript);
            this.pacScript.catch(() => { this.pacScript = undefined; });
        }
        return this.pacScript;
    }

    private async findProxies(targetUrl: URL): Promise<string[]> {
        const runPacScript = await this.getPacScript();
        const targetHostname = targetUrl.hostname.replace(/^\[|\]$/g, '');

        // Like browsers, if the PAC needs a value we don't have yet (DNS for the target, or our
        // local IP) we look it up and then run the PAC again. DNS is only allowed for the target.
        let targetIp: string | null | undefined = net.isIPv4(targetHostname)
            ? targetHostname
            : undefined;
        let localIp = getCachedLocalIpv4();

        let result: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
            let neededTargetIp = false;
            let neededLocalIp = false;
            let error: unknown;

            try {
                result = runPacScript(targetUrl.href, targetHostname, {
                    dnsResolve: (hostname) => {
                        if (net.isIPv4(hostname)) return hostname;
                        if (hostname !== targetHostname) return null;
                        if (targetIp === undefined) neededTargetIp = true;
                        return targetIp ?? null;
                    },
                    myIpAddress: () => {
                        if (localIp === undefined) neededLocalIp = true;
                        return localIp ?? '127.0.0.1';
                    }
                });
            } catch (e) {
                error = e;
            }

            // The PAC may have failed only because it was missing values, so we rerun even after
            // errors. The VM stays usable after interrupts & OOMs, and reruns are limited to one.
            const needsRerun = (neededTargetIp || neededLocalIp) && attempt === 0;
            if (error && !needsRerun) {
                this.pacScript = undefined; // We start from a clean VM next time
                throw new Error('PAC script execution failed');
            }
            if (!needsRerun) break;

            [targetIp, localIp] = await Promise.all([
                neededTargetIp ? lookupIpv4(targetHostname) : targetIp,
                neededLocalIp ? getLocalIpv4() : localIp
            ]);
        }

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

        // Proxy details may include sensitive internal config, so we don't include them here:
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
                    signal: AbortSignal.timeout(DIRECT_CONNECT_TIMEOUT_MS)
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

        return proxyAgent.connect(req, opts);
    }
}
