import { Buffer } from 'buffer';

import {
    asByteView,
    byteLength,
    decodeBase64,
    decodeUtf8,
    encodeBase64,
    encodeUtf8
} from "../src/util/buffer-utils";
import { expect } from "./test-utils";

// These must behave identically in Node (using Buffer) and in browsers (using native platform
// APIs where available) so every expectation here is the result that Node's Buffer gives.
describe("Buffer utils", () => {

    const MIXED_TEXT = 'h\u00e9llo w\u00f6rld \u2014 \u65e5\u672c\u8a9e \ud83c\udf89';
    const MIXED_TEXT_HEX = '68c3a96c6c6f2077c3b6726c6420e2809420e697a5e69cace8aa9e20f09f8e89';

    describe("encodeUtf8", () => {

        it("encodes text as a buffer", () => {
            const result = encodeUtf8(MIXED_TEXT);
            expect(Buffer.isBuffer(result)).to.equal(true);
            expect(result.toString('hex')).to.equal(MIXED_TEXT_HEX);
        });

        it("encodes an empty string as an empty buffer", () => {
            const result = encodeUtf8('');
            expect(Buffer.isBuffer(result)).to.equal(true);
            expect(result.length).to.equal(0);
        });

        it("replaces lone surrogates", () => {
            expect(encodeUtf8('a\udfffb\ud83c').toString('hex')).to.equal('61efbfbd62efbfbd');
        });

    });

    describe("decodeUtf8", () => {

        it("decodes buffers & plain byte arrays", () => {
            expect(decodeUtf8(Buffer.from(MIXED_TEXT_HEX, 'hex'))).to.equal(MIXED_TEXT);
            expect(decodeUtf8(new Uint8Array(Buffer.from(MIXED_TEXT_HEX, 'hex')))).to.equal(MIXED_TEXT);
        });

        it("decodes only the viewed part of the underlying memory", () => {
            const bytes = new Uint8Array(Buffer.from('abcdef', 'utf8')).subarray(2, 4);
            expect(decodeUtf8(bytes)).to.equal('cd');
        });

        it("preserves a byte order mark", () => {
            expect(decodeUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))).to.equal('\ufeffA');
        });

        it("replaces invalid sequences exactly as Node does", () => {
            expect(decodeUtf8(new Uint8Array([0x80, 0xbf, 0xb8, 0xe8, 0x80])))
                .to.equal('\ufffd\ufffd\ufffd\ufffd');
            expect(decodeUtf8(new Uint8Array([0x41, 0xf0, 0x9f, 0x42])))
                .to.equal('A\ufffdB');
        });

    });

    describe("asByteView", () => {

        it("views the bytes of an ArrayBuffer", () => {
            const bytes = new Uint8Array([1, 2, 3]);
            expect(Array.from(asByteView(bytes.buffer))).to.deep.equal([1, 2, 3]);
        });

        it("views a byte array without copying it", () => {
            const bytes = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);
            const view = asByteView(bytes);
            expect(Array.from(view)).to.deep.equal([2, 3]);
            expect(view.buffer).to.equal(bytes.buffer);
        });

        it("views the underlying bytes of wider typed arrays, not their elements", () => {
            const bytes = new Uint8Array([0x34, 0x12, 0x78, 0x56, 0xbc, 0x9a]);
            const words = new Uint16Array(bytes.buffer, 2, 2);
            expect(Array.from(asByteView(words))).to.deep.equal([0x78, 0x56, 0xbc, 0x9a]);
        });

    });

    describe("byteLength", () => {

        it("measures strings as UTF-8", () => {
            expect(byteLength('')).to.equal(0);
            expect(byteLength('abc')).to.equal(3);
            expect(byteLength(MIXED_TEXT)).to.equal(MIXED_TEXT_HEX.length / 2);
            expect(byteLength('a\udfffb\ud83c')).to.equal(8);
        });

        it("measures binary data directly", () => {
            expect(byteLength(Buffer.from('h\u00e9llo', 'utf8'))).to.equal(6);
            expect(byteLength(new Uint8Array(4).subarray(1, 3))).to.equal(2);
        });

    });

    describe("encodeBase64", () => {

        it("encodes buffers & plain byte arrays, with padding", () => {
            expect(encodeBase64(Buffer.from('ab', 'utf8'))).to.equal('YWI=');
            expect(encodeBase64(new Uint8Array([0xfb, 0xff, 0xfe]))).to.equal('+//+');
            expect(encodeBase64(new Uint8Array([]))).to.equal('');
        });

        it("encodes only the viewed part of the underlying memory", () => {
            const bytes = new Uint8Array(Buffer.from('abcdef', 'utf8')).subarray(2, 4);
            expect(encodeBase64(bytes)).to.equal('Y2Q=');
        });

    });

    describe("decodeBase64", () => {

        it("decodes to a buffer", () => {
            const result = decodeBase64('+//+');
            expect(Buffer.isBuffer(result)).to.equal(true);
            expect(result.toString('hex')).to.equal('fbfffe');
        });

        it("decodes an empty string as an empty buffer", () => {
            const result = decodeBase64('');
            expect(Buffer.isBuffer(result)).to.equal(true);
            expect(result.length).to.equal(0);
        });

        it("accepts unpadded, URL-safe & otherwise messy input, as Buffer does", () => {
            expect(decodeBase64('YWI').toString('utf8')).to.equal('ab');
            expect(decodeBase64('-__-').toString('hex')).to.equal('fbfffe');
            expect(decodeBase64('YW Jj\n').toString('utf8')).to.equal('abc');
            expect(decodeBase64('YW*Jj').toString('utf8')).to.equal('abc');
        });

        it("round trips binary data of every length", () => {
            for (let length = 0; length < 70; length++) {
                const bytes = new Uint8Array(length).map((_v, i) => (i * 37 + length) % 256);
                const decoded = decodeBase64(encodeBase64(bytes));
                expect(Array.from(decoded)).to.deep.equal(Array.from(bytes));
            }
        });

    });

});
