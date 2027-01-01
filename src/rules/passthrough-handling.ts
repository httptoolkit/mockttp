import { Buffer } from 'buffer';
import * as fs from 'fs/promises';
import * as tls from 'tls';
import type * as net from 'net';

import _ from 'lodash';
import type { MemoizedFunction } from 'lodash';
import { oneLine } from 'common-tags';
import CacheableLookup from 'cacheable-lookup';
import { ErrorLike, unreachableCheck } from '@httptoolkit/util';

import {
    CompletedBody,
    Headers,
    OngoingRequest,
    OngoingResponse,
    RawHeaders
} from '../types';
import { nodeVersionSatisfies } from '../util/node-version';
import { asBuffer, byteLength } from '../util/buffer-utils';
import { isIP, isLocalhostAddress, normalizeIP } from '../util/ip-utils';
import { CachedDns, dnsLookup, DnsLookupFunction } from '../util/dns';
import { isMockttpBody, encodeBodyBuffer } from '../util/request-utils';
import { areFFDHECurvesSupported } from '../util/openssl-compat';
import { findRawHeaderIndex, getHeaderValue, objectHeadersToRaw, setHeaderValue } from '../util/header-utils';
import {
    buildAbsoluteUrl,
    formatHostAndPort,
    getDefaultPort,
    parseRequestUrl,
    splitHostAndPortLeniently,
    splitHostAndPortStrictly
} from '../util/url';
import { TlsMetadata, TlsClientHello } from '../util/socket-extensions';
import { buildTlsImpersonationConfig } from '../util/tls-impersonation';
import type { Connection } from './http-agents';

import {
    CallbackRequestResult,
    CallbackResponseMessageResult
} from './requests/request-step-definitions';
import { AbortError } from '../util/abort-error';
import {
    CADefinition,
    PassThroughInitialTransforms,
    PassThroughLookupOptions
} from './passthrough-handling-definitions';
import { applyMatchReplace } from './match-replace';

// TLS settings for proxied connections, intended to avoid TLS fingerprint blocking
// issues so far as possible, by closely emulating a Firefox Client Hello:
const NEW_CURVES_SUPPORTED = areFFDHECurvesSupported(process.versions.openssl);

// Trust intermediate certificates from the trusted CA list too. Without this, trusted CAs
// are only used when they are self-signed root certificates. Seems to cause issues in Node v20
// in HTTP/2 tests, so disabled below the supported v22 version.
const allowPartialTrustChain = nodeVersionSatisfies('>=22.9.0');

const SSL_OP_LEGACY_SERVER_CONNECT = 1 << 2;
const SSL_OP_TLSEXT_PADDING = 1 << 4;
const SSL_OP_NO_ENCRYPT_THEN_MAC = 1 << 19;

