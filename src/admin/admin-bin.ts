#!/usr/bin/env node
import * as childProcess from 'child_process';
import * as Mockttp from '../main';

const USAGE = 'Usage: mockttp [-d] [-p 45454] [--allow-origin <origin>]... -c <test command>';

handleArgs(process.argv).catch((e) => {
    console.error(e);
    process.exit(1);
});

async function handleArgs(args: string[]) {
    let debug = false;
    let port = undefined;
    const allowedOrigins: string[] = [];

    const remainingArgs = args.slice(2);
    let nextArg = remainingArgs.shift();
    while (nextArg) {
        if (nextArg === '-c') {
            await runCommandWithServer(remainingArgs.join(' '), { debug, port, allowedOrigins });
            return;
        } else if (nextArg === '-d') {
            debug = true;
        } else if (nextArg === '-p') {
            port = parseInt(remainingArgs.shift()!, 10);
            if (Object.is(port, NaN)) break;
        } else if (nextArg === '--allow-origin') {
            const origin = remainingArgs.shift();
            if (!origin) break;
            allowedOrigins.push(origin);
        } else {
            break;
        }

        nextArg = remainingArgs.shift();
    }

    console.log(USAGE);
    process.exit(1);
}

async function runCommandWithServer(command: string, options: {
    debug: boolean,
    port: number | undefined,
    allowedOrigins: string[]
}) {
    const { debug, port, allowedOrigins } = options;
    const server = Mockttp.getAdminServer({
        debug,
        // Listed origins are the only ones allowed (requests without an origin are rejected too):
        corsOptions: allowedOrigins.includes('*')
            ? { origin: true }
        : allowedOrigins.length
            ? { origin: allowedOrigins, strict: true }
        : undefined
    });
    await server.start(port);

    let realProcess = childProcess.spawn(command, [], {
        shell: true,
        stdio: 'inherit'
    });

    realProcess.on('error', (error) => {
        server.stop().then(function () {
            console.error(error);
            process.exit(1);
        });
    });

    realProcess.on('exit', (code, signal) => {
        server.stop().then(function () {
            if (code == null) {
                console.error('Executed process exited due to signal: ' + signal);
                process.exit(1);
            } else {
                process.exit(code);
            }
        });
    });
}