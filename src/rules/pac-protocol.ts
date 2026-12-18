// Shared between the main thread (pac-runner) and the PAC worker (pac-worker).

// The worker never waits for DNS. Instead, scripts stop at the first query the worker can't
// answer from its cache, and the worker returns that query. The main thread resolves it, and then
// reruns the script, sending the answer (and any others received since) for the worker to cache.
export type PacDnsQuery =
    | { type: 'lookup', hostname: string } // Lowercase
    | { type: 'local-ip' };

export const getDnsQueryKey = (query: PacDnsQuery) =>
    query.type === 'lookup' ? `lookup:${query.hostname}` : 'local-ip';

export interface PacDnsAnswer {
    address: string | null;
    cacheUntil: number;
}

export interface PacWorkerRequest {
    key: string;
    script: string;
    url: string;
    host: string;
    newDnsAnswers: Map<string, PacDnsAnswer>; // By query key
}

export type PacWorkerResponse =
    | { type: 'load-failed' }
    | { type: 'run-failed' }
    | { type: 'dns-needed', query: PacDnsQuery }
    | { type: 'result', result: string | undefined };

export type PacWorkerMessage =
    | { type: 'ready' }
    | PacWorkerResponse;