// All settings are designed to exactly match Firefox v103, since that's a good baseline
// that seems to be widely accepted and is easy to emulate from Node.js.
export function getUpstreamTlsOptions({
    hostname,
    port,

    ignoreHostHttpsErrors,
    clientCertificateHostMap,
    trustedCAs,

    connection,
    tryHttp2Upstream
}: {
    // The effective hostname & port we're connecting to - note that this isn't exactly
    // the same as the destination (e.g. if you tunnel to an IP but set a hostname via SNI
    // then this is the hostname, not the IP).
    hostname: string,
    port: number,

    // The general config that's relevant to this request:
    ignoreHostHttpsErrors: string[] | boolean,
    clientCertificateHostMap: { [host: string]: { pfx: Buffer, passphrase?: string } },
    trustedCAs: Array<string> | undefined,

    // The downstream connection, used to mirror client hellos.
    connection?: Connection,

    // Whether we're going to attempt HTTP/2 upstream, required to control our ALPN configuration.
    tryHttp2Upstream?: boolean
}): tls.ConnectionOptions {
    const strictHttpsChecks = shouldUseStrictHttps(hostname, port, ignoreHostHttpsErrors);

    const clientCert = getHostConfigKeys(hostname, port)
        .map((key) => clientCertificateHostMap[key])
        .find((cert) => cert !== undefined) ||
        clientCertificateHostMap['*'] ||
        {};

    // Allow connecting to old servers that don't support secure renegotiation, iff not strict:
    const maybeLegacyConnect = strictHttpsChecks ? 0 : SSL_OP_LEGACY_SERVER_CONNECT;

    const trustOptions: tls.SecureContextOptions = {
        allowPartialTrustChain,
        ...(trustedCAs ? { ca: trustedCAs } : {}),
        ...clientCert
    };

    const connectionOptions: tls.ConnectionOptions = {
        servername: hostname && !isIP(hostname)
            ? hostname
            : undefined, // Can't send IPs in SNI
        rejectUnauthorized: strictHttpsChecks
    };

    // If the connection carries an inbound client hello to mirror, reproduce its TLS fingerprint
    // upstream instead of our default. We skip on non-strict connections, as in that case we don't
    // really want to mirror - that implies matching restrictions too (no new TLS) - we want to widen.
    const clientHello = connection?.[TlsClientHello];
    if (connection && clientHello && strictHttpsChecks) {
        const impersonationConfig = buildTlsImpersonationConfig(connection, clientHello, {
            ...trustOptions,
            ...(maybeLegacyConnect ? { secureOptions: maybeLegacyConnect } : {}),
            // For now this is a no-op - later we should re-enable this for insecure, but with
            // a retry layer to widen only if the initial conn fails with a negotiation error.
            security: strictHttpsChecks ? 'secure' : 'insecure'
        });

        // This should only be undefined if impersonation isn't supported:
        if (impersonationConfig) {
            // Mirror the client's ALPN, filtered to protocols we want upstream.
            const speakableUpstreamAlpn = tryHttp2Upstream ? ['h2', 'http/1.1'] : ['http/1.1'];
            const mirroredAlpn = impersonationConfig.tlsOptions.ALPNProtocols
                ?.filter(p => speakableUpstreamAlpn.includes(p));

            return {
                ...connectionOptions,
                ...impersonationConfig.tlsOptions,
                ALPNProtocols: mirroredAlpn?.length ? mirroredAlpn : undefined
            };
        }
    }

    // Default fingerprint, emulating a Firefox v103 client hello to limit TLS fingerprinting issues:
    return {
        ...connectionOptions,
        ...trustOptions,

        ecdhCurve: [
            'X25519',
            'prime256v1', // N.B. Equivalent to secp256r1
            'secp384r1',
            'secp521r1',
            ...(NEW_CURVES_SUPPORTED
                ? [ // Only available with OpenSSL v3+:
                    'ffdhe2048',
                    'ffdhe3072'
                ] : []
            )
        ].join(':'),
        sigalgs: [
            'ecdsa_secp256r1_sha256',
            'ecdsa_secp384r1_sha384',
            'ecdsa_secp521r1_sha512',
            'rsa_pss_rsae_sha256',
            'rsa_pss_rsae_sha384',
            'rsa_pss_rsae_sha512',
            'rsa_pkcs1_sha256',
            'rsa_pkcs1_sha384',
            'rsa_pkcs1_sha512',
            'ECDSA+SHA1',
            'rsa_pkcs1_sha1'
        ].join(':'),
        ciphers: [
            'TLS_AES_128_GCM_SHA256',
            'TLS_CHACHA20_POLY1305_SHA256',
            'TLS_AES_256_GCM_SHA384',
            'ECDHE-ECDSA-AES128-GCM-SHA256',
            'ECDHE-RSA-AES128-GCM-SHA256',
            'ECDHE-ECDSA-CHACHA20-POLY1305',
            'ECDHE-RSA-CHACHA20-POLY1305',
            'ECDHE-ECDSA-AES256-GCM-SHA384',
            'ECDHE-RSA-AES256-GCM-SHA384',
            'ECDHE-ECDSA-AES256-SHA',
            'ECDHE-ECDSA-AES128-SHA',
            'ECDHE-RSA-AES128-SHA',
            'ECDHE-RSA-AES256-SHA',
            'AES128-GCM-SHA256',
            'AES256-GCM-SHA384',
            'AES128-SHA',
            'AES256-SHA',

            // This magic cipher is the very obtuse way that OpenSSL downgrades the overall
            // security level to allow various legacy settings, protocols & ciphers:
            ...(!strictHttpsChecks
                ? ['@SECLEVEL=0']
                : []
            )
        ].join(':'),
        secureOptions: SSL_OP_TLSEXT_PADDING | SSL_OP_NO_ENCRYPT_THEN_MAC | maybeLegacyConnect,
        requestOCSP: true,

        // Allow TLSv1, if !strict:
        minVersion: strictHttpsChecks ? tls.DEFAULT_MIN_VERSION : 'TLSv1'
    }
}

