import type * as net from 'net';
import type * as tls from 'tls';
import type { Readable, Writable } from 'stream';

import type { Headers, RawHeaders } from '../../types';
import type { Http2ConnectionProfile } from '../../util/socket-extensions';

export interface UpstreamRequestHead {
    method: string;
    path: string;
    rawHeaders: RawHeaders;
}

/**
 * A request ready to send upstream: every input that affects the connection or the
 * request, with headers already shaped for the route that will carry it.
 */
export interface UpstreamRequestSpec extends UpstreamRequestHead {
    protocol: 'http:' | 'https:';
    /** The address to connect to. The name we expect to find there is the TLS servername. */
    hostname: string;
    port: number;
    family: 4 | 6 | undefined;
    lookup: net.LookupFunction;
    tlsOptions: tls.ConnectionOptions;
    keyLogStream: Writable | undefined;
    /**
     * Whether the request ends with its headers, so no body can follow. HTTP/2 has to say
     * so as the request starts, while HTTP/1 shows it in the headers themselves.
     */
    endStream: boolean;
    /** The order an HTTP/2 client sent its pseudo-headers in, which HTTP/2 upstreams see too. */
    pseudoHeaderOrder: string[];
    /** The client connection's HTTP/2 settings, for HTTP/2 upstream connections to copy, if wanted. */
    http2Profile: Http2ConnectionProfile | undefined;
}

export interface UpstreamRequestHooks {
    /** Before the request is sent this cancels waiting for a connection, afterwards the request itself. */
    signal: AbortSignal;
    onSocket(socket: net.Socket): void;
    onInformational(statusCode: number, rawHeaders: string[]): void;
}

/**
 * One request/response exchange with an upstream server, in the same shape whichever
 * protocol carries it. The request head has already been sent when this is returned.
 */
export interface UpstreamExchange {
    /** The caller writes the request body here, and ends it. */
    requestBody: Writable;
    /** Absent when trailers can't be sent: for HTTP/2, unless the request declared them. */
    addTrailers: ((rawTrailers: RawHeaders) => void) | undefined;
    /** Rejects if the exchange fails before a response head arrives. */
    response: Promise<UpstreamResponse>;
}

export interface UpstreamResponse {
    statusCode: number;
    statusMessage: string | undefined;
    httpVersion: string;
    headers: Headers;
    rawHeaders: string[];
    /** Whether the response is known to have ended with its head, so no body follows. */
    endedWithHead: boolean;
    /**
     * Ends normally, or fails if the exchange fails after the head. It can fail before
     * the response is handled, so check its outcome with stream.finished().
     */
    body: Readable;
    /** Complete once the body has ended. */
    getRawTrailers(): string[];
}
