import { Buffer } from 'buffer';
import * as stream from 'stream';
import * as net from 'net';
import { TLSSocket } from 'tls';
import * as querystring from 'querystring';
import * as http from 'http';
import * as http2 from 'http2';

import _ from 'lodash';
import * as multipart from 'parse-multipart-data';
import type { SUPPORTED_ENCODING } from 'http-encoding';
import { MaybePromise } from '@httptoolkit/util';

const now = () => performance.now();

import {
    Headers,
    OngoingRequest,
    CompletedRequest,
    OngoingResponse,
    CompletedResponse,
    OngoingBody,
    CompletedBody,
    TimingEvents,
    InitiatedRequest,
    RawHeaders,
    Destination,
    InitiatedResponse,
    RawTrailers
} from "../types";

import { makePropertyWritable } from './util';
import { Mutable } from './type-utils';
import {
    splitBuffer,
    asBuffer,
    decodeUtf8
} from './buffer-utils';
import { StreamCapture } from './stream-capture';
import {
    flattenPairedRawHeaders,
    getHeaderValue,
    objectHeadersToFlat,
    objectHeadersToRaw,
    pairFlatRawHeaders,
    rawHeadersToObject,
    dropH2ForbiddenHeaders
} from './header-utils';
import { isIP } from './ip-utils';
import {
    buildAbsoluteUrl,
    getDestination,
    getEffectivePort,
    getHostFromAbsoluteUrl,
    getPathFromAbsoluteUrl,
    isAbsoluteUrl,
    formatHostAndPort,
    normalizeHost,
    parseRequestUrl
} from './url';
import {
    LastHopEncrypted,
    LastTunnelAddress,
    SocketMetadata,
    SocketTimingInfo,
    TlsMetadata
} from './socket-extensions';
import {
    getSocketMetadataFromProxyAuth,
    getSocketMetadataTags
} from './socket-metadata';

/**
 * Write a response's head. As in HTTP/1, an HTTP/2 head is sent with the first write or the
 * end (unless flushHeaders() is called first), so a response with no body is sent as a single
 * HEADERS frame with END_STREAM. Node sends HTTP/2 heads immediately by default, but gRPC
 * needs this for responses with no messages, and it's the only way to mirror such responses.
 */
export const writeHead = (
    response: http.ServerResponse | http2.Http2ServerResponse,
    status: number,
    statusMessage?: string | undefined,
    headers?: Headers | RawHeaders | undefined
) => {
    if (isHttp2(response)) {
        // HTTP/2 uses setHeader directly, as H2 writeHead is always flushed
        // We transparently drop forbidden headers here, since these can be added by rules aiming
        // to support both H1 & H2:
        const h2Headers = rawHeadersToObject(dropH2ForbiddenHeaders(
            Array.isArray(headers) ? headers : objectHeadersToRaw(headers ?? {})
        ));

        response.statusCode = status;
        for (const [name, value] of Object.entries(h2Headers)) {
            if (value !== undefined) response.setHeader(name, value);
        }
        return; // HTTP/2 has no status messages
    }

    const flatHeaders: http.OutgoingHttpHeaders | string[] =
        headers === undefined
            ? {}
        : !Array.isArray(headers)
            ? objectHeadersToFlat(headers)
        // RawHeaders for H1, must be flattened:
            : flattenPairedRawHeaders(headers);

    // We aim to always pass flat headers to writeHead instead of calling setHeader because
    // in most cases it's more flexible about supporting raw data, e.g. multiple headers with
    // different casing can't be represented with setHeader at all (the latter overwrites).

    if (statusMessage === undefined) {
        response.writeHead(status, flatHeaders);
    } else {
        response.writeHead(status, statusMessage, flatHeaders);
    }
};

/**
 * End a response whose head was written by writeHead. Ending with the head (over HTTP/2, a
 * HEADERS frame with END_STREAM) is a framing choice, separate from whether the body is empty:
 * an empty body that the sender framed as a body keeps its DATA frame, and any trailers.
 */
export const endResponse = (
    response: OngoingResponse,
    body: string | Uint8Array | undefined,
    options: { endsWithHead: boolean }
) => {
    if (options.endsWithHead) {
        response.end();
        return;
    }

    // HTTP/2 sends a head with END_STREAM if end() sends it with nothing written, dropping any
    // trailers, so it must be sent first:
    if (isHttp2(response)) response.flushHeaders();
    response.end(body ?? '');
};

