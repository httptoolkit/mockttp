import type * as streams from 'stream';
import type * as net from 'net';
import type * as tls from 'tls';
import type { TlsClientHelloMessage } from 'read-tls-client-hello';
import { TlsSocketMetadata } from '../types';

// We store a bunch of metadata that we directly attach to sockets, TLS
// sockets, and HTTP/2 streams to track our state over time & through tunneling:
export const InitialRemoteAddress = Symbol('initial-remote-address');
export const InitialRemotePort = Symbol('initial-port-address');
export const TlsSetupCompleted = Symbol('tls-setup-comleted');
export const LastHopEncrypted = Symbol('last-hop-encrypted');
export const LastTunnelAddress = Symbol('last-hop-address');
export const TlsMetadata = Symbol('tls-metadata');
export const ClientErrorInProgress = Symbol('client-error-in-progress');
export const SocketTimingInfo = Symbol('socket-timing-info');
export const SocketMetadata = Symbol('socket-metadata');
export const Expects100Continue = Symbol('expects-100-continue');
export const UpstreamConnectionAgents = Symbol('upstream-connection-agents');
export const TlsClientHello = Symbol('tls-client-hello');
export const ListenerTlsServers = Symbol('listener-tls-servers');

/**
 * Gets the TLS server for a certificate name (or the default certificate, if undefined).
 */
export type TlsServerLookup = (certificateName: string | undefined) => Promise<tls.Server>;
export const Http2ClientProfile = Symbol('http2-client-profile');

/** The connection-level settings an HTTP/2 client opened its connection with. */
export interface Http2ConnectionProfile {
    settings: import('http2').Settings;
    /** The client's whole connection window, including the 65535 bytes every connection starts with. */
    connectionWindowSize: number;
}

/**
 * The set of upstream agents dedicated to a single downstream connection (or
 * tunnel), keyed by upstream protocol/proxy. Attached to the connection itself so
 * that upstream connections are reused within one downstream connection but never
 * shared between separate downstream connections, and are torn down automatically.
 */
export type UpstreamConnectionAgentMap = Map<string, { destroy(): void }>;

export interface SocketMetadata {
    tags?: string[];
    [key: string]: any;
}

export interface SocketTimingData {
    initialSocket: number; // Initial raw socket time, since unix epoch

    // High-precision timestamps:
    initialSocketTimestamp: number;
    tunnelSetupTimestamp?: number; // Latest CONNECT completion, if any
    tlsConnectedTimestamp?: number; // Latest TLS handshake completion, if any
    lastRequestTimestamp?: number; // Latest request or websocket request time, if any
}

declare module 'net' {
    interface Socket {
        /**
         * Is this socket trying to send encrypted data upstream? For direct connections
         * this always matches socket.encrypted. For CONNECT-proxied connections (where
         * the initial connection could be HTTPS and the upstream connection HTTP, or
         * vice versa) all on one socket, this is the value for the final hop.
         */
        [LastHopEncrypted]?: boolean;
        /**
         * The hostname + maybe port from the inner-most tunnel request powering this
         * socket. This is the best signal for the client's real target address,
         * if provided. It's not set at all for direct (non-tunnelled) connections.
         */
        [LastTunnelAddress]?: string;

        /**
         * If there's a client error being sent, we track the corresponding packet
         * data on the socket, so that when it fires repeatedly we can combine them
         * into a single response & error event.
         */
        [ClientErrorInProgress]?: { rawPacket?: Buffer };

        /**
         * Our recordings of various timestamps, used for monitoring &
         * performance analysis later on
         */
        [SocketTimingInfo]?: SocketTimingData;

        // Set on TLSSocket, defined here for convenient access on _all_ sockets
        [TlsMetadata]?: TlsSocketMetadata;
        [InitialRemoteAddress]?: string;
        [InitialRemotePort]?: number;
        [TlsClientHello]?: TlsClientHelloMessage;

        /**
         * Arbitrary custom metadata that may be added during socket processing,
         * e.g. with the SOCKS custom-metadata auth extension.
         *
         * Currently the only metadata that is exposed is `tags`, which are
         * attached to each request on this connection with a `socket-metadata:`
         * prefix. This can be used to provide tags during SOCKS connection
         * setup that will then be visible on all 'response' event data (for
         * example) later on.
         */
        [SocketMetadata]?: SocketMetadata;

        // Upstream agents for this connection (a non-H2 request's socket). See UpstreamConnectionAgentMap.
        [UpstreamConnectionAgents]?: UpstreamConnectionAgentMap;

        /**
         * The custom TLS servers for connections on an extra port, using a custom CA config.
         * If unset, the main TLS configuration is used.
         */
        [ListenerTlsServers]?: TlsServerLookup;
    }
}

declare module 'tls' {
    interface TLSSocket {
        /**
         * Have we seen evidence that the client has completed & trusts the connection?
         * If set, we know that errors are client errors, not TLS setup/trust issues.
         */
        [TlsSetupCompleted]?: boolean;

        /**
         * Extra metadata attached to a TLS socket, taken from the client hello and
         * preceeding tunneling steps.
         */
        [TlsMetadata]?: TlsSocketMetadata;

        /**
         * We cache this extra metadata during the initial TLS setup on these separate
         * properties, because it can be cleared & lost from the socket in some
         * TLS error scenarios.
         */
        [InitialRemoteAddress]?: string;
        [InitialRemotePort]?: number;

        [TlsClientHello]?: TlsClientHelloMessage;
    }
}

declare module 'http' {
    interface Server {
        requireHostHeader?: boolean;
    }

    interface IncomingMessage {
        [Expects100Continue]?: true;
    }
}


declare module 'http2' {
    interface Http2ServerRequest {
        [Expects100Continue]?: true;
    }

    interface Http2Session {
        // session.socket is cleared before error handling kicks in. That's annoying,
        // so we manually preserve the socket elsewhere to work around it.
        initialSocket?: net.Socket;

        // Upstream agents for this session (the connection for all its H2 requests).
        [UpstreamConnectionAgents]?: UpstreamConnectionAgentMap;

        [TlsClientHello]?: TlsClientHelloMessage;
        [Http2ClientProfile]?: Http2ConnectionProfile;
    }

    interface ServerHttp2Stream {
        // Treated the same as net.Socket, when we unwrap them in our combo server:
        [LastHopEncrypted]?: boolean;
        [LastTunnelAddress]?: string;
        [SocketTimingInfo]?: SocketTimingData;
        [SocketMetadata]?: SocketMetadata;

        // Upstream agents owned by this H2 CONNECT tunnel stream (plaintext requests within it).
        [UpstreamConnectionAgents]?: UpstreamConnectionAgentMap;

        [TlsClientHello]?: TlsClientHelloMessage;
    }
}

export type SocketIsh<MinProps extends keyof net.Socket & keyof tls.TLSSocket> =
    streams.Duplex &
    Partial<Pick<net.Socket, MinProps>> &
    Partial<Pick<tls.TLSSocket, MinProps>>;
