// Bundles the compiled PAC worker, its dependencies & QuickJS's (compressed) wasm into a single
// script, exported as a string. The worker is then started from that string, so it works even when
// Mockttp itself is bundled (where separate worker & wasm files would not be available).

const path = require('path');
const os = require('os');
const fs = require('fs/promises');
const zlib = require('zlib');
const webpack = require('webpack');

const RULES_DIR = path.join(__dirname, '..', 'dist', 'rules');

async function buildPacWorker() {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mockttp-pac-worker-'));

    try {
        const stats = await new Promise((resolve, reject) => webpack({
            entry: path.join(RULES_DIR, 'pac-worker.js'),
            target: 'node',
            mode: 'production',
            devtool: false,
            output: { path: outputDir, filename: 'pac-worker.js' },
            optimization: { splitChunks: false },
            // Our tsconfig maps some modules to type declarations, which bundling must ignore:
            resolve: { tsconfig: false },
            plugins: [new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 })],
            module: {
                rules: [{
                    test: /quickjs\.wasm$/,
                    type: 'asset/inline',
                    // Brotli-compressed, as this is ~40% of the size of the raw wasm:
                    generator: {
                        dataUrl: (content) => zlib.brotliCompressSync(content, {
                            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 }
                        }).toString('base64')
                    }
                }]
            }
        }, (error, stats) => error ? reject(error) : resolve(stats)));

        if (stats.hasErrors()) {
            throw new Error(stats.toString({ all: false, errors: true }));
        }

        const source = await fs.readFile(path.join(outputDir, 'pac-worker.js'), 'utf8');
        await fs.writeFile(path.join(RULES_DIR, 'pac-worker-source.js'),
            '"use strict";\n' +
            'Object.defineProperty(exports, "__esModule", { value: true });\n' +
            `exports.PAC_WORKER_SOURCE = ${JSON.stringify(source)};\n`
        );
    } finally {
        await fs.rm(outputDir, { recursive: true, force: true });
    }
}

buildPacWorker().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
