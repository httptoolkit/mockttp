import { parentPort, workerData } from 'worker_threads';
import { brotliDecompress } from 'zlib';
import { promisify } from 'util';

import { QuickJS, Intrinsics, JSValueHandle } from 'quickjs-wasi';
import QUICKJS_WASM_BROTLI_BASE64 from 'quickjs-wasi/quickjs.wasm';

import { PAC_UTILS_SCRIPT } from './pac-utils';
import {
    PacWorkerRequest,
    PacWorkerMessage,
    PacWorkerResponse,
    STATE_STATUS,
    STATE_VALUE,
    STATUS_WAITING,
    STATUS_RESOLVED,
    intToIpv4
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

const sharedState = new Int32Array(workerData.sharedState as SharedArrayBuffer);
const postMessage = (message: PacWorkerMessage) => parentPort!.postMessage(message);

// Like browsers, lookups block. The main thread does the lookup and writes the result into the
// shared state, while we wait.
function lookupFromMainThread(message: Extract<PacWorkerMessage, { type: 'lookup' | 'local-ip' }>) {
    Atomics.store(sharedState, STATE_STATUS, STATUS_WAITING);
    postMessage(message);
    Atomics.wait(sharedState, STATE_STATUS, STATUS_WAITING);

    return Atomics.load(sharedState, STATE_STATUS) === STATUS_RESOLVED
        ? intToIpv4(Atomics.load(sharedState, STATE_VALUE))
        : null;
}

const quickJsModule = promisify(brotliDecompress)(Buffer.from(QUICKJS_WASM_BROTLI_BASE64, 'base64'))
    .then((wasm) => WebAssembly.compile(wasm));

type LoadedPac = (url: string, host: string) => PacWorkerResponse;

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
        interruptHandler: () => Date.now() > deadline
    });

    const returnedHandles: JSValueHandle[] = [];
    const toHandle = (value: string | null) => {
        if (value === null) return vm.null;
        const handle = vm.newString(value);
        returnedHandles.push(handle);
        return handle;
    };

    // Time spent waiting for lookups is limited by the main thread instead:
    const lookup = (message: Parameters<typeof lookupFromMainThread>[0]) => {
        const start = Date.now();
        try {
            return lookupFromMainThread(message);
        } finally {
            deadline += Date.now() - start;
        }
    };

    const defineHostFunction = (name: string, fn: (...args: JSValueHandle[]) => JSValueHandle) => {
        const handle = vm.newFunction(name, fn);
        vm.global.setProp(name, handle);
        handle.dispose();
    };
    defineHostFunction('dnsResolve', (hostname) => toHandle(hostname?.isString
        ? lookup({ type: 'lookup', hostname: hostname.toString() })
        : null
    ));
    defineHostFunction('myIpAddress', () => toHandle(lookup({ type: 'local-ip' })));

    deadline = Date.now() + PAC_EXECUTION_TIMEOUT_MS;
    vm.evalCode(PAC_UTILS_SCRIPT, 'pac-utils.js').dispose();
    vm.evalCode(script, 'proxy.pac').dispose();
    const findProxyForUrl = vm.global.getProp('FindProxyForURL');
    if (findProxyForUrl.typeof !== 'function') throw new Error('No FindProxyForURL function');

    return (url, host) => {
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
}

// Scripts are shared by every connection using the same PAC file, most recently used last:
const loadedPacs = new Map<string, { script: string, pac: LoadedPac }>();

async function handleRequest({ key, script, url, host }: PacWorkerRequest): Promise<PacWorkerResponse> {
    const loaded = loadedPacs.get(key);
    loadedPacs.delete(key);

    let pac = loaded?.script === script ? loaded.pac : undefined;
    if (!pac) {
        try {
            pac = await loadPac(script);
        } catch {
            return { type: 'load-failed' };
        }
    }

    const response = pac(url, host);

    // Failures may leave a VM in a bad state, so we only keep VMs that worked:
    if (response.type === 'result') {
        loadedPacs.set(key, { script, pac });
        if (loadedPacs.size > MAX_LOADED_SCRIPTS) {
            loadedPacs.delete(loadedPacs.keys().next().value!);
        }
    }

    return response;
}

quickJsModule.then(() => {
    parentPort!.on('message', async (request: PacWorkerRequest) => {
        postMessage(await handleRequest(request));
    });
    postMessage({ type: 'ready' });
});