export function isHttp2(
    message: | http.IncomingMessage
             | http.ServerResponse
             | http2.Http2ServerRequest
             | http2.Http2ServerResponse
             | OngoingRequest
             | OngoingResponse
): message is http2.Http2ServerRequest | http2.Http2ServerResponse {
    return ('httpVersion' in message && !!message.httpVersion?.startsWith('2')) || // H2 request
        ('stream' in message && 'createPushResponse' in message); // H2 response
}

/**
 * The HTTP/2 error code that really closed a stream: from a reset of the stream itself, or
 * from a GOAWAY (which arrives as a session error). When a connection is lost any other way
 * Node closes each stream with a code of its own that was never sent, which we ignore.
 */
export function getHttp2CloseCode(
    stream: http2.Http2Stream,
    session: http2.Http2Session | undefined, // Streams drop this once closed, so it's passed separately
    error?: { code?: string }
): number | undefined {
    const isConnectionLost = !session || session.destroyed || session.socket?.destroyed;
    return (!isConnectionLost || error?.code === 'ERR_HTTP2_SESSION_ERROR')
        ? stream.rstCode
        : undefined;
}

export async function encodeBodyBuffer(buffer: Uint8Array, headers: Headers | RawHeaders) {
    const contentEncoding = getHeaderValue(headers, 'content-encoding');

    // We skip encodeBuffer entirely if possible - this isn't strictly necessary, but it's useful
    // so you can drop the http-encoding package in bundling downstream without issue in cases
    // where you don't actually use any encodings.
    if (!contentEncoding) return buffer;

    return await (await import('http-encoding')).encodeBuffer(
        buffer,
        contentEncoding as SUPPORTED_ENCODING,
        { level: 1 }
    );
}

export async function decodeBodyBuffer(buffer: Buffer, headers: Headers) {
    const contentEncoding = headers['content-encoding'];

    // We skip decodeBuffer entirely if possible - this isn't strictly necessary, but it's useful
    // so you can drop the http-encoding package in bundling downstream without issue in cases
    // where you don't actually use any encodings.
    if (!contentEncoding || contentEncoding === 'identity') return buffer;

    return await (await import('http-encoding')).decodeBuffer(
        buffer,
        contentEncoding as SUPPORTED_ENCODING
    )
}

// Parse an in-progress request or response stream.
const parseBodyStream = (
    bodyStream: stream.Readable,
    maxSize: number,
    getHeaders: () => Headers
): OngoingBody => {
    const capture = new StreamCapture(bodyStream, maxSize);

    let body = {
        startCapture: () => capture.keepContent(),
        asStream: () => capture.takeStream(),
        observe: () => capture.observeStream(),
        dump: () => capture.dump(),
        asBuffer: () => capture.readContent(),
        waitForEnd: () => capture.waitForEnd(),
        isTruncated: () => capture.isTruncated,
        async asDecodedBuffer() {
            const buffer = await body.asBuffer();
            return decodeBodyBuffer(buffer, getHeaders());
        },
        asText(encoding: BufferEncoding = 'utf8') {
            return body.asDecodedBuffer().then((b) => b.toString(encoding));
        },
        asJson() {
            return body.asText().then((t) => JSON.parse(t));
        },
        asFormData() {
            return body.asText().then((t) => querystring.parse(t));
        },
    };

    return body;
}

async function runAsyncOrUndefined<R>(func: () => Promise<R>): Promise<R | undefined> {
    try {
        return await func();
    } catch {
        return undefined;
    }
}

const waitForBody = async (body: OngoingBody, headers: Headers): Promise<CompletedBody> => {
    const bufferBody = await body.asBuffer();
    return buildBodyReader(bufferBody, headers);
};

export const isMockttpBody = (body: any): body is CompletedBody => {
    return body.hasOwnProperty('getDecodedBuffer');
}

type BodyDecoder = (buffer: Buffer, headers: Headers) => MaybePromise<Buffer>;

export function extractMultipartBoundary(contentType: string): string | undefined {
    const match = contentType.match(/;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i);
    return match?.[1] ?? match?.[2];
}

