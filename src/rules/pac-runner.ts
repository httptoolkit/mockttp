import * as path from 'path';
import * as net from 'net';
import * as os from 'os';
import * as dns from 'dns';
import * as dgram from 'dgram';
import { Worker } from 'worker_threads';

import {
    PacWorkerRequest,
    PacWorkerMessage,
    PacWorkerResponse,
    STATE_SIZE,
    STATE_STATUS,
    STATE_VALUE,
    STATUS_RESOLVED,
    STATUS_UNRESOLVED,
    ipv4ToInt
} from './pac-protocol';

// Scripts normally stop themselves within 100ms to load and 100ms to run, plus at most
// DNS_LOOKUP_BUDGET_MS waiting for DNS. This is the backstop for anything QuickJS can't interrupt,
// at which point we kill the whole worker:
const WORKER_RUN_TIMEOUT_MS = 1000;
const DNS_LOOKUP_BUDGET_MS = 500;
const WORKER_STARTUP_TIMEOUT_MS = 10_000;
const DNS_CACHE_MS = 60_000;
const MAX_DNS_CACHE_ENTRIES = 1000;
const LOCAL_IP_CACHE_MS = 10_000;

const FAILED_SCRIPT_RETRY_MS = 10_000;
const MAX_QUEUED_RUNS = 1000;
const MAX_FAILED_SCRIPTS = 1000;

export interface PacScript {
    hash: string;
    script: string;
}

export type PacRunResult = Extract<PacWorkerResponse, { type: 'result' }>;

interface QueuedRun {
    pac: PacScript;
    url: string;
    host: string;
    resolve: (result: PacRunResult) => void;
    reject: (error: Error) => void;
}

interface RunningWorker {
    worker: Worker;
    state: Int32Array;
}

// Thrown when a script must be blocked from running again:
class ScriptFailure extends Error {}

// Caches results briefly, sharing them with concurrent callers. Oldest entries first.
class ExpiringCache<T> {
    private entries = new Map<string, { value: Promise<T>, expires: number }>();

    constructor(
        private readonly ttlMs: number,
        private readonly maxEntries: number
    ) {}

    get(key: string, load: () => Promise<T>): Promise<T> {
        const entry = this.entries.get(key);
        if (entry && entry.expires > Date.now()) return entry.value;

        this.entries.delete(key);
        const value = load();
        this.entries.set(key, { value, expires: Date.now() + this.ttlMs });
        if (this.entries.size > this.maxEntries) {
            this.entries.delete(this.entries.keys().next().value!);
        }
        return value;
    }
}

const dnsCache = new ExpiringCache<string | null>(DNS_CACHE_MS, MAX_DNS_CACHE_ENTRIES);

// Like a failed lookup, lookups after the deadline return null, so slow DNS can't block scripts.
// Slow lookups still complete in the background though, so later runs can use the result.
async function lookupIpv4(hostname: string, deadline: number): Promise<string | null> {
    if (net.isIPv4(hostname)) return hostname;
    if (hostname.toLowerCase() === 'localhost') return '127.0.0.1';

    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;

    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
        dnsCache.get(hostname.toLowerCase(), () =>
            dns.promises.lookup(hostname, { family: 4 }).then(({ address }) => address, () => null)
        ),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), remaining); })
    ]).finally(() => clearTimeout(timer));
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

const localIpCache = new ExpiringCache<string>(LOCAL_IP_CACHE_MS, 1);
const getLocalIpv4 = () => localIpCache.get('', lookupLocalIpv4);

/**
 * Runs PAC scripts one at a time in a single, lazily started worker. If a script blocks the
 * worker or crashes it, we kill & replace the worker, so the only impact on other scripts is a
 * short delay. Scripts that do this then fail immediately for a while, so they can only do so
 * occasionally.
 */
class PacRunner {

    private worker: Promise<RunningWorker> | undefined;
    private failedScripts = new Map<string, number>(); // Hash to retry time, oldest first

    private queue: QueuedRun[] = [];
    private isProcessing = false;

    run(pac: PacScript, url: string, host: string): Promise<PacRunResult> {
        if (this.hasFailed(pac.hash)) {
            return Promise.reject(new Error('PAC script previously failed'));
        }
        if (this.queue.length >= MAX_QUEUED_RUNS) {
            return Promise.reject(new Error('Too many queued PAC script runs'));
        }

        return new Promise((resolve, reject) => {
            this.queue.push({ pac, url, host, resolve, reject });
            this.processQueue();
        });
    }

    private async processQueue() {
        if (this.isProcessing) return;
        this.isProcessing = true;
        try {
            let run: QueuedRun | undefined;
            while ((run = this.queue.shift())) {
                try {
                    run.resolve(await this.execute(run));
                } catch (e) {
                    run.reject(e as Error);
                }
            }
        } finally {
            this.isProcessing = false;
        }
    }

