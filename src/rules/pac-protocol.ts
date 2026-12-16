// Shared between the main thread (pac-runner) and the PAC worker (pac-worker).

export interface PacWorkerRequest {
    hash: string;
    script: string;
    url: string;
    host: string;
}

// Messages from the worker. Lookups are requested while the worker blocks, waiting for the
// answer to be written to the shared state buffer.
export type PacWorkerMessage =
    | { type: 'ready' }
    | { type: 'lookup', hostname: string }
    | { type: 'local-ip' }
    | PacWorkerResponse;

export type PacWorkerResponse =
    | { type: 'load-failed' }
    | { type: 'run-failed' }
    | { type: 'result', result: string | undefined };

// Shared state layout: [status, IPv4 address as a 32 bit int]
export const STATE_STATUS = 0;
export const STATE_VALUE = 1;
export const STATE_SIZE = 2;

export const STATUS_WAITING = 0;
export const STATUS_RESOLVED = 1;
export const STATUS_UNRESOLVED = 2;

export const ipv4ToInt = (ip: string) =>
    ip.split('.').reduce((result, octet) => (result << 8) | parseInt(octet, 10), 0);

export const intToIpv4 = (value: number) =>
    [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
