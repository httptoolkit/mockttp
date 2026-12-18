// Inlined as base64-encoded brotli-compressed data when bundling the PAC worker:
declare module 'quickjs-wasi/quickjs.wasm' {
    const wasmBrotliBase64: string;
    export default wasmBrotliBase64;
}

// ESM-only with types that our module resolution can't load, so we declare the parts we use here:
declare module 'quickjs-wasi' {
    export class JSValueHandle {
        readonly isString: boolean;
        readonly typeof: string;
        toString(): string;
        getProp(name: string): JSValueHandle;
        setProp(name: string, value: JSValueHandle): void;
        dispose(): void;
    }

    export const Intrinsics: {
        readonly DATE: number;
        readonly EVAL: number;
        readonly REGEXP: number;
    };

    export class QuickJS {
        static create(options: {
            wasm: WebAssembly.Module | BufferSource,
            memoryLimit?: number,
            maxStackSize?: number,
            intrinsics?: number,
            interruptHandler?: () => boolean
        }): Promise<QuickJS>;

        readonly global: JSValueHandle;
        readonly null: JSValueHandle;
        readonly undefined: JSValueHandle;

        evalCode(code: string, filename?: string): JSValueHandle;
        callFunction(fn: JSValueHandle, thisVal: JSValueHandle, ...args: JSValueHandle[]): JSValueHandle;
        newString(value: string): JSValueHandle;
        newFunction(name: string, fn: (...args: JSValueHandle[]) => JSValueHandle): JSValueHandle;
        dispose(): void;
    }
}