export const buildBodyReader = (
    body: Buffer,
    headers: Headers,
    bufferDecoder: BodyDecoder = decodeBodyBuffer
): CompletedBody => {
    const completedBody = {
        buffer: body,

        async getDecodedBuffer() {
            return runAsyncOrUndefined(async () =>
                asBuffer(
                    await bufferDecoder(this.buffer, headers)
                )
            );
        },
        async getText() {
            return runAsyncOrUndefined(async () => {
                const decoded = await this.getDecodedBuffer();
                return decoded && decodeUtf8(decoded);
            });
        },
        async getJson<R>() {
            return runAsyncOrUndefined(async () =>
                JSON.parse((await completedBody.getText())!) as R
            )
        },
        async getUrlEncodedFormData() {
            return runAsyncOrUndefined(async () => {
                const contentType = headers["content-type"];
                if (contentType?.includes("multipart/form-data")) return; // Actively ignore multipart data - won't work as expected

                const text = await completedBody.getText();
                return text ? querystring.parse(text) : undefined;
            });
        },
        async getMultipartFormData() {
            return runAsyncOrUndefined(async () => {
                const contentType = headers["content-type"];
                if (!contentType?.includes("multipart/form-data")) return;

                const boundary = extractMultipartBoundary(contentType);

                // https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Type#boundary
                // `boundary` is required for multipart entities.
                if (!boundary) return;

                const decoded = await this.getDecodedBuffer();
                if (!decoded) return;

                return multipart.parse(decoded, boundary);
            });
        },
        async getFormData(): Promise<querystring.ParsedUrlQuery | undefined> {
            return runAsyncOrUndefined(async () => {
                // Return multi-part data if present, or fallback to default URL-encoded
                // parsing for all other cases. Data is returned in the same format regardless.
                const multiPartBody = await completedBody.getMultipartFormData();
                if (multiPartBody) {
                    const formData: querystring.ParsedUrlQuery = {};

                    multiPartBody.forEach((part) => {
                        const name = part.name;
                        if (name === undefined) {
                            // https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Disposition#as_a_header_for_a_multipart_body,
                            // The header must include `name` property to identify the field name.
                            // So we ignore parts without a name, treating it as invalid multipart form data.
                        } else {
                            // We do not use `filename` or `type` here, because return value of `getFormData` must be string or string array.

                            const prevValue = formData[name];
                            if (prevValue === undefined) {
                                formData[name] = part.data.toString();
                            } else if (Array.isArray(prevValue)) {
                                prevValue.push(part.data.toString());
                            } else {
                                formData[name] = [prevValue, part.data.toString()];
                            }
                        }
                    });

                    return formData;
                } else {
                    return completedBody.getUrlEncodedFormData();
                }
            });
        }
    };

    return completedBody;
};

export const parseRequestBody = (
    req: http.IncomingMessage | http2.Http2ServerRequest,
    options: { maxSize: number }
) => {
    let transformedRequest = req as unknown as OngoingRequest;
    transformedRequest.body = parseBodyStream(req, options.maxSize, () => req.headers);
    return transformedRequest;
};

export type ExtendedRawRequest = (http.IncomingMessage | http2.Http2ServerRequest) & {
    protocol?: string;
    body?: OngoingBody;
    path?: string;
    destination?: Destination;
    [SocketMetadata]?: SocketMetadata;
};

/**
 * For both normal requests & websockets, we do some standard preprocessing to ensure we have the absolute
 * URL destination in place, and timing, tags & id metadata all ready for an OngoingRequest.
 */