export async function getTrustedCAs(
    trustedCAs: Array<CADefinition> | undefined,
    additionalTrustedCAs: Array<CADefinition> | undefined
): Promise<Array<string> | undefined> {
    if (trustedCAs && additionalTrustedCAs?.length) {
        throw new Error(`trustedCAs and additionalTrustedCAs options are mutually exclusive`);
    }

    if (trustedCAs) {
        return Promise.all(trustedCAs.map((caDefinition) => getCA(caDefinition)));
    }

    if (additionalTrustedCAs) {
        const CAs = await Promise.all(additionalTrustedCAs.map((caDefinition) => getCA(caDefinition)));
        return tls.rootCertificates.concat(CAs);
    }
}

const getCA = async (caDefinition: CADefinition) => {
    return 'certPath' in caDefinition
        ? await fs.readFile(caDefinition.certPath, 'utf8')
    : 'cert' in caDefinition
        ? caDefinition.cert.toString('utf8')
    : unreachableCheck(caDefinition);
}


// --- Various helpers for deriving parts of request/response data given partial overrides: ---

/**
 * Takes a callback result and some headers, and returns a ready to send body, using the headers
 * (and potentially modifying them) to match the content type & encoding.
 */
export async function buildOverriddenBody(
    callbackResult: CallbackRequestResult | CallbackResponseMessageResult | void,
    headers: Headers
) {
    // Raw bodies are easy: use them as is.
    if (callbackResult?.rawBody) return callbackResult?.rawBody!;

    // In the json/body case, we need to get the body and transform it into a buffer
    // for consistent handling later, and encode it to match the headers.

    let replacementBody: string | Uint8Array | Buffer | CompletedBody | undefined;
    if (callbackResult?.json !== undefined) {
        setHeaderValue(headers, 'content-type', 'application/json');
        replacementBody = JSON.stringify(callbackResult?.json);
    } else {
        replacementBody = callbackResult?.body;
    }

    if (replacementBody === undefined) return replacementBody;

    let rawBuffer: Buffer;
    if (isMockttpBody(replacementBody)) {
        // It's our own bodyReader instance. That's not supposed to happen, but
        // it's ok, we just need to use the buffer data instead of the whole object
        rawBuffer = Buffer.from((replacementBody as CompletedBody).buffer);
    } else if (replacementBody === '') {
        // For empty bodies, it's slightly more convenient if they're truthy
        rawBuffer = Buffer.alloc(0);
    } else {
        rawBuffer = asBuffer(replacementBody);
    }

    return await encodeBodyBuffer(rawBuffer, headers);
}

/**
 * Effectively match the slightly-different-context logic in MockttpServer for generating a 'name'
 * for a request's destination (e.g. in the URL). We prioritise domain names over IPs, and
 * derive the most appropriate name available. In this method we consider only hostnames, so we
 * drop the port, as that's always specified elsewhere.
 */
export function getEffectiveHostname(
    destinationHostname: string | null,
    socket: net.Socket,
    rawHeaders: RawHeaders
) {
    const effectiveHost = destinationHostname && !isIP(destinationHostname)
        ? destinationHostname
        : ( // Use header info rather than raw IPs, if we can:
            getHeaderValue(rawHeaders, ':authority') ??
            getHeaderValue(rawHeaders, 'host') ??
            socket[TlsMetadata]?.sniHostname ??
            destinationHostname ?? // Use bare IP destination if we have nothing else
            'localhost'
        );

    // Every source above is client-declared, so this tolerates whatever they sent:
    return splitHostAndPortLeniently(effectiveHost)[0];
}

