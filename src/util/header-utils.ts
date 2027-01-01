import _ from 'lodash';

import {
    Headers,
    OngoingResponse,
    RawHeaders
} from "../types";

/*

These utils support conversion between the various header representations that we deal
with. Those are:

- Flat arrays of [key, value, key, value, key, ...]. This is the raw header format
  generally used by Node.js's APIs throughout.
- Raw header tuple arrays like [[key, value], [key, value]]. This is our own raw header
  format, aiming to be fairly easy to use and to preserve header order, header dupes &
  header casing throughout.
- Formatted header objects of { key: value, key: value }. These are returned as the most
  convenient and consistent header format: keys are lowercased, and values are either
  strings or arrays of strings (for duplicate headers). This is returned by Node's APIs,
  but with some unclear normalization rules, so in practice we build raw headers and
  reconstruct this ourselves everyhere, by lowercasing & building arrays of values.

*/

export const findRawHeader = (rawHeaders: RawHeaders, targetKey: string) =>
    rawHeaders.find(([key]) => key.toLowerCase() === targetKey);

export const getHeaderValue = (headers: Headers | RawHeaders, targetKey: Lowercase<string>) => {
    if (Array.isArray(headers)) {
        return findRawHeader(headers, targetKey)?.[1];
    } else {
        let value = headers[targetKey];
        if (value === undefined) {
            // Header objects are normally lowercase, but user-provided objects may not be:
            const matchingKey = Object.keys(headers).find(k => k.toLowerCase() === targetKey);
            if (matchingKey !== undefined) value = headers[matchingKey];
        }
        if (Array.isArray(value)) {
            return value[0];
        } else {
            return value;
        }
    }
};

export const findRawHeaderIndex = (rawHeaders: RawHeaders, targetKey: string) =>
    rawHeaders.findIndex(([key]) => key.toLowerCase() === targetKey);

export const findRawHeaders = (rawHeaders: RawHeaders, targetKey: string) =>
    rawHeaders.filter(([key]) => key.toLowerCase() === targetKey);

/**
 * Return node's _very_ raw headers ([k, v, k, v, ...]) into our slightly more convenient
 * pairwise tuples [[k, v], [k, v], ...] RawHeaders structure.
 */
export function pairFlatRawHeaders(flatRawHeaders: string[]): RawHeaders {
    const result: RawHeaders = [];
    for (let i = 0; i < flatRawHeaders.length; i += 2 /* Move two at a time */) {
        result[i/2] = [flatRawHeaders[i], flatRawHeaders[i+1]];
    }
    return result;
}

export function flattenPairedRawHeaders(rawHeaders: RawHeaders): string[] {
    const result = new Array(rawHeaders.length * 2);
    for (let i = 0; i < rawHeaders.length; i++) {
        result[i * 2] = rawHeaders[i][0];
        result[i * 2 + 1] = rawHeaders[i][1];
    }
    return result;
}

/**
 * Take a raw headers, and turn them into headers, but without some of Node's concessions
 * to ease of use, i.e. keeping multiple values as arrays.
 *
 * This lowercases all names along the way, to provide a convenient header API for most
 * downstream use cases, and to match Node's own behaviour.
 */
export function rawHeadersToObject(rawHeaders: RawHeaders): Headers {
    return rawHeaders.reduce<Headers>((headers, [key, value]) => {
        key = key.toLowerCase();

        const existingValue = headers[key];

        if (Array.isArray(existingValue)) {
            existingValue.push(value);
        } else if (existingValue) {
            headers[key] = [existingValue, value];
        } else {
            headers[key] = value;
        }

        return headers;
    }, {});
}

/**
 * Take raw headers, and turn them into headers just like `rawHeadersToObject` but
 * also preserves case en route.
 *
 * This is separated because our public APIs should _not_ do this, but there's a few
 * internal use cases where we want to, notably including passing headers to WS which
 * only accepts a headers object when sending upstream requests, but does preserve
 * case from the object.
 */
export function rawHeadersToObjectPreservingCase(rawHeaders: RawHeaders): Headers {
    // Duplicate keys with different cases in the final object clobber each other (last
    // value wins) so we need to pick a single casing for each header name. We don't want
    // to just use lowercase, because we want to preserve original casing wherever possible.
    // To make that work, we use the casing from the first instance of each header, along with
    // a lowercase -> first casing map here to look up that value later:
    const headerNameMap: { [lowerName: string]: string } = {};

    return rawHeaders.reduce<Headers>((headers, [key, value]) => {
        const lowerCaseKey = key.toLowerCase();

        if (headerNameMap[lowerCaseKey]) {
            // If we've already seen this header, we need to use the same
            // casing as before to avoid issues with duplicates:
            key = headerNameMap[lowerCaseKey];
        } else {
            // If we haven't, we store this key as the canonical format
            // to make it easy to merge with any duplicates:
            headerNameMap[lowerCaseKey] = key;
        }

        const existingValue = headers[key];

        if (Array.isArray(existingValue)) {
            existingValue.push(value);
        } else if (existingValue) {
            headers[key] = [existingValue, value];
        } else {
            headers[key] = value;
        }

        return headers;
    }, {});
}

