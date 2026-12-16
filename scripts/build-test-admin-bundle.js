// Bundles the built admin server into a single file, as downstream consumers (like HTTP Toolkit)
// do, so that the browser tests run against a bundled Mockttp. Requires a build first.

const path = require('path');
const webpack = require('webpack');

const ROOT_DIR = path.join(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT_DIR, 'node_modules', '.cache', 'mockttp-test-admin');

webpack({
    entry: path.join(ROOT_DIR, 'dist', 'admin', 'admin-bin.js'),
    target: 'node',
    mode: 'none',
    devtool: false,
    node: false,
    output: { path: OUTPUT_DIR, filename: 'admin-bin.js' },
    // Our tsconfig maps some modules to type declarations, which bundling must ignore:
    resolve: { tsconfig: false },
    externals: ['tls-impersonate'], // Native module
    plugins: [
        new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 }),
        // Optional dependencies of ws:
        new webpack.IgnorePlugin({ resourceRegExp: /^(bufferutil|utf-8-validate)$/ })
    ]
}, (error, stats) => {
    if (error || stats.hasErrors() || stats.hasWarnings()) {
        console.error(error ?? stats.toString({ all: false, errors: true, warnings: true }));
        process.exitCode = 1;
    }
});