/**
 * If you override some headers, they have implications for the effective URL we send the
 * request to. If you override that and the URL at the same time, it gets complicated.
 *
 * This method calculates the correct header value we should use: prioritising the header
 * value you provide, printing a warning if it's contradictory, or return the URL-inferred
 * value to override the header correctly if you didn't specify.
 */
function deriveUrlLinkedHeader(
    originalHeaders: Headers,
    replacementHeaders: Headers | undefined,
    headerName: 'host' | ':authority' | ':scheme',
    expectedValue: string // The inferred 'correct' value from the URL
) {
    const replacementValue = replacementHeaders && getHeaderValue(replacementHeaders, headerName);

    if (replacementValue !== undefined) {
        if (replacementValue !== expectedValue && replacementValue === getHeaderValue(originalHeaders, headerName)) {
            // If you rewrite the URL-based header wrongly, by explicitly setting it to the
            // existing value, we accept it but print a warning. This would be easy to
            // do if you mutate the existing headers, for example, and ignore the host.
            console.warn(oneLine`
                Passthrough callback set the URL and the ${headerName} header
                to mismatched values, which may be a mistake. The URL implies
                ${expectedValue}, whilst the header was set to ${replacementValue}.
            `);
        }
        // Whatever happens, if you explicitly set a value, we use it.
        return replacementValue;
    }

    // If you didn't override the header at all, then we automatically ensure
    // the correct value is set automatically.
    return expectedValue;
}

export function applyDestinationTransforms(
    transform: PassThroughInitialTransforms & { setProtocol?: string },
    { isH2Downstream, rawHeaders, port, protocol, hostname, pathname, query }: {
        isH2Downstream: boolean,
        rawHeaders: RawHeaders,
        port: string | null
        protocol: string,
        hostname: string,
        pathname: string
        query: string
    },
) {
    const {
        setProtocol,
        replaceHost,
        matchReplaceHost,
        matchReplacePath,
        matchReplaceQuery,
    } = transform;

    if (setProtocol) {
        const wasDefaultPort = port === null || getDefaultPort(protocol) === parseInt(port, 10);
        protocol = setProtocol + ':';

        // If we were on the default port, update that accordingly:
        if (wasDefaultPort) {
            port = getDefaultPort(protocol).toString();
        }
    }

    if (replaceHost) {
        const { targetHost } = replaceHost;
        [hostname, port] = splitHostAndPortStrictly(targetHost);
    }

    if (matchReplaceHost) {
        // Matched in authority form, with IPv6 bracketed, since that's the only unambiguous way
        // to write it with a port. The result is derived from the client's host, so it's parsed
        // just as leniently.
        const result = applyMatchReplace(formatHostAndPort(hostname, port), matchReplaceHost.replacements);
        [hostname, port] = splitHostAndPortLeniently(result);
    }

    if ((replaceHost?.updateHostHeader ?? matchReplaceHost?.updateHostHeader) !== false) {
        const updateHostHeader = replaceHost?.updateHostHeader ?? matchReplaceHost?.updateHostHeader;
        const hostHeaderName = isH2Downstream ? ':authority' : 'host';

        let hostHeaderIndex = findRawHeaderIndex(rawHeaders, hostHeaderName);
        let hostHeader: [string, string];

        if (hostHeaderIndex === -1) {
            // Should never happen really, but just in case:
            hostHeader = [hostHeaderName, hostname!];
            hostHeaderIndex = rawHeaders.length;
        } else {
            // Clone this - we don't want to modify the original headers, as they're used for events
            hostHeader = _.clone(rawHeaders[hostHeaderIndex]);
        }
        rawHeaders[hostHeaderIndex] = hostHeader;

        if (updateHostHeader === undefined || updateHostHeader === true) {
            // If updateHostHeader is true, or just not specified, match the new target
            hostHeader[1] = formatHostAndPort(hostname, port);
        } else if (updateHostHeader) {
            // If it's an explicit custom value, use that directly.
            hostHeader[1] = updateHostHeader;
        } // Otherwise: falsey means don't touch it.
    }

    if (matchReplacePath) {
        pathname = applyMatchReplace(pathname, matchReplacePath) || '/';
    }

    if (matchReplaceQuery) {
        query = applyMatchReplace(query, matchReplaceQuery);
    }

    return {
        reqUrl: buildAbsoluteUrl(
            protocol,
            formatHostAndPort(hostname, port),
            `${pathname}${query}`
        ),
        protocol,
        hostname,
        port,
        pathname,
        query,
        rawHeaders
    };
}