export function objectHeadersToRaw(headers: Headers): RawHeaders {
    const rawHeaders: RawHeaders = [];

    for (let key in headers) {
        const value = headers[key];

        if (value === undefined) continue; // Drop undefined header values

        if (Array.isArray(value)) {
            value.forEach((v) => rawHeaders.push([key, v.toString()]));
        } else {
            rawHeaders.push([key, value.toString()]);
        }
    }

    return rawHeaders;
}

export function objectHeadersToFlat(headers: Headers): string[] {
    const flatHeaders: string[] = [];

    for (let key in headers) {
        const value = headers[key];

        if (value === undefined) continue; // Drop undefined header values

        if (Array.isArray(value)) {
            value.forEach((v) => {
                flatHeaders.push(key);
                flatHeaders.push(v.toString());
            });
        } else {
            flatHeaders.push(key);
            flatHeaders.push(value.toString());
        }
    }

    return flatHeaders;
}

/**
 * Combine the given headers with the raw headers, preserving the raw header details where
 * possible. Headers keys that exist in the raw headers (case insensitive) will be overridden,
 * while undefined header values will remove the header from the raw headers entirely.
 *
 * When proxying we often have raw received headers that we want to forward upstream exactly
 * as they were received, but we also want to add or modify a subset of those headers. This
 * method carefully does that - preserving everything that isn't actively modified as-is.
 */
export function updateRawHeaders(
    rawHeaders: RawHeaders,
    headers: Headers
) {
    const updatedKeys = new Set(Object.keys(headers).map((key) => key.toLowerCase()));

    // If you insert a header that already existed, remove all previous values
    const updatedRawHeaders = rawHeaders.filter(([key]) =>
        !updatedKeys.has(key.toLowerCase())
    );

    // We do all removals in advance, then do all additions here, to ensure that adding
    // a new header twice works correctly.

    for (const [key, value] of Object.entries(headers)) {
        // Skip (effectively delete) undefined/null values from the headers
        if (value === undefined || value === null) continue;

        if (Array.isArray(value)) {
            value.forEach((v) => updatedRawHeaders.push([key, v]));
        } else {
            updatedRawHeaders.push([key, value]);
        }
    }

    return updatedRawHeaders;
}

// Lowercase to browser-case map for the set of standard headers that browsers (Chrome) send
// consistently with a given casing in H1. Excludes sec-ch-ua-* headers (always lowercase).
const H1_HEADER_NAMES = new Map([
    'Accept',
    'Accept-Charset',
    'Accept-Encoding',
    'Accept-Language',
    'Access-Control-Request-Headers',
    'Access-Control-Request-Method',
    'Authorization',
    'Cache-Control',
    'Connection',
    'Content-Length',
    'Content-Type',
    'Cookie',
    'DNT',
    'Host',
    'If-Match',
    'If-Modified-Since',
    'If-None-Match',
    'If-Range',
    'If-Unmodified-Since',
    'Origin',
    'Pragma',
    'Priority',
    'Proxy-Authorization',
    'Proxy-Connection',
    'Range',
    'Referer',
    'Sec-Fetch-Dest',
    'Sec-Fetch-Mode',
    'Sec-Fetch-Site',
    'Sec-Fetch-Storage-Access',
    'Sec-Fetch-User',
    'Sec-GPC',
    'Sec-Private-Verification-Token',
    'Sec-Purpose',
    'Sec-WebSocket-Extensions',
    'Sec-WebSocket-Key',
    'Sec-WebSocket-Protocol',
    'Sec-WebSocket-Version',
    'Transfer-Encoding',
    'Upgrade',
    'Upgrade-Insecure-Requests',
    'User-Agent'
].map((name): [string, string] => [name.toLowerCase(), name]));

/**
 * Convert HTTP/2 request headers into the HTTP/1 request that the same client would send,
 * changing as little as possible: order, duplicates and values are all preserved.
 */