    private async execute({ pac, url, host }: QueuedRun): Promise<PacRunResult> {
        if (this.hasFailed(pac.hash)) throw new Error('PAC script previously failed');

        let response: PacWorkerResponse;
        try {
            response = await this.send({ hash: pac.hash, script: pac.script, url, host });
        } catch (e) {
            if (!(e instanceof ScriptFailure)) throw e;
            this.recordFailedScript(pac.hash);
            throw new Error('PAC script execution failed');
        }

        if (response.type === 'load-failed') throw new Error('PAC script could not be loaded');
        if (response.type === 'run-failed') throw new Error('PAC script execution failed');
        return response;
    }

    private hasFailed(hash: string) {
        return (this.failedScripts.get(hash) ?? 0) > Date.now();
    }

    private recordFailedScript(hash: string) {
        this.failedScripts.delete(hash);
        this.failedScripts.set(hash, Date.now() + FAILED_SCRIPT_RETRY_MS);
        if (this.failedScripts.size > MAX_FAILED_SCRIPTS) {
            this.failedScripts.delete(this.failedScripts.keys().next().value!);
        }
    }

    private getWorker(): Promise<RunningWorker> {
        if (!this.worker) {
            const sharedState = new SharedArrayBuffer(STATE_SIZE * Int32Array.BYTES_PER_ELEMENT);
            const worker = new Worker(path.join(__dirname, 'pac-worker.js'), {
                workerData: { sharedState },
                resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 }
            });
            worker.unref(); // Only ref'd while running something

            const workerPromise = new Promise<RunningWorker>((resolve, reject) => {
                const timer = setTimeout(reject, WORKER_STARTUP_TIMEOUT_MS);
                worker.once('message', () => {
                    clearTimeout(timer);
                    resolve({ worker, state: new Int32Array(sharedState) });
                });
                worker.once('exit', reject);
            }).catch(() => {
                if (this.worker === workerPromise) this.worker = undefined;
                worker.terminate();
                // This isn't the fault of any one script, so it's not a ScriptFailure
                throw new Error('PAC worker could not be started');
            });
            this.worker = workerPromise;

            // Failures while running are handled per-run, but the worker can fail at any time:
            worker.on('error', () => {});
            worker.once('exit', () => {
                if (this.worker === workerPromise) this.resetWorker();
            });
        }
        return this.worker;
    }

    private resetWorker() {
        const worker = this.worker;
        this.worker = undefined;
        worker?.then(({ worker }) => worker.terminate(), () => {});
    }

    private async send(request: PacWorkerRequest): Promise<PacWorkerResponse> {
        const { worker, state } = await this.getWorker();

        worker.ref();
        worker.postMessage(request);
        const dnsDeadline = Date.now() + DNS_LOOKUP_BUDGET_MS;

        try {
            return await new Promise<PacWorkerResponse>((resolve, reject) => {
                let isDone = false;
                const timer = setTimeout(() => {
                    finish();
                    reject(new ScriptFailure('PAC worker timed out'));
                }, WORKER_RUN_TIMEOUT_MS);

                const answerLookup = async (message: Extract<PacWorkerMessage, { type: 'lookup' | 'local-ip' }>) => {
                    const answer = message.type === 'local-ip'
                        ? await getLocalIpv4()
                        : await lookupIpv4(message.hostname, dnsDeadline);
                    if (isDone) return;

                    if (answer === null) {
                        Atomics.store(state, STATE_STATUS, STATUS_UNRESOLVED);
                    } else {
                        Atomics.store(state, STATE_VALUE, ipv4ToInt(answer));
                        Atomics.store(state, STATE_STATUS, STATUS_RESOLVED);
                    }
                    Atomics.notify(state, STATE_STATUS);
                };

                const onMessage = (message: PacWorkerMessage) => {
                    if (message.type === 'lookup' || message.type === 'local-ip') {
                        answerLookup(message);
                    } else if (message.type !== 'ready') {
                        finish();
                        resolve(message);
                    }
                };
                const onFailure = () => {
                    finish();
                    reject(new ScriptFailure('PAC worker failed'));
                };
                const finish = () => {
                    isDone = true;
                    clearTimeout(timer);
                    worker.off('message', onMessage);
                    worker.off('error', onFailure);
                    worker.off('exit', onFailure);
                    worker.unref();
                };

                worker.on('message', onMessage);
                worker.on('error', onFailure);
                worker.on('exit', onFailure);
            });
        } catch (e) {
            this.resetWorker();
            throw e;
        }
    }
}

let runner: PacRunner | undefined;

export function runPacScript(pac: PacScript, url: string, host: string): Promise<PacRunResult> {
    runner ??= new PacRunner();
    return runner.run(pac, url, host);
}