/**
 * Autocorrect the host header only in the case that if you didn't explicitly
 * override it yourself for some reason (e.g. if you're testing bad behaviour).
 */
export function getHostAfterModification(
    reqUrl: string,
    originalHeaders: Headers,
    replacementHeaders: Headers | undefined
): string {
    return deriveUrlLinkedHeader(
        originalHeaders,
        replacementHeaders,
        'host',
        parseRequestUrl(reqUrl).host
    );
}

// These pseudoheaders are modifable, in that they are independent from the other HTTP
// request params: you can send plain HTTP but set :scheme:https, and you can send
// to one hostname but set another hostname as the authority.
export const MODIFIABLE_PSEUDOHEADERS = [
    ':authority',
    ':scheme'
] as const;

/**
 * Automatically update the :scheme and :authority headers to match the updated URL,
 * as long as they weren't explicitly overriden themselves, in which case let them
 * be set to any invalid value you like (e.g. to send a request to one server but
 * pretend it was sent to another).
 */
export function getH2HeadersAfterModification(
    reqUrl: string,
    originalHeaders: Headers,
    replacementHeaders: Headers | undefined
): { [K in typeof MODIFIABLE_PSEUDOHEADERS[number]]: string } {
    const parsedUrl = parseRequestUrl(reqUrl);

    return {
        ':scheme': deriveUrlLinkedHeader(
            originalHeaders,
            replacementHeaders,
            ':scheme',
            parsedUrl.protocol.slice(0, -1)
        ),
        ':authority': deriveUrlLinkedHeader(
            originalHeaders,
            replacementHeaders,
            ':authority',
            parsedUrl.host
        )
    };
}

// When modifying requests, we ensure you always have correct framing, as it's impossible
// to send a request with framing that doesn't match the body. The body length is undefined
// if it can't be known (e.g. for a chunked body that's too large to buffer), in which case
// the framing is left as it is.
export function getRequestContentLengthAfterModification(
    bodyLength: number | undefined,
    originalHeaders: Headers | RawHeaders,
    replacementHeaders: Headers | RawHeaders | undefined,
    context: {
        httpVersion: 1 | 2
        // N.b. we ignore the method though - you can proxy requests that include a body
        // even if they really shouldn't, as long as it's plausibly parseable.
    }
): string | undefined {
    // If there was a content-length header, it might now be wrong, and it's annoying
    // to need to set your own content-length override when you just want to change
    // the body. To help out, if you override the body in a way that results in invalid
    // content-length headers, we fix them for you.
    if (bodyLength === undefined) return undefined;

    const resultingHeaders = replacementHeaders || originalHeaders;

    if (getHeaderValue(resultingHeaders, 'transfer-encoding')?.includes('chunked')) {
        return undefined; // No content-length header games needed
    }

    const expectedLength = bodyLength.toString();
    const contentLengthHeader = getHeaderValue(resultingHeaders, 'content-length');

    if (contentLengthHeader === expectedLength) return undefined;
    // HTTP/1 requests need framing (unlike responses), while HTTP/2 needs none, but any
    // content-length it does have must still match:
    if (contentLengthHeader === undefined) return context.httpVersion === 1 ? expectedLength : undefined;

    // The content-length is expected, but it's wrong or missing.

    // If there is a wrong content-length set, and it's not just leftover from the original headers (i.e.
    // you intentionally set it) then we show a warning since we're ignoring your (invalid) instructions.
    if (contentLengthHeader && contentLengthHeader !== getHeaderValue(originalHeaders, 'content-length')) {
        console.warn(`Invalid request content-length header was ignored - resetting from ${
            contentLengthHeader
        } to ${
            expectedLength
        }`);
    }

    return expectedLength;
}

