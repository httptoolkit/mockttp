import { Buffer } from 'buffer';
import * as stream from 'stream';

import { isNode } from './util';

// Outside Node, Buffer is a pure-JS polyfill. The platform's own APIs are far faster there (and
// unlike the polyfill, they handle invalid UTF-8 exactly as Node does) so we use those instead
// wherever they exist. In Node itself, Buffer's native methods are as fast or faster.
const useBufferPolyfillAlternatives = !isNode;

type Base64Uint8ArrayConstructor = {
    fromBase64?: (input: string) => Uint8Array
};
type Base64Uint8Array = Uint8Array & {
    toBase64?: () => string
};

const nativeFromBase64 = useBufferPolyfillAlternatives
    ? (Uint8Array as Base64Uint8ArrayConstructor).fromBase64
    : undefined;
const hasNativeToBase64 = useBufferPolyfillAlternatives &&
    typeof (Uint8Array.prototype as Base64Uint8Array).toBase64 === 'function';

const utf8Encoder = new TextEncoder();
// Buffer never strips a BOM, so nor do we:
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

// A Buffer for the same memory, with no copying
const viewAsBuffer = (input: Uint8Array) =>
    Buffer.isBuffer(input)
        ? input
        : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

// The raw bytes behind any binary data, with no copying
export const asByteView = (input: ArrayBuffer | ArrayBufferView): Uint8Array =>
    ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);

export const encodeUtf8 = (input: string): Buffer =>
    useBufferPolyfillAlternatives
        ? viewAsBuffer(utf8Encoder.encode(input))
        : Buffer.from(input, 'utf8');

export const decodeUtf8 = (input: Uint8Array): string =>
    utf8Decoder.decode(input);

// The length of the given data in bytes (not characters) with strings measured as UTF-8
export const byteLength = (input: string | Uint8Array): number =>
    typeof input !== 'string'
        ? input.length
    : useBufferPolyfillAlternatives
        ? utf8Encoder.encode(input).length
        : Buffer.byteLength(input, 'utf8');

export const encodeBase64 = (input: Uint8Array): string =>
    hasNativeToBase64
        ? (input as Base64Uint8Array).toBase64!()
        : viewAsBuffer(input).toString('base64');

export const decodeBase64 = (input: string): Buffer => {
    if (nativeFromBase64) {
        try {
            return viewAsBuffer(nativeFromBase64.call(Uint8Array, input));
        } catch {
            // Buffer is more lenient (it accepts base64url, and skips invalid characters)
            // so we fall back to that for anything the strict native parser rejects.
        }
    }

    return Buffer.from(input, 'base64');
};

export const asBuffer = (input: Buffer | Uint8Array | string) =>
    Buffer.isBuffer(input)
        ? input
    : typeof input === "string"
        ? encodeUtf8(input)
    // Is Array:
        : Buffer.from(input);

export const bufferToStream = (buffer: Buffer): stream.Readable => {
    const outputStream = new stream.PassThrough();
    outputStream.end(buffer);
    return outputStream;
};

/**
 * Reads a stream to completion, returning all its data as a single buffer. Rejects if the
 * stream errors or is aborted.
 */
export const streamToBuffer = (input: stream.Readable) => new Promise<Buffer>((resolve, reject) => {
    const failWithAbortError = () => reject(new Error('Aborted'));

    // If the stream has already finished/aborted, resolve accordingly immediately:
    if (input.readableEnded) return resolve(Buffer.from([]));
    if (input.readableAborted) return setImmediate(failWithAbortError);

    const chunks: Buffer[] = [];
    input.on('data', (d: Buffer) => chunks.push(d));
    input.once('end', () => resolve(Buffer.concat(chunks)));
    input.once('aborted', failWithAbortError);
    input.on('error', reject);
});

export function splitBuffer(input: Buffer, splitter: string, maxParts = Infinity) {
    const parts: Buffer[] = [];

    let remainingBuffer = input;
    while (remainingBuffer.length) {
        let endOfPart = remainingBuffer.indexOf(splitter);
        if (endOfPart === -1) endOfPart = remainingBuffer.length;

        parts.push(remainingBuffer.subarray(0, endOfPart));
        remainingBuffer = remainingBuffer.subarray(endOfPart + splitter.length);

        if (parts.length === maxParts - 1) {
            parts.push(remainingBuffer);
            break;
        }
    }

    return parts;
}