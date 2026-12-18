import { parentPort } from 'worker_threads';
import { isIPv4 } from 'net';
import { brotliDecompress } from 'zlib';
import { promisify } from 'util';

import { QuickJS, Intrinsics, JSValueHandle } from 'quickjs-wasi';
import QUICKJS_WASM_BROTLI_BASE64 from 'quickjs-wasi/quickjs.wasm';

import { PAC_UTILS_SCRIPT } from './pac-utils';
import {
    PacWorkerRequest,
    PacWorkerMessage,
    PacWorkerResponse,
    PacDnsQuery,
    PacDnsAnswer,
    getDnsQueryKey
} from './pac-protocol';

// Runs PAC scripts in QuickJS, in a worker thread so that the main thread can kill it if a script
// blocks for too long. QuickJS's own interrupts are the normal limit, but can't catch everything.
// This is bundled at build time into a single self-contained script, with the wasm inlined, so
// that it works even when Mockttp itself is bundled.

const PAC_EXECUTION_TIMEOUT_MS = 200;
const PAC_MEMORY_LIMIT_BYTES = 8 * 1024 * 1024;
const PAC_STACK_LIMIT_BYTES = 256 * 1024;
const PAC_MAX_RESULT_LENGTH = 64 * 1024;
const MAX_LOADED_SCRIPTS = 16;
const MAX_CACHED_DNS_ANSWERS = 1000;

const postMessage = (message: PacWorkerMessage) => parentPort!.postMessage(message);

// Answers shared by all scripts, oldest first:
const dnsCache = new Map<string, PacDnsAnswer>();

// Set when the current script needs an uncached answer. Only one script runs at a time.
let missingDnsQuery: PacDnsQuery | undefined;

function answerDnsQuery(query: PacDnsQuery): string | null {
    if (missingDnsQuery) return null; // Already stopping

    const key = getDnsQueryKey(query);
    const answer = dnsCache.get(key);
    if (answer && answer.cacheUntil > Date.now()) return answer.address;

    // Stops the script at its next interrupt check. Until then, it sees null:
    missingDnsQuery = query;
    return null;
}

const resolveHostname = (hostname: string) => {
    const lowerHostname = hostname.toLowerCase();
    return isIPv4(hostname) ? hostname
        : lowerHostname === 'localhost' ? '127.0.0.1'
        : answerDnsQuery({ type: 'lookup', hostname: lowerHostname });
};

const quickJsModule = promisify(brotliDecompress)(Buffer.from(QUICKJS_WASM_BROTLI_BASE64, 'base64'))
    .then((wasm) => WebAssembly.compile(wasm));

interface LoadedPac {
    run: (url: string, host: string) => PacWorkerResponse;
    dispose: () => void;
}

async function loadPac(script: string): Promise<LoadedPac> {
    let deadline = 0;
    const vm = await QuickJS.create({
        wasm: await quickJsModule,
        memoryLimit: PAC_MEMORY_LIMIT_BYTES,
        // Without this, deep recursion overflows the host stack and corrupts the VM:
        maxStackSize: PAC_STACK_LIMIT_BYTES,
        // PACs need very little. Everything else (Promise, Proxy, typed arrays, JSON, etc) is
        // just attack surface. EVAL is required to load any script at all.
        intrinsics: Intrinsics.DATE | Intrinsics.REGEXP | Intrinsics.EVAL,
        interruptHandler: () => missingDnsQuery !== undefined || Date.now() > deadline
    });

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
    defineHostFunction('dnsResolve', (hostname) =>
        toHandle(hostname?.isString ? resolveHostname(hostname.toString()) : null)
    );
    defineHostFunction('myIpAddress', () => toHandle(answerDnsQuery({ type: 'local-ip' })));

    let findProxyForUrl: JSValueHandle;
    try {
        deadline = Date.now() + PAC_EXECUTION_TIMEOUT_MS;
        vm.evalCode(PAC_UTILS_SCRIPT, 'pac-utils.js').dispose();
        vm.evalCode(script, 'proxy.pac').dispose();
        findProxyForUrl = vm.global.getProp('FindProxyForURL');
        if (findProxyForUrl.typeof !== 'function') throw new Error('No FindProxyForURL function');
    } catch (e) {
        vm.dispose();
        throw e;
    }

    const run = (url: string, host: string): PacWorkerResponse => {
        const args = [vm.newString(url), vm.newString(host)];
        deadline = Date.now() + PAC_EXECUTION_TIMEOUT_MS;
        try {
            const resultHandle = vm.callFunction(findProxyForUrl, vm.undefined, ...args);
            const result = resultHandle.isString ? resultHandle.toString() : undefined;
            resultHandle.dispose();
            return {
                type: 'result',
                result: result && result.length <= PAC_MAX_RESULT_LENGTH ? result : undefined
            };
        } catch {
            return { type: 'run-failed' };
        } finally {
            args.forEach((arg) => arg.dispose());
            returnedHandles.splice(0).forEach((handle) => handle.dispose());
        }
    };

    return { run, dispose: () => vm.dispose() };
}

// Scripts are shared by every connection using the same PAC file, most recently used last:
const loadedPacs = new Map<string, { script: string, pac: LoadedPac }>();

async function handleRequest(request: PacWorkerRequest): Promise<PacWorkerResponse> {
    const { key, script, url, host, newDnsAnswers } = request;

    for (const [queryKey, answer] of newDnsAnswers) {
        dnsCache.delete(queryKey);
        dnsCache.set(queryKey, answer);
        if (dnsCache.size > MAX_CACHED_DNS_ANSWERS) {
            dnsCache.delete(dnsCache.keys().next().value!);
        }
    }
    missingDnsQuery = undefined;

    const loaded = loadedPacs.get(key);
    loadedPacs.delete(key);
    if (loaded && loaded.script !== script) loaded.pac.dispose();

    let pac: LoadedPac;
    try {
        pac = loaded?.script === script ? loaded.pac : await loadPac(script);
    } catch {
        return { type: 'load-failed' };
    }
    const response = pac.run(url, host);

    // Failures may leave a VM in a bad state, so we only keep VMs that worked. That excludes runs
    // stopped for DNS, which may have stored the wrong (null) answers in their global state.
    if (response.type !== 'result' || missingDnsQuery) {
        pac.dispose();
        return response;
    }

    loadedPacs.set(key, { script, pac });
    if (loadedPacs.size > MAX_LOADED_SCRIPTS) {
        const [oldestKey, oldest] = loadedPacs.entries().next().value!;
        loadedPacs.delete(oldestKey);
        oldest.pac.dispose();
    }
    return response;
}

quickJsModule.then(() => {
    parentPort!.on('message', async (request: PacWorkerRequest) => {
        const response = await handleRequest(request);
        postMessage(missingDnsQuery ? { type: 'dns-needed', query: missingDnsQuery } : response);
    });
    postMessage({ type: 'ready' });
});