export function h2HeadersToH1(h2Headers: RawHeaders, endStream: boolean): RawHeaders {
    const h1Headers: RawHeaders = [];
    let cookieHeader: RawHeaders[number] | undefined;

    for (const [name, value] of h2Headers) {
        if (name[0] === ':') continue;

        // If we have a lowercase match, use the browser case equivalent. If this name isn't
        // lowercase then it definitely came from elsewhere, e.g. a rule, so we preserve as is.
        const h1Name = H1_HEADER_NAMES.get(name) ?? name;

        if (name.toLowerCase() !== 'cookie') {
            h1Headers.push([h1Name, value]);
        } else if (!cookieHeader) {
            cookieHeader = [h1Name, value];
            h1Headers.push(cookieHeader);
        } else {
            // In HTTP/1 you MUST only send one cookie header - in HTTP/2 sending multiple is
            // fine, so we concatenate in the position of the first header was:
            cookieHeader[1] += `; ${value}`;
        }
    }

    if (!findRawHeader(h1Headers, 'host') && findRawHeader(h2Headers, ':authority')) {
        h1Headers.unshift(['Host', findRawHeader(h2Headers, ':authority')![1]]);
    }

    // HTTP/2 bodies don't need a length, but HTTP/1 bodies need some framing:
    if (
        !endStream &&
        !( // And you haven't set any kind of framing headers:
            findRawHeader(h1Headers, 'content-length') ||
            // T-E: chunked is almost completely unreachable here, but we check anyway to guard
            // against weird data from passthrough callbacks or similar:
            getHeaderValue(h1Headers, 'transfer-encoding')?.toLowerCase().includes('chunked'))
    ) { // Add transfer-encoding chunked, which should support all possible cases:
        h1Headers.push(['Transfer-Encoding', 'chunked']);
    }

    return h1Headers;
}

const H2_FORBIDDEN_HEADERS = [
    'connection',
    'upgrade',
    'http2-settings',
    'keep-alive',
    'proxy-connection',
    'transfer-encoding'
];

/**
 * HTTP/2 forbids connection-specific headers entirely (RFC 9113 8.2.2) and Node refuses to send
 * them, as either headers or trailers, so we drop them. They describe HTTP/1 connection details,
 * which HTTP/2 handles structurally. TE is allowed, but only once, as exactly 'trailers'.
 */
export function dropH2ForbiddenHeaders(rawHeaders: RawHeaders): RawHeaders {
    let seenTE = false;

    return rawHeaders.flatMap(([name, value]): RawHeaders => {
        const lowerName = name.toLowerCase();

        if (lowerName === 'te') {
            const acceptsTrailers = value.split(',').some((coding) =>
                coding.split(';')[0].trim().toLowerCase() === 'trailers'
            );
            if (seenTE || !acceptsTrailers) return [];
            seenTE = true;
            return [[name, 'trailers']];
        }

        return H2_FORBIDDEN_HEADERS.includes(lowerName)
            ? []
            : [[name, value]];
    });
}

/**
 * Translate HTTP/1 message headers for HTTP/2, dropping everything that's forbidden there
 * along with Host, which :authority replaces.
 */
export function h1HeadersToH2(rawHeaders: RawHeaders): RawHeaders {
    return dropH2ForbiddenHeaders(rawHeaders)
        .filter(([name]) => name.toLowerCase() !== 'host');
}

// If the user explicitly specifies headers, we tell Node not to handle them,
// so the user-defined headers are the full set.
export function dropDefaultHeaders(response: OngoingResponse) {
    // Drop the default headers, so only the headers we explicitly configure are included
    [
        'connection',
        'content-length',
        'transfer-encoding',
        'date'
    ].forEach((defaultHeader) =>
        response.removeHeader(defaultHeader)
    );
}

// RFC 7230 token char set — anything outside this in a name is invalid.
const VALID_TOKEN_CHARS = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// RFC 7230 field-value chars: HTAB / SP / VCHAR / obs-text. I.e. tab, plus
// 0x20–0x7E, plus 0x80–0xFF. Matches Node's checkInvalidHeaderChar.
const INVALID_VALUE_CHAR = /[^\t\x20-\x7E\x80-\xFF]/;

export function validateHeader(name: string, value: string | string[]): boolean {
    if (typeof name !== 'string' || !VALID_TOKEN_CHARS.test(name)) return false;
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
        if (typeof v !== 'string' || INVALID_VALUE_CHAR.test(v)) return false;
    }
    return true;
}

/**
 * Set the value of a given header, overwriting it if present or otherwise adding it as a new header.
 *
 * For header objects, this overwrites all values. For raw headers, this overwrites the last value, so
 * if multiple values are present others may remain. In general you probably don't want to use this
 * for headers that could legally have multiple values present.
 */
export const setHeaderValue = (
    headers: Headers | RawHeaders,
    headerKey: string,
    headerValue: string,
    options: { prepend?: true } = {}
) => {
    const lowercaseHeaderKey = headerKey.toLowerCase();

    if (Array.isArray(headers)) {
        const headerPair = _.findLast(headers, ([key]) => key.toLowerCase() === lowercaseHeaderKey);
        if (headerPair) {
            headerPair[1] = headerValue;
        } else {
            if (options.prepend) headers.unshift([headerKey, headerValue]);
            else headers.push([headerKey, headerValue]);
        }
    } else {
        const existingKey = Object.keys(headers).find(k => k.toLowerCase() === lowercaseHeaderKey);
        headers[existingKey || headerKey] = headerValue;
    }
}