export function preprocessRequest(req: ExtendedRawRequest, options: {
    type: 'request' | 'websocket',
    serverPort: number,
    maxBodySize: number,
    onBodyData?: (id: string, timestamp: number, content: Uint8Array, isEnded: boolean) => void
}): OngoingRequest | null {
    parseRequestBody(req, { maxSize: options.maxBodySize });

    let rawHeaders = pairFlatRawHeaders(req.rawHeaders);
    let socketMetadata: SocketMetadata | undefined = req.socket[SocketMetadata];

    // Make req.url always absolute, if it isn't already, using the host header.
    // It might not be if this is a direct request, or if it's being transparently proxied.
    if (!isAbsoluteUrl(req.url!)) {
        req.protocol = getHeaderValue(rawHeaders, ':scheme') ||
            (req.socket[LastHopEncrypted] ? 'https' : 'http');
        const path = req.url!;
        if (!path.startsWith('/')) {
            // Anything else could extend or replace the host when combined into a URL
            throw new Error(`Invalid request path: ${path}`);
        }
        req.path = path;

        const tunnelDestination = req.socket[LastTunnelAddress]
            ? getDestination(req.protocol, req.socket[LastTunnelAddress])
            : undefined;

        const isTunnelToIp = !!tunnelDestination && isIP(tunnelDestination.hostname);

        const urlDestination = getDestination(req.protocol,
            (!isTunnelToIp
            ? (
                req.socket[LastTunnelAddress] ?? // Tunnel domain name is preferred if available
                getHeaderValue(rawHeaders, ':authority') ??
                getHeaderValue(rawHeaders, 'host') ??
                req.socket[TlsMetadata]?.sniHostname
            )
            : (
                getHeaderValue(rawHeaders, ':authority') ??
                getHeaderValue(rawHeaders, 'host') ??
                req.socket[TlsMetadata]?.sniHostname ??
                req.socket[LastTunnelAddress] // We use the IP iff we have no hostname available at all
            ))
            ?? `localhost:${options.serverPort}` // If you specify literally nothing, it's a direct request
        );

        // Actual destination always follows the tunnel - even if it's an IP
        req.destination = tunnelDestination
            ?? urlDestination;

        // URL port should always match the real port - even if (e.g) the Host header is lying.
        urlDestination.port = req.destination.port;

        const urlHost = normalizeHost(
            req.protocol,
            formatHostAndPort(urlDestination.hostname, urlDestination.port)
        );

        let effectiveUrl: string;
        try {
            effectiveUrl = buildAbsoluteUrl(req.protocol, urlHost, path);
        } catch (e: any) {
            req.url = `${req.protocol}://${urlHost}${path}`;
            throw e;
        }

        if (!tunnelDestination) {
            // With no tunnel, the destination comes from the URL as parsed, so we always
            // connect to the same host that rules see, however odd the Host header was.
            const { hostname, port } = parseRequestUrl(effectiveUrl);
            req.destination = {
                hostname,
                port: getEffectivePort({ protocol: req.protocol, port })
            };
        }

        if (!getHeaderValue(rawHeaders, ':path')) {
            (req as Mutable<ExtendedRawRequest>).url = effectiveUrl;
        } else {
            // Node's HTTP/2 compat logic maps .url to headers[':path']. We want them to
            // diverge: .url should always be absolute, while :path may stay relative,
            // so we override the built-in getter & setter:
            Object.defineProperty(req, 'url', {
                value: effectiveUrl
            });
        }
    } else {
        // We have an absolute request. This is effectively a combined tunnel + end-server request,
        // so we need to handle both of those, and hide the proxy-specific bits from later logic.
        const parsedUrl = new URL(req.url!);
        req.protocol = parsedUrl.protocol.slice(0, -1);
        req.destination = getDestination( // We ignore LastTunnelAddress - this *is* a tunnel
            req.protocol,
            parsedUrl.port ? parsedUrl.host : parsedUrl.hostname
        );

        const urlParts = parseRequestUrl(req.url!);
        if (urlParts.hostname !== req.destination.hostname) {
            throw new Error(`Ambiguous request URL: ${req.url}`);
        }
        req.path = urlParts.path;

        const proxyAuthHeader = getHeaderValue(rawHeaders, 'proxy-authorization');
        if (proxyAuthHeader) {
            // Use this metadata for this request, but _only_ this request - it's not relevant
            // to other requests on the same socket so we don't add it to req.socket.
            socketMetadata = getSocketMetadataFromProxyAuth(req.socket, proxyAuthHeader);
        }

        rawHeaders = rawHeaders.filter(([key]) => {
            const lcKey = key.toLowerCase();
            return lcKey !== 'proxy-connection' &&
                lcKey !== 'proxy-authorization';
        })
    }

    if (options.type === 'websocket') {
        req.protocol = req.protocol === 'https'
            ? 'wss'
            : 'ws';

        // Transform the protocol in req.url too:
        Object.defineProperty(req, 'url', {
            value: req.url!.replace(/^http/, 'ws')
        });
    }

    const id = crypto.randomUUID();

    const tags: string[] = getSocketMetadataTags(socketMetadata);

    const timingEvents: TimingEvents = {
        startTime: Date.now(),
        startTimestamp: now()
    };

    // Set/update the last request time on the socket
    let socketTimingInfo = req.socket[SocketTimingInfo];
    if (socketTimingInfo) {
        socketTimingInfo.lastRequestTimestamp = timingEvents.startTimestamp;
    }

    req.on('end', () => {
        timingEvents.bodyReceivedTimestamp ||= now();
    });

    const headers = rawHeadersToObject(rawHeaders);

    // Not writable for HTTP/2:
    makePropertyWritable(req, 'headers');
    makePropertyWritable(req, 'rawHeaders');

    // HTTP/1 requests have their trailers set here as they complete. HTTP/2 requests expose
    // theirs via an inherited getter instead, which this property would otherwise hide:
    const getInheritedRawTrailers = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(req), 'rawTrailers')?.get;
    let rawTrailers: RawTrailers | undefined;
    Object.defineProperty(req, 'rawTrailers', {
        get: () => {
            if (rawTrailers) return rawTrailers;
            const inheritedRawTrailers: unknown = getInheritedRawTrailers?.call(req);
            return Array.isArray(inheritedRawTrailers) && inheritedRawTrailers.length
                ? pairFlatRawHeaders(inheritedRawTrailers)
                : undefined;
        },
        set: (flatRawTrailers) => {
            rawTrailers = flatRawTrailers
                ? pairFlatRawHeaders(flatRawTrailers)
                : undefined;
        }
    });

    const ongoingReq = Object.assign(req, {
        id,
        headers,
        rawHeaders,
        rawTrailers, // Just makes the type happy - really managed by property above
        remoteIpAddress: req.socket.remoteAddress,
        remotePort: req.socket.remotePort,
        timingEvents,
        tags
    }) as OngoingRequest;

    if (options.onBodyData) {
        emitBodyDataEvents(ongoingReq, ongoingReq.body!.observe(), options.onBodyData);
    }

    return ongoingReq;
}