// When modifying responses, we ensure you always have correct framing, but in a slightly more
// relaxed way than for requests: we allow no framing and HEAD responses, we just block invalid values.
// Returns the content-length to set, null if it must be removed, or undefined to leave it as is.
// The body is undefined if it's not known (e.g. it's still streaming), so only the status can be checked.
export function getResponseContentLengthAfterModification(
    body: string | Uint8Array | Buffer | undefined,
    originalHeaders: Headers | RawHeaders,
    replacementHeaders: Headers | RawHeaders | undefined,
    context: {
        httpMethod: string,
        statusCode: number
    }
): string | null | undefined {
    const replacementRawHeaders = replacementHeaders && !Array.isArray(replacementHeaders)
        ? objectHeadersToRaw(replacementHeaders) // Rule-provided header names may use any case
        : replacementHeaders;
    const resultingHeaders = replacementRawHeaders || originalHeaders;

    // 204 responses must not have a content-length at all (HTTP/2 clients reject the response):
    if (context.statusCode === 204) {
        return getHeaderValue(resultingHeaders, 'content-length') === undefined
            ? undefined
            : null;
    }

    // For HEAD requests etc, you can set an arbitrary content-length header regardless
    // of the empty body, so we don't bother checking anything.
    if (context.httpMethod === 'HEAD') return undefined;

    if (body === undefined) return undefined;

    if (getHeaderValue(resultingHeaders, 'transfer-encoding')?.includes('chunked')) {
        return undefined; // No content-length header games needed
    }

    const expectedLength = byteLength(body).toString();
    const contentLengthHeader = getHeaderValue(resultingHeaders, 'content-length');

    if (contentLengthHeader === expectedLength) return undefined;
    if (contentLengthHeader === undefined) return undefined; // Differs from requests - we do allow this for responses

    // The content-length is set, but it's wrong.

    // If there is a wrong content-length set, and it's not just leftover from the original headers (i.e.
    // you intentionally set it) then we show a warning since we're ignoring your (invalid) instructions.
    if (contentLengthHeader && contentLengthHeader !== getHeaderValue(originalHeaders, 'content-length')) {
        console.warn(`Invalid response content-length header was ignored - resetting from ${
            contentLengthHeader
        } to ${
            expectedLength
        }`);
    }

    return expectedLength;
}

// Function to check if we should skip https errors for the current hostname and port,
// based on the given config
function shouldUseStrictHttps(
    hostname: string,
    port: number,
    ignoreHostHttpsErrors: string[] | boolean
) {
    let skipHttpsErrors = false;

    if (ignoreHostHttpsErrors === true) {
        // Ignore cert errors if `ignoreHostHttpsErrors` is set to true, or
        skipHttpsErrors = true;
    } else if (Array.isArray(ignoreHostHttpsErrors) &&
        // if the whole hostname or host+port is whitelisted
        getHostConfigKeys(hostname, port).some((key) => ignoreHostHttpsErrors.includes(key))
    ) {
        skipHttpsErrors = true;
    }
    return !skipHttpsErrors;
}

/**
 * The keys a host can be listed under in configuration, most specific first: with its port,
 * or alone. An IPv6 host can be written alone with or without brackets, but needs them
 * with a port to be unambiguous.
 */
const getHostConfigKeys = (hostname: string, port: number) => _.uniq([
    formatHostAndPort(hostname, port),
    hostname,
    formatHostAndPort(hostname)
]);

export type DnsLookupFunctionGetter =
    ((lookupOptions: PassThroughLookupOptions | undefined) => DnsLookupFunction) & MemoizedFunction;

