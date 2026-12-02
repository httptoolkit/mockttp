import { Buffer } from 'buffer';
import { gzipSync } from 'zlib';

import { serializeBuffer } from "../src/serialization/serialization";
import {
    deserializeBodyReader,
    withDeserializedCallbackBuffers,
    withSerializedCallbackBuffers
} from "../src/serialization/body-serialization";
import { expect } from "./test-utils";

describe("Body serialization", () => {

    it("reads an empty decoded gzip body as empty text", async () => {
        const body = deserializeBodyReader(
            serializeBuffer(gzipSync('')),
            '',
            undefined,
            { 'content-encoding': 'gzip' }
        );

        expect(await body.getText()).to.equal('');
    });

    it("reads the original body when GraphQL returns a null decoded body", async () => {
        const body = deserializeBodyReader(
            serializeBuffer(Buffer.from('plain text')),
            null,
            undefined,
            {}
        );

        expect(await body.getText()).to.equal('plain text');
    });

    type SerializableInput = Parameters<typeof withSerializedCallbackBuffers>[0];

    // The inputs are typed loosely, since untyped callers pass more than the types allow, and
    // the serialized output is cast because its declared type doesn't cover rawBody.
    const roundTrip = (input: { body?: unknown, rawBody?: unknown }) =>
        withDeserializedCallbackBuffers<{ body?: Buffer, rawBody?: Buffer }>(
            withSerializedCallbackBuffers(input as SerializableInput) as { body?: string, rawBody?: string }
        );

    it("serializes string, buffer, byte array & ArrayBuffer bodies", () => {
        const bytes = new Uint8Array([104, 105]);

        for (const body of ['hi', Buffer.from('hi'), bytes, bytes.buffer]) {
            expect(roundTrip({ body }).body!.toString('utf8')).to.equal('hi');
        }
    });

    it("serializes the underlying bytes of wider typed arrays", () => {
        const body = new Uint16Array(new Uint8Array([0x34, 0x12, 0x78, 0x56]).buffer);
        expect(roundTrip({ body }).body!.toString('hex')).to.equal('34127856');
    });

    it("serializes raw bodies given as buffers, byte arrays, or (if untyped) strings", () => {
        for (const rawBody of [Buffer.from('hi'), new Uint8Array([104, 105]), 'hi']) {
            expect(roundTrip({ rawBody }).rawBody!.toString('utf8')).to.equal('hi');
        }
    });

    it("leaves missing bodies undefined", () => {
        expect(roundTrip({})).to.deep.equal({ body: undefined, rawBody: undefined });
    });

    it("passes through data that untyped callers have already base64 encoded", () => {
        const preEncoded: unknown = 'aGk=';
        expect(serializeBuffer(preEncoded as Buffer)).to.equal('aGk=');
        expect(serializeBuffer(Buffer.from('hi'))).to.equal('aGk=');
    });

});