/**
 * Build an initiated request: the external representation of a request
 * that's just started.
 */
export function buildInitiatedRequest(request: OngoingRequest): InitiatedRequest {
    return {
        id: request.id,
        matchedRuleId: request.matchedRuleId,
        protocol: request.protocol,
        httpVersion: request.httpVersion,
        method: request.method,
        url: request.url!,
        path: request.path!,
        remoteIpAddress: request.remoteIpAddress,
        remotePort: request.remotePort,
        destination: request.destination,
        headers: request.headers,
        rawHeaders: request.rawHeaders,
        tags: request.tags,
        timingEvents: request.timingEvents
    };
}

/**
 * Build a completed request: the external representation of a request
 * that's been completely received (but not necessarily replied to).
 */
export async function waitForCompletedRequest(request: OngoingRequest): Promise<CompletedRequest> {
    const body = await waitForBody(request.body, request.headers);
    const requestData = buildInitiatedRequest(request);
    return {
        ...requestData,
        body,
        rawTrailers: request.rawTrailers ?? [],
        trailers: rawHeadersToObject(request.rawTrailers ?? [])
    };
}

/**
 * Parse the accepted format of the headers argument for writeHead and addTrailers
 * into a single consistent paired-tuple format.
 */
const getHeaderPairsFromArgument = (headersArg: any) => {
    // Two legal formats of header args (flat & object), one unofficial (tuple array)
    if (Array.isArray(headersArg)) {
        if (!Array.isArray(headersArg[0])) {
            // Flat -> Raw tuples
            return pairFlatRawHeaders(headersArg);
        } else {
            // Already raw tuples, cheeky
            return headersArg;
        }
    } else {
        // Headers object -> raw tuples
        return objectHeadersToRaw(headersArg ?? {});
    }
};