export const getDnsLookupFunction: DnsLookupFunctionGetter = _.memoize((
    lookupOptions: PassThroughLookupOptions | undefined
): DnsLookupFunction => {
    if (!lookupOptions) {
        // By default, use 10s caching of hostnames, just to reduce the delay from
        // endlessly 10ms query delay for 'localhost' with every request.
        return new CachedDns(10000).lookup;
    } else {
        // Or if options are provided, use those to configure advanced DNS cases:
        const cacheableLookup = new CacheableLookup({
            maxTtl: lookupOptions.maxTtl,
            errorTtl: lookupOptions.errorTtl,
            // As little caching of "use the fallback server" as possible:
            fallbackDuration: 0
        });

        if (lookupOptions.servers) {
            cacheableLookup.servers = lookupOptions.servers;
        }

        return cacheableLookup.lookup;
    }
});

export async function getClientRelativeHostname(
    hostname: string,
    remoteIp: string | undefined,
    lookupFn: DnsLookupFunction
) {
    if (!remoteIp || isLocalhostAddress(remoteIp)) return hostname;

    // Otherwise, we have a request from a different machine (or Docker container/VM/etc) and we need
    // to make sure that 'localhost' means _that_ machine, not ourselves.

    // This check must be run before req modifications. If a modification changes the address to localhost,
    // then presumably it really does mean *this* localhost.

    if (
        // If the hostname is a known localhost address, we're done:
        isLocalhostAddress(hostname) ||
        // Otherwise, we look up the IP, so we can accurately check for localhost-bound requests. This adds a little
        // delay, but since it's cached we save the equivalent delay in request lookup later, so it should be
        // effectively free. We ignore errors to delegate unresolvable etc to request processing later.
        isLocalhostAddress(await dnsLookup(lookupFn, hostname).catch(() => null))
    ) {
        return normalizeIP(remoteIp);

        // Note that we just redirect - we don't update the host header. From the POV of the target, it's still
        // 'localhost' traffic that should appear identical to normal.
    } else {
        return hostname;
    }
}

/**
 * An abort signal for upstream work, which fires if the downstream request is aborted or its
 * connection closes before the response has been sent.
 */
export function trackDownstreamAbort(
    downstreamRequest: OngoingRequest,
    downstreamResponse: OngoingResponse
) {
    const controller = new AbortController();

    const abort = () => controller.abort(
        new AbortError('Downstream request aborted', 'E_DOWNSTREAM_ABORT')
    );
    const stop = () => {
        downstreamRequest.off('aborted', abort);
        downstreamResponse.off('close', abort);
        downstreamResponse.off('finish', stop);
    };

    downstreamRequest.once('aborted', abort);
    downstreamResponse.once('close', abort);
    downstreamResponse.once('finish', stop);

    if (
        ('aborted' in downstreamRequest && downstreamRequest.aborted) ||
        downstreamResponse.destroyed
    ) abort();

    return { signal: controller.signal, abort, stop };
}

export function buildUpstreamErrorTags(e: ErrorLike) {
    const tags: string[] = [];

    // OpenSSL can throw all sorts of weird & wonderful errors here, and rarely exposes a
    // useful error code from them. To handle that, we try to detect the most common cases,
    // notable including the useless but common 'unsupported' error that covers all
    // OpenSSL-unsupported (e.g. legacy) configurations.
    if (!e.code && e.stack?.split('\n')[1]?.includes('node:internal/tls/secure-context')) {
        let tlsErrorTag: string;
        if (e.message === 'unsupported') {
            e.code = 'ERR_TLS_CONTEXT_UNSUPPORTED';
            tlsErrorTag = 'context-unsupported';
            e.message = 'Unsupported TLS configuration';
        } else {
            e.code = 'ERR_TLS_CONTEXT_UNKNOWN';
            tlsErrorTag = 'context-unknown';
            e.message = `TLS context error: ${e.message}`;
        }

        tags.push(`passthrough-tls-error:${tlsErrorTag}`);
    }

    // All raw error codes are included in the tags:
    tags.push('passthrough-error:' + e.code);

    // We build tags for by SSL alerts, for each recognition elsewhere:
    const tlsAlertMatch = /SSL alert number (\d+)/.exec(e.message ?? '');
    if (tlsAlertMatch) {
        tags.push('passthrough-tls-error:ssl-alert-' + tlsAlertMatch[1]);
    }

    if (e instanceof AbortError) {
        tags.push('passthrough-error:mockttp-abort')
    }

    return tags;
}