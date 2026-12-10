import * as http2 from 'http2';
import type * as tls from 'tls';
import { CustomError } from '@httptoolkit/util';

import { nodeVersionSatisfies } from '../../util/node-version';
import type { Http2ConnectionProfile } from '../../util/socket-extensions';
import { awaitReady } from './await-ready';
import { startH2Exchange } from './h2-exchange';
import type { UpstreamExchange, UpstreamRequestHooks } from './upstream-exchange';

// Node 27's default flow-control windows, used on every version for consistency. Older
// defaults (64KB) throttle transfers over any real latency.
const SESSION_SETTINGS: http2.Settings = {
    enablePush: false,
    initialWindowSize: 4 * 1024 * 1024
};
const CONNECTION_WINDOW_SIZE = 32 * 1024 * 1024;

const DEFAULT_WINDOW_SIZE = 65535;
const UNLIMITED = 2 ** 32 - 1;

// Node 27 sends its own initial window size unless it's given one:
const SENDS_DEFAULT_WINDOW_SIZE = nodeVersionSatisfies('>=27');

/**
 * The settings to send to copy a client's own. Node reports every setting, not just those
 * the client sent, so we send the ones that differ from the protocol's defaults, which is
 * what clients send in practice. Windows are never smaller than the default, so that an
 * unusual client can't stall the upstream connection.
 */
function getMirroredSettings({ settings: client }: Http2ConnectionProfile): http2.Settings {
    const settings: http2.Settings & { customSettings?: Record<number, number> } = {};
    if (client.headerTableSize !== 4096) settings.headerTableSize = client.headerTableSize;
    if (client.enablePush === false) settings.enablePush = false;
    if (client.maxConcurrentStreams !== UNLIMITED) settings.maxConcurrentStreams = client.maxConcurrentStreams;

    const initialWindowSize = Math.max(client.initialWindowSize ?? 0, DEFAULT_WINDOW_SIZE);
    if (initialWindowSize !== DEFAULT_WINDOW_SIZE || SENDS_DEFAULT_WINDOW_SIZE) {
        settings.initialWindowSize = initialWindowSize;
    }

    if (client.maxFrameSize !== 16384) settings.maxFrameSize = client.maxFrameSize;
    if (client.maxHeaderListSize !== UNLIMITED) settings.maxHeaderListSize = client.maxHeaderListSize;
    if (client.enableConnectProtocol) settings.enableConnectProtocol = true;

    const { customSettings } = client as { customSettings?: Record<number, number> };
    if (customSettings && Object.keys(customSettings).length) settings.customSettings = customSettings;
    return settings;
}

/**
 * One established HTTP/2 connection, carrying as many concurrent requests as the server
 * allows, until it closes (which Node does itself on GOAWAY).
 */
export class H2Connection {

    /**
     * Start a session on a socket that negotiated HTTP/2. This resolves once the server's
     * settings arrive, since until then we don't know how many streams it will accept.
     *
     * Given a client's connection profile, the session copies its settings and window.
     */
    static async open(
        socket: tls.TLSSocket,
        origin: string,
        signal: AbortSignal,
        clientProfile?: Http2ConnectionProfile
    ): Promise<H2Connection> {
        const settings = clientProfile ? getMirroredSettings(clientProfile) : SESSION_SETTINGS;
        const connectionWindowSize = clientProfile
            ? Math.max(clientProfile.connectionWindowSize, DEFAULT_WINDOW_SIZE)
            : CONNECTION_WINDOW_SIZE;

        // Options that Node supports for clients, but its typings don't declare:
        const untypedOptions = { connectionWindowSize, strictSingleValueFields: false };
        const session = http2.connect(origin, {
            createConnection: () => socket,
            settings,
            ...untypedOptions
        });

        // With push left enabled to match the client, we still refuse anything pushed:
        if (settings.enablePush !== false) {
            session.on('stream', (pushed: http2.ClientHttp2Stream) => {
                // Closing it with this code makes the stream fail, which we expect:
                pushed.on('error', () => {});
                pushed.close(http2.constants.NGHTTP2_REFUSED_STREAM);
            });
        }

        await awaitReady(session, 'remoteSettings', signal, () => new CustomError(
            'Upstream HTTP/2 session closed before sending its settings',
            { code: 'ERR_HTTP2_INVALID_SESSION' }
        ));
        // We also set this after connect(), to handle Node versions that don't support the option:
        session.setLocalWindowSize(connectionWindowSize);
        return new H2Connection(session, socket);
    }

    private readonly activeStreams = new Set<http2.ClientHttp2Stream>();

    private constructor(
        private readonly session: http2.ClientHttp2Session,
        private readonly socket: tls.TLSSocket
    ) {
        // Session failures fail each of its streams, which report them individually:
        session.on('error', () => {});
        session.unref();
    }

    get isClosed(): boolean {
        return this.session.closed || this.session.destroyed;
    }

    get canTakeStream(): boolean {
        return !this.isClosed &&
            this.activeStreams.size < (this.session.remoteSettings.maxConcurrentStreams ?? Infinity);
    }

    send(
        headers: http2.OutgoingHttpHeaders,
        hooks: UpstreamRequestHooks,
        endStream: boolean
    ): UpstreamExchange {
        // Trailers can only be sent if we wait for them, which adds an empty DATA frame to the
        // end of the body if none arrive, so we only wait for those the client declared:
        const waitForTrailers = !endStream && headers['trailer'] !== undefined;
        const stream = this.session.request(headers, { endStream, waitForTrailers });

        this.activeStreams.add(stream);
        this.session.ref();
        stream.once('close', () => {
            this.activeStreams.delete(stream);
            if (this.activeStreams.size === 0) this.session.unref();
        });

        return startH2Exchange(stream, this.socket, hooks, waitForTrailers);
    }

    onClose(callback: () => void): void {
        this.session.once('close', callback);
    }

    destroy(): void {
        // Node ends a destroyed session's streams as if they'd completed, with nothing to
        // show otherwise, so we cancel them first:
        for (const stream of this.activeStreams) stream.close(http2.constants.NGHTTP2_CANCEL);
        this.session.destroy();
    }
}