export function trackResponse(
    response: http.ServerResponse,
    timingEvents: TimingEvents,
    tags: string[],
    options: {
        maxSize: number,
        keepBody: boolean,
        onWriteHead: () => void,
        onBodyData?: (id: string, timestamp: number, content: Uint8Array, isEnded: boolean) => void,
        onInformationalResponse: (status: number, flatHeaders: string[]) => void
    }
): OngoingResponse {
    let trackedResponse = <OngoingResponse> response;

    trackedResponse.timingEvents = timingEvents;
    trackedResponse.tags = tags;

    trackedResponse.sendInformationalResponse = (status, flatHeaders) => {
        options.onInformationalResponse(status, flatHeaders);

        if (isHttp2(trackedResponse)) {
            const h2Headers: { [k: string]: string } = { ':status': String(status) };
            for (let i = 0; i < flatHeaders.length; i += 2) {
                // H2 header names must be lowercase per RFC 7540.
                const name = flatHeaders[i].toLowerCase();
                if (name.startsWith(':')) continue; // Skip pseudo-headers from upstream
                const value = flatHeaders[i + 1];
                const existing = h2Headers[name];
                if (existing === undefined) {
                    h2Headers[name] = value;
                } else {
                    h2Headers[name] = (Array.isArray(existing) ? [...existing, value] : [existing, value]) as any;
                }
            }
            (trackedResponse as unknown as http2.Http2ServerResponse).stream.additionalHeaders(h2Headers);
        } else {
            // HTTP/1.1: build the raw status-line + headers and use _writeRaw, the same
            // primitive Node's own writeContinue/writeProcessing/writeEarlyHints use.
            const reason = http.STATUS_CODES[status] ?? 'Information';
            let raw = `HTTP/1.1 ${status} ${reason}\r\n`;
            for (let i = 0; i < flatHeaders.length; i += 2) {
                raw += `${flatHeaders[i]}: ${flatHeaders[i + 1]}\r\n`;
            }
            raw += '\r\n';
            (trackedResponse as unknown as {
                _writeRaw: (data: string, encoding: BufferEncoding) => void
            })._writeRaw(raw, 'ascii');
        }
    };

    const trackingStream = new stream.PassThrough();

    const originalWriteHeader = trackedResponse.writeHead;
    const originalWrite = trackedResponse.write;
    const originalEnd = trackedResponse.end;
    const originalAddTrailers = trackedResponse.addTrailers;
    const originalGetHeaders = trackedResponse.getHeaders;

    let writtenHeaders: RawHeaders | undefined;
    trackedResponse.getRawHeaders = () => writtenHeaders ?? [];
    trackedResponse.getHeaders = () => rawHeadersToObject(trackedResponse.getRawHeaders());

    trackedResponse.writeHead = function (this: typeof trackedResponse, ...args: any) {
        if (!timingEvents.headersSentTimestamp) {
            timingEvents.headersSentTimestamp = now();
            // Notify listeners that the head is being written:
            options.onWriteHead();
        }

        // HTTP/2 responses shouldn't have a status message:
        if (isHttp2(trackedResponse) && typeof args[1] === 'string') {
            args[1] = undefined;
        }

        let headersArg: any;
        if (args[2]) {
            headersArg = args[2];
        } else if (typeof args[1] !== 'string') {
            headersArg = args[1];
        }

        writtenHeaders = getHeaderPairsFromArgument(headersArg);

        // Headers might also have been set with setHeader before. They'll be combined, with headers
        // here taking precendence. We simulate this by pulling in all values from getHeaders() and
        // remembering any of those that we're not about to override.
        const storedHeaders = originalGetHeaders.apply(this);
        const writtenHeaderKeys = writtenHeaders.map(([key]) => key.toLowerCase());
        const storedHeaderKeys = Object.keys(storedHeaders);
        if (storedHeaderKeys.length) {
            storedHeaderKeys
                .filter((key) => !writtenHeaderKeys.includes(key))
                .reverse() // We're unshifting (these were set first) so we have to reverse to keep order.
                .forEach((key) => {
                    const value = storedHeaders[key];
                    if (Array.isArray(value)) {
                        // Copied, since reversing in place would change the headers sent:
                        [...value].reverse().forEach(v => writtenHeaders?.unshift([key, v]));
                    } else if (value !== undefined) {
                        writtenHeaders?.unshift([key, value]);
                    }
                });
        }

        if (isHttp2(trackedResponse)) {
            // HTTP/2 always sends header names lowercased:
            writtenHeaders = [
                [':status', args[0].toString()],
                ...writtenHeaders.map(([name, value]): [string, string] => [name.toLowerCase(), value])
            ];
        }

        return originalWriteHeader.apply(this, args);
    };

    let writtenTrailers: RawHeaders | undefined;
    trackedResponse.getRawTrailers = () => writtenTrailers ?? [];

    trackedResponse.addTrailers = function (this: typeof trackedResponse, ...args: any) {
        const trailersArg = args[0];
        writtenTrailers = getHeaderPairsFromArgument(trailersArg);

        if (isHttp2(trackedResponse)) {
            // Transparently drop H2 forbidden headers, which could come from rules aiming to
            // handle H1 & H2 with a single configuration. Without this, Node throws.
            writtenTrailers = dropH2ForbiddenHeaders(writtenTrailers);
            return originalAddTrailers.call(this, rawHeadersToObject(writtenTrailers));
        }

        return originalAddTrailers.apply(this, args);
    };

    // The response body is sent to the client directly, so nothing ever consumes the tracked copy.
    // We settle it once writing starts, so it must be observed or captured before then.
    const trackingWrite = function (this: typeof trackedResponse, ...args: any) {
        trackedResponse.body.dump();
        trackingStream.write.apply(trackingStream, args);
        return originalWrite.apply(this, args);
    };

    trackedResponse.write = trackingWrite;

    trackedResponse.end = function (...args: any) {
        // We temporarily disable write tracking here, as .end
        // can call this.write, but that write should not be
        // tracked, or we'll get duplicate writes when trackingStream
        // calls it on itself too.

        trackedResponse.write = originalWrite;

        trackedResponse.body.dump();
        trackingStream.end.apply(trackingStream, args);
        let result = originalEnd.apply(this, args);

        trackedResponse.write = trackingWrite;
        return result;
    };

    trackedResponse.body = parseBodyStream(
        trackingStream,
        options.maxSize,
        () => trackedResponse.getHeaders()
    );

    if (options.onBodyData) {
        emitBodyDataEvents(trackedResponse, trackedResponse.body.observe(), options.onBodyData);
    }
    if (options.keepBody) trackedResponse.body.startCapture();

    // Proxy errors (e.g. write-after-end) to the response, so they can be
    // handled elsewhere, rather than killing the process outright.
    trackingStream.on('error', (e) => trackedResponse.emit('error', e));

    return trackedResponse;
}

