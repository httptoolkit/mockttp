import * as net from 'net';
import * as os from 'os';
import * as dns from 'dns';
import * as dgram from 'dgram';
import { Worker } from 'worker_threads';
import { once } from 'events';

import {
    PacWorkerRequest,
    PacWorkerResponse,
    PacDnsQuery,
    PacDnsAnswer,
    getDnsQueryKey
} from './pac-protocol';

// Scripts normally stop themselves within 200ms to load and 200ms to run. This is the backstop for
// anything QuickJS can't interrupt, at which point we kill the whole worker:
const WORKER_RUN_TIMEOUT_MS = 1000;
const WORKER_STARTUP_TIMEOUT_MS = 10_000;

const FAILED_SCRIPT_RETRY_MS = 10_000;
const MAX_FAILED_SCRIPTS = 1000;
const MAX_PENDING_RUNS = 1000;

// Runs wait for DNS outside the queue, so slow DNS only delays the runs that need it, and by at
// most DNS_QUERY_TIMEOUT_MS per query (shared by all runs waiting for that query).
const DNS_QUERY_TIMEOUT_MS = 500;
const MAX_DNS_QUERIES_PER_RUN = 4;
const MAX_DNS_QUERIES_IN_PROGRESS = 1000;
const DNS_CACHE_MS = 60_000;
const DNS_TIMEOUT_CACHE_MS = 10_000;
const LOCAL_IP_CACHE_MS = 10_000;

export interface PacScript {
    // Identifies the PAC configuration (not the content, which a hostile server could vary):
    key: string;
    script: string;
}

export type PacRunResult = Extract<PacWorkerResponse, { type: 'result' }>;

interface PendingRun {
    pac: PacScript;
    url: string;
    host: string;
    dnsQueryCount: number;
    resolve: (result: PacRunResult) => void;
    reject: (error: Error) => void;
}

// Thrown when a script must be blocked from running again:
class ScriptFailure extends Error {}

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

const queryDns = (query: PacDnsQuery): Promise<string | null> =>
    query.type === 'local-ip'
        ? lookupLocalIpv4()
        : dns.promises.lookup(query.hostname, { family: 4 }).then(({ address }) => address, () => null);

/**
 * Runs PAC scripts one at a time in a single, lazily started worker. If a script blocks the
 * worker or crashes it, we kill & replace the worker, so the only impact on other scripts is a
 * short delay. Scripts that do this then fail immediately for a while, so they can only do so
 * occasionally.
 */
class PacRunner {

    private worker: Promise<Worker> | undefined;
    private failedScripts = new Map<string, number>(); // Key to retry time, oldest first

    private queue: PendingRun[] = [];
    private isProcessing = false;
    private pendingRunCount = 0;

    // Queries in progress, shared by every run that needs them. Their deadline is shared too, so
    // timeouts always come before any late answer, which then replaces them.
    private dnsQueries = new Map<string, { completed: Promise<void>, deadline: number }>();

    // Answers to send to the worker (which caches them) with its next request:
    private newDnsAnswers = new Map<string, PacDnsAnswer>();

    run(pac: PacScript, url: string, host: string): Promise<PacRunResult> {
        if (this.hasFailed(pac.key)) {
            return Promise.reject(new Error('PAC script previously failed'));
        }
        if (this.pendingRunCount >= MAX_PENDING_RUNS) {
            return Promise.reject(new Error('Too many pending PAC script runs'));
        }

        this.pendingRunCount++;
        return new Promise<PacRunResult>((resolve, reject) => {
            this.queue.push({
                pac, url, host,
                dnsQueryCount: 0,
                resolve,
                reject
            });
            this.processQueue();
        }).finally(() => { this.pendingRunCount--; });
    }

    private async processQueue() {
        if (this.isProcessing) return;
        this.isProcessing = true;
        try {
            let run: PendingRun | undefined;
            while ((run = this.queue.shift())) {
                try {
                    const response = await this.execute(run);
                    if (response.type === 'dns-needed') {
                        this.waitForDnsAndRequeue(run, response.query).catch(run.reject);
                    } else {
                        run.resolve(response);
                    }
                } catch (e) {
                    run.reject(e as Error);
                }
            }
        } finally {
            this.isProcessing = false;
        }
    }

    private async waitForDnsAndRequeue(run: PendingRun, query: PacDnsQuery) {
        if (++run.dnsQueryCount > MAX_DNS_QUERIES_PER_RUN) {
            run.reject(new Error('PAC script needed too many DNS lookups'));
            return;
        }

        await this.waitForDnsQuery(query);
        this.queue.push(run);
        this.processQueue();
    }

    private async waitForDnsQuery(query: PacDnsQuery): Promise<void> {
        const key = getDnsQueryKey(query);
        const pending = this.dnsQueries.get(key) ??
            (this.dnsQueries.size < MAX_DNS_QUERIES_IN_PROGRESS ? this.startDnsQuery(query) : undefined);

        let timer: ReturnType<typeof setTimeout> | undefined;
        const answeredInTime = pending && await Promise.race([
            pending.completed.then(() => true),
            new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), Math.max(pending.deadline - Date.now(), 0));
            })
        ]).finally(() => clearTimeout(timer));

        if (!answeredInTime) {
            // Like a failed lookup, which for the local IP means using the interface list:
            const fallback = query.type === 'local-ip' ? getInterfaceIpv4() : null;
            this.addDnsAnswer(key, fallback, DNS_TIMEOUT_CACHE_MS);
        }
    }

    private startDnsQuery(query: PacDnsQuery) {
        const key = getDnsQueryKey(query);
        const cacheMs = query.type === 'local-ip' ? LOCAL_IP_CACHE_MS : DNS_CACHE_MS;
        const pending = {
            completed: queryDns(query).then((address) => {
                this.dnsQueries.delete(key);
                this.addDnsAnswer(key, address, cacheMs);
            }),
            deadline: Date.now() + DNS_QUERY_TIMEOUT_MS
        };
        this.dnsQueries.set(key, pending);
        return pending;
    }

    private addDnsAnswer(key: string, address: string | null, cacheMs: number) {
        this.newDnsAnswers.set(key, { address, cacheUntil: Date.now() + cacheMs });
    }

    private takeNewDnsAnswers() {
        const answers = this.newDnsAnswers;
        this.newDnsAnswers = new Map();
        return answers;
    }

    private async execute(run: PendingRun) {
        const { pac, url, host } = run;
        if (this.hasFailed(pac.key)) throw new Error('PAC script previously failed');

        let response: PacWorkerResponse;
        try {
            response = await this.send({
                key: pac.key,
                script: pac.script,
                url,
                host,
                newDnsAnswers: this.takeNewDnsAnswers()
            });
        } catch (e) {
            if (!(e instanceof ScriptFailure)) throw e;
            this.recordFailedScript(pac.key);
            throw new Error('PAC script execution failed');
        }

        if (response.type === 'load-failed') throw new Error('PAC script could not be loaded');
        if (response.type === 'run-failed') throw new Error('PAC script execution failed');
        return response;
    }

    private hasFailed(key: string) {
        return (this.failedScripts.get(key) ?? 0) > Date.now();
    }

    private recordFailedScript(key: string) {
        this.failedScripts.delete(key);
        this.failedScripts.set(key, Date.now() + FAILED_SCRIPT_RETRY_MS);
        if (this.failedScripts.size > MAX_FAILED_SCRIPTS) {
            this.failedScripts.delete(this.failedScripts.keys().next().value!);
        }
    }

    private getWorker(): Promise<Worker> {
        if (!this.worker) {
            const workerPromise: Promise<Worker> = this.startWorker(() => {
                if (this.worker === workerPromise) this.resetWorker();
            }).catch(() => {
                if (this.worker === workerPromise) this.worker = undefined;
                // This isn't the fault of any one script, so it's not a ScriptFailure
                throw new Error('PAC worker could not be started');
            });
            this.worker = workerPromise;
        }
        return this.worker;
    }

    private async startWorker(onExit: () => void): Promise<Worker> {
        const { PAC_WORKER_SOURCE } = await import('./pac-worker-source');

        const worker = new Worker(PAC_WORKER_SOURCE, {
            eval: true,
            resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 }
        });
        worker.unref(); // Only ref'd while running something

        // Failures while running are handled per-run, but the worker can fail at any time:
        worker.on('error', () => {});
        worker.once('exit', onExit);

        try {
            await once(worker, 'message', { signal: AbortSignal.timeout(WORKER_STARTUP_TIMEOUT_MS) });
        } catch (e) {
            worker.terminate();
            throw e;
        }
        return worker;
    }

    private resetWorker() {
        const worker = this.worker;
        this.worker = undefined;
        worker?.then((worker) => worker.terminate(), () => {});
    }

    private async send(request: PacWorkerRequest): Promise<PacWorkerResponse> {
        const worker = await this.getWorker();

        worker.ref();
        worker.postMessage(request);

        try {
            return await new Promise<PacWorkerResponse>((resolve, reject) => {
                const timer = setTimeout(() => {
                    finish();
                    reject(new ScriptFailure('PAC worker timed out'));
                }, WORKER_RUN_TIMEOUT_MS);

                const onMessage = (response: PacWorkerResponse) => {
                    finish();
                    resolve(response);
                };
                const onFailure = () => {
                    finish();
                    reject(new ScriptFailure('PAC worker failed'));
                };
                const finish = () => {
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