// We emit a body data events at most this often, to try to more efficiently
// batch up chunks while keeping things nice & responsive.
const CHUNK_BUFFER_INTERVAL_MS = 20;

function emitBodyDataEvents(
    message: OngoingRequest | OngoingResponse,
    bodyStream: stream.Readable,
    callback: (id: string, timestamp: number, content: Uint8Array, isEnded: boolean) => void
) {
    let timestamp: number | undefined = undefined;
    // Chunks received since the last flush. Collected in a list and concatenated once
    // per flush, since concatenating on every chunk copies the whole batch each time.
    let pendingChunks: Uint8Array[] = [];
    let pendingContentTimer: NodeJS.Timeout | undefined = undefined;
    let finished = false;

    function flushPendingContent(isFinal: boolean) {
        if (finished) return;

        const hasEnded = 'writableEnded' in message
            ? message.writableEnded
            : message.readableEnded;

        finished = hasEnded || isFinal;

        callback(
            message.id,
            // We use the exact final timestamp where possible, but the first 'data'
            // event timestamp for every preceeding chunk.
            finished
                ? now()
                : (timestamp || now()),
            pendingChunks.length === 0
                ? Buffer.alloc(0)
                : pendingChunks.length === 1
                    ? pendingChunks[0]
                    : Buffer.concat(pendingChunks),
            hasEnded
        );

        timestamp = undefined;
        pendingChunks = [];

        if (pendingContentTimer) {
            clearTimeout(pendingContentTimer);
            pendingContentTimer = undefined;
        }
    }

    bodyStream.on('data', (d) => {
        pendingChunks.push(d);

        // Don't emit immediately - queue up a flush, to batch & emit at intervals:
        if (!pendingContentTimer) {
            // We use the timing of the first chunk in the batch as the timestamp
            // (or the exact time of the last flush, for the final part).
            timestamp = now();
            pendingContentTimer = setTimeout(
                () => flushPendingContent(false),
                CHUNK_BUFFER_INTERVAL_MS
            );
        }
    });

    // 'end' fires for a fully read stream, 'error' for an errored one, and
    // 'close' covers writable cases - both completed & cleanly aborted.
    bodyStream.on('error', () => flushPendingContent(true));
    bodyStream.on('end', () => flushPendingContent(true));
    bodyStream.on('close', () => flushPendingContent(true));
}

/**
 * Build an initiated response: the external representation of a response
 * that's just started.
 */
export function buildInitiatedResponse(response: OngoingResponse): InitiatedResponse {
    return {
        id: response.id,
        statusCode: response.statusCode,
        statusMessage: (response instanceof http2.Http2ServerResponse)
            ? '' // H2 has no status messages, and generates a warning if you look for one
            : response.statusMessage,
        headers: response.getHeaders(),
        rawHeaders: response.getRawHeaders(),
        timingEvents: response.timingEvents,
        tags: response.tags
    };
}

/**
 * Build a completed response: the external representation of a response
 * that's been completely written out and sent back to the client.
 */
export async function waitForCompletedResponse(
    response: OngoingResponse | CompletedResponse
): Promise<CompletedResponse> {
    // Ongoing response has 'getHeaders' - completed has 'headers'.
    if ('headers' in response) return response;

    const body = await waitForBody(response.body, response.getHeaders());
    response.timingEvents.responseSentTimestamp = response.timingEvents.responseSentTimestamp || now();

    return Object.assign(buildInitiatedResponse(response), {
        body: body,
        rawTrailers: response.getRawTrailers(),
        trailers: rawHeadersToObject(response.getRawTrailers())
    });
}

// Take raw HTTP request bytes received, have a go at parsing something useful out of them.
// Very lax - this is a method to use when normal parsing has failed, not as standard
export function tryToParseHttpRequest(input: Buffer, socket: net.Socket): PartiallyParsedHttpRequest {
    const req: PartiallyParsedHttpRequest = {};
    try {
        req.protocol = socket[LastHopEncrypted] ? "https" : "http"; // Wild guess really

        const targetHost = socket[LastTunnelAddress] ?? (socket as TLSSocket).servername;
        req.destination = targetHost
            ? getDestination(req.protocol, targetHost)
            : undefined;

        const lines = splitBuffer(input, '\r\n');
        const requestLine = lines[0].subarray(0, lines[0].length).toString('ascii');
        const [method, rawUri, httpProtocol] = requestLine.split(" ");

        if (method) req.method = method.slice(0, 15); // With overflows this could be *anything*. Limit it slightly.

        // An empty line delineates the headers from the body
        const emptyLineIndex = _.findIndex(lines, (line) => line.length === 0);

        try {
            const headerLines = lines.slice(1, emptyLineIndex === -1 ? undefined : emptyLineIndex);
            const rawHeaders = headerLines
                .map((line) => splitBuffer(line, ':', 2))
                .filter((line) => line.length > 1)
                .map((headerParts) =>
                    headerParts.map(p => p.toString('utf8').trim()) as [string, string]
                );

            req.rawHeaders = rawHeaders;
            req.headers = rawHeadersToObject(rawHeaders);
        } catch (e) {}

        try {
            const isAbsolute = isAbsoluteUrl(rawUri);
            req.path = (isAbsolute
                ? getPathFromAbsoluteUrl(rawUri)
                : rawUri
            ) || undefined;

            const hostHeader = _.find(req.headers, (_value, key) =>
                key.toLowerCase() === 'host'
            ) as string | undefined;

            if (!req.destination) {
                if (hostHeader) {
                    req.destination = getDestination(req.protocol, hostHeader);
                } else if (isAbsolute) {
                    try {
                        req.destination = getDestination(req.protocol, getHostFromAbsoluteUrl(rawUri));
                    } catch (e) {}
                }
            }

            if (rawUri.includes('://') || !req.destination) {
                // URI is absolute, or we have no way to guess the host at all
                req.url = rawUri;
            } else {
                const host = normalizeHost(
                    req.protocol,
                    formatHostAndPort(req.destination.hostname, req.destination.port)
                );

                // URI is relative (or invalid) and we have a host: use it
                req.url = `${req.protocol}://${host}${
                    rawUri.startsWith('/') ? '' : '/' // Add a slash if the URI is garbage
                }${rawUri}`;
            }
        } catch (e) {}

        try {
            const httpVersion = httpProtocol.split('/')[1];
            req.httpVersion = httpVersion;
        } catch (e) {}
    } catch (e) {}

    return req;
}

type PartiallyParsedHttpRequest = {
    protocol?: string;
    httpVersion?: string;
    method?: string;
    url?: string;
    headers?: Headers;
    rawHeaders?: RawHeaders;
    destination?: Destination;
    path?: string;
}

// Take raw HTTP response bytes received, parse something useful out of them. This is *not*
// very lax, and will throw errors due to unexpected response data, but it's used when we
// ourselves generate the data (for websocket responses that 'ws' writes directly to the
// socket invisibly). Fortunately all responses are very simple:
export function parseRawHttpResponse(input: Buffer, request: OngoingRequest): CompletedResponse {
    const { id, tags, timingEvents} = request;

    const lines = splitBuffer(input, '\r\n');
    const responseLine = lines[0].subarray(0, lines[0].length).toString('ascii');
    const [_httpVersion, rawStatusCode, ...restResponseLine] = responseLine.split(" ");

    const statusCode = parseInt(rawStatusCode, 10);
    const statusMessage = restResponseLine.join(' ');

    // An empty line delineates the headers from the body
    const emptyLineIndex = _.findIndex(lines, (line) => line.length === 0);

    const headerLines = lines.slice(1, emptyLineIndex === -1 ? undefined : emptyLineIndex);
    const rawHeaders = headerLines
        .map((line) => splitBuffer(line, ':', 2))
        .map((headerParts) =>
            headerParts.map(p => p.toString('utf8').trim()) as [string, string]
        );

    const headers = rawHeadersToObject(rawHeaders);
    const body = buildBodyReader(Buffer.from([]), {});

    return {
        id,
        tags,
        timingEvents,
        statusCode,
        statusMessage,
        rawHeaders,
        headers,
        body,
        rawTrailers: [],
        trailers: {}
    };
}