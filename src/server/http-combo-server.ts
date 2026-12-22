import _ from 'lodash';
import { Writable } from 'stream';
import * as net from 'net';
import * as tls from 'tls';
import * as http from 'http';
import * as http2 from 'http2';

const now = () => performance.now();
import { makeDestroyable, DestroyableServer } from 'destroyable-server';
import * as httpolyglot from '@httptoolkit/httpolyglot';
import { CustomError, delay, MaybePromise, unreachableCheck } from '@httptoolkit/util';
import {
    calculateJa3,
    calculateJa4,
    getExtensionData,
    NonTlsError,
    readTlsClientHello
} from 'read-tls-client-hello';
import { URLPattern } from "urlpattern-polyfill";

import { Destination, TlsHandshakeFailure } from '../types';
import { CAOptions, GeneratedCertificate, getCA } from '../util/certificates';
import { LruCache } from '../util/lru-cache';
import { shouldPassThrough } from '../util/server-utils';
import { formatHostAndPort, getDestination, splitHostAndPortLeniently } from '../util/url';
import { nodeVersionSatisfies } from '../util/node-version';
import {
    getParentSocket,
    buildSocketTimingInfo,
    buildTlsSocketEventData,
    resetOrDestroy
} from '../util/socket-util';
import {
    SocketIsh,
    InitialRemoteAddress,
    InitialRemotePort,
    SocketTimingInfo,
    ListenerTlsServer,
    LastTunnelAddress,
    LastHopEncrypted,
    TlsMetadata,
    TlsClientHello,
    Http2ClientProfile,
    TlsSetupCompleted,
    SocketMetadata,
    Expects100Continue,
} from '../util/socket-extensions';
import { MockttpHttpsOptions } from '../mockttp';
import { buildSocksServer, SocksServerOptions, SocksTcpAddress } from './socks-server';
import { getSocketMetadataFromProxyAuth } from '../util/socket-metadata';
import { getCauseFromError } from '../util/tls-error-cause';

// Hardcore monkey-patching: force TLSSocket to link servername & remoteAddress to
// sockets as soon as they're available, without waiting for the handshake to fully
// complete, so we can easily access them if the handshake fails.
const originalSocketInit = (<any>tls.TLSSocket.prototype)._init;
(<any>tls.TLSSocket.prototype)._init = function () {
    originalSocketInit.apply(this, arguments);

    const tlsSocket: tls.TLSSocket = this;
    const { _handle } = tlsSocket;
    if (!_handle) return;

    const loadSNI = _handle.oncertcb;
    _handle.oncertcb = function (info: any) {
        tlsSocket.servername = info.servername;
        tlsSocket[InitialRemoteAddress] = tlsSocket.remoteAddress || // Normal case
            tlsSocket._parent?.remoteAddress || // For early failing sockets
            tlsSocket._handle?._parentWrap?.stream?.remoteAddress; // For HTTP/2 CONNECT
        tlsSocket[InitialRemotePort] = tlsSocket.remotePort ||
            tlsSocket._parent?.remotePort ||
            tlsSocket._handle?._parentWrap?.stream?.remotePort;

        // Work around Node bug when sockets are destroyed:
        if (!tlsSocket._handle) {
            tlsSocket.destroy();
            return;
        }

        return loadSNI?.apply(this, arguments as any);
    };
};

// Takes an established TLS socket, calls the error listener if it's silently closed
function ifTlsDropped(socket: tls.TLSSocket, errorCallback: () => void) {
    new Promise((resolve, reject) => {
        // If you send data, you trust the TLS connection
        socket.once('data', resolve);

        // If you silently close it very quicky, you probably don't trust us
        socket.once('error', reject);
        socket.once('close', reject);
        socket.once('end', reject);

        // Some clients open later-unused TLS connections for connection pools, preconnect, etc.
        // Even if these are shut later on, that doesn't mean they're are rejected connections.
        // To differentiate the two cases, we consider connections OK after waiting 10x longer
        // than the initial TLS handshake for an unhappy disconnection.
        const timing = socket[SocketTimingInfo];
        const tlsSetupDuration = timing
            ? timing.tlsConnectedTimestamp! - (timing.tunnelSetupTimestamp! || timing.initialSocketTimestamp)
            : 0;
        const maxTlsRejectionTime = !Object.is(tlsSetupDuration, NaN)
            ? Math.max(tlsSetupDuration * 10, 100) // Ensure a sensible minimum
            : 2000;

        delay(maxTlsRejectionTime).then(resolve);
    })
    .then(() => {
        // Mark the socket as having completed TLS setup - this ensures that future
        // errors fire as client errors, not TLS setup errors.
        socket[TlsSetupCompleted] = true;
    })
    .catch(() => {
        // If TLS setup was confirmed in any way, we know we don't have a TLS error.
        if (socket[TlsSetupCompleted]) return;

        // To get here, the socket must have connected & done the TLS handshake, but then
        // closed/ended without ever sending any data. We can fairly confidently assume
        // in that case that it's rejected our certificate.
        errorCallback();
    });
}

function buildTlsError(
    socket: tls.TLSSocket,
    cause: TlsHandshakeFailure['failureCause']
): TlsHandshakeFailure {
    const eventData = buildTlsSocketEventData(socket) as TlsHandshakeFailure;

    eventData.failureCause = cause;
    eventData.timingEvents.failureTimestamp = now();

    return eventData;
}

export interface ComboServerOptions {
    debug: boolean;
    https: MockttpHttpsOptions | undefined;
    http2: boolean | 'fallback';
    socks: boolean | SocksServerOptions;
    passthroughUnknownProtocols: boolean;
    keyLogStream: Writable | undefined,

    requestListener: (req: http.IncomingMessage, res: http.ServerResponse) => void;
    tlsClientErrorListener: (socket: tls.TLSSocket, req: TlsHandshakeFailure) => void;
    tlsPassthroughListener: (socket: net.Socket, hostname: string, port?: number) => void;
    rawPassthroughListener: (socket: net.Socket, hostname: string, port?: number) => void;
};

export type ComboServer = DestroyableServer<net.Server> & {
    /**
     * Create an additional (not yet listening) server, which hands all its connections to
     * this server. If a CA is provided, it's used for TLS on these connections (including
     * within tunnels) and all other HTTPS settings are shared with the main configuration.
     */
    createListener(caOptions?: CAOptions): Promise<DestroyableServer<net.Server>>;
};

// The low-level server that handles all the sockets & TLS. The server will correctly call the
// given handler for both HTTP & HTTPS direct connections, or connections when used as an
// either HTTP or HTTPS proxy, all on the same port.
export async function createComboServer(options: ComboServerOptions): Promise<ComboServer> {
    let server: net.Server;
    let socksServer: net.Server | undefined = undefined;
    let unknownProtocolServer: net.Server | undefined = undefined;

    // Httpolyglot passes all TLS sockets here. We analyze the hello, and then hand the socket
    // to the TLS server for its CA, which reports its events back through this server.
    const tlsDispatcher = new tls.Server();
    tlsDispatcher.removeAllListeners('connection');
    const analyzeTls = buildTlsAnalyzer(
        options.https?.tlsPassthrough,
        options.https?.tlsInterceptOnly,
        options.tlsPassthroughListener
    );

    // Clients send no SNI for IP addresses, so connections tunnelled to an IP get a server whose
    // default certificate is for that IP:
    const ipTlsServers = new WeakMap<tls.Server, (ip: string) => Promise<tls.Server>>();

    const getUnnamedTunnelIp = (socket: net.Socket) => {
        // Only for parsed hellos without SNI, as anything else uses SNI or will fail anyway:
        if (!socket[TlsMetadata] || socket[TlsMetadata].sniHostname || !socket[LastTunnelAddress]) {
            return undefined;
        }

        try {
            const { hostname } = getDestination('https', socket[LastTunnelAddress]);
            return net.isIP(hostname) ? hostname : undefined;
        } catch {
            return undefined; // Unparseable tunnel addresses get the default certificate
        }
    };

    const createTlsServer = async (httpsOptions: MockttpHttpsOptions) => {
        const ca = await getCA(httpsOptions);
        const defaultCert = await ca.generateCertificate(httpsOptions.defaultDomain ?? 'localhost');

        const serverProtocolPreferences = options.http2 === true
            ? ['h2', 'http/1.1', 'http 1.1'] // 'http 1.1' is non-standard, but used by https-proxy-agent
                : options.http2 === 'fallback'
            ? ['http/1.1', 'http 1.1', 'h2']
                : options.http2 === false
            ? ['http/1.1', 'http 1.1']
                : unreachableCheck(options.http2);

        const ALPNOption: tls.TlsOptions = nodeVersionSatisfies('>=20.4.0')
            ? {
                // In modern Node (20+), ALPNProtocols will reject unknown protocols. To allow those (so we can
                // at least read the request, and hopefully handle HTTP-like cases - not uncommon) we use the new
                // ALPNCallback feature instead, which lets us dynamically accept unrecognized protocols:
                ALPNCallback: ({ protocols: clientProtocols }) => {
                    const preferredProtocol = serverProtocolPreferences.find(p => clientProtocols.includes(p));

                    // Wherever possible, we tell the client to use our preferred protocol
                    if (preferredProtocol) return preferredProtocol;

                    // If the client only offers protocols that we don't understand, shrug and accept:
                    else return clientProtocols[0];
                }
            } : {
                // In Node versions without ALPNCallback, we just set preferences directly:
                ALPNProtocols: serverProtocolPreferences
            }

        // Cache secure contexts by domain with expiry tracking, with 1h buffer
        const CERT_EXPIRY_BUFFER_MS = 60 * 60 * 1000;
        const PENDING_CERT_TIMEOUT_MS = 2 * 1000;
        type SecureContextEntry = { context: MaybePromise<tls.SecureContext>, refreshAt: number };
        const secureContextCache = new LruCache<string, SecureContextEntry>(1000);

        const getSecureContext = (domain: string): MaybePromise<tls.SecureContext> => {
            const cached = secureContextCache.get(domain);
            if (cached && cached.refreshAt > Date.now()) return cached.context;

            const entry: SecureContextEntry = {
                refreshAt: Date.now() + PENDING_CERT_TIMEOUT_MS,
                context: ca.generateCertificate(domain).then((generatedCert) => {
                    const context = tls.createSecureContext({
                        key: generatedCert.key,
                        cert: generatedCert.cert,
                        ca: generatedCert.ca
                    });

                    if (secureContextCache.get(domain) === entry) {
                        secureContextCache.set(domain, {
                            context,
                            refreshAt: generatedCert.expiresAt.getTime() - CERT_EXPIRY_BUFFER_MS
                        });
                    }
                    return context;
                }, (error) => {
                    // Don't cache failures, so later handshakes can retry immediately
                    if (secureContextCache.get(domain) === entry) secureContextCache.delete(domain);
                    throw error;
                })
            };

            secureContextCache.set(domain, entry);
            return entry.context;
        };

        const buildTlsServer = (defaultCert: GeneratedCertificate) => {
            const tlsServer = tls.createServer({
                key: defaultCert.key,
                cert: defaultCert.cert,
                ca: [defaultCert.ca],
                ...ALPNOption,
                ...(httpsOptions.tlsServerOptions || {}),
                SNICallback: (domain: string, cb: Function) => {
                    if (options.debug) console.log(`Generating certificate for ${domain}`);

                    const result = getSecureContext(domain);

                    if (result instanceof Promise) {
                        result.then((context) => cb(null, context), (error) => {
                            console.error('Cert generation error', error);
                            cb(error);
                        });
                    } else {
                        cb(null, result);
                    }
                }
            });

            if (options.keyLogStream) {
                tlsServer.on('keylog', (line: string) => {
                    options.keyLogStream?.write(line);
                });
            }

            tlsServer.on('secureConnection', (socket: tls.TLSSocket) => {
                tlsDispatcher.emit('secureConnection', socket);
            });
            tlsServer.on('tlsClientError', (error: Error, socket: tls.TLSSocket) => {
                tlsDispatcher.emit('tlsClientError', error, socket);
            });

            return tlsServer;
        };

        const tlsServer = buildTlsServer(defaultCert);

        type IpServerEntry = { server: Promise<tls.Server>, refreshAt: number };
        const serversByIp = new LruCache<string, IpServerEntry>(100);
        ipTlsServers.set(tlsServer, (ip: string) => {
            const cached = serversByIp.get(ip);
            if (cached && cached.refreshAt > Date.now()) return cached.server;

            const entry: IpServerEntry = {
                refreshAt: Date.now() + PENDING_CERT_TIMEOUT_MS,
                server: ca.generateCertificate(ip).then((generatedCert) => {
                    entry.refreshAt = generatedCert.expiresAt.getTime() - CERT_EXPIRY_BUFFER_MS;
                    return buildTlsServer(generatedCert);
                }, (error) => {
                    // Don't cache failures, so later connections can retry immediately
                    if (serversByIp.get(ip) === entry) serversByIp.delete(ip);
                    throw error;
                })
            };
            serversByIp.set(ip, entry);
            return entry.server;
        });

        return tlsServer;
    };

    const defaultTlsServer = options.https
        ? await createTlsServer(options.https)
        : undefined;

    tlsDispatcher.on('connection', async (socket: net.Socket) => {
        const caTlsServer = socket[ListenerTlsServer] ?? defaultTlsServer;
        if (!caTlsServer) {
            socket.destroy(); // No HTTPS configured for this connection
            return;
        }

        const passedThrough = await analyzeTls(socket);
        if (passedThrough) return;

        const tunnelIp = getUnnamedTunnelIp(socket);
        if (tunnelIp) {
            try {
                const ipTlsServer = await ipTlsServers.get(caTlsServer)!(tunnelIp);
                ipTlsServer.emit('connection', socket);
            } catch (e) {
                console.error('Cert generation error', e);
                socket.destroy();
            }
        } else {
            caTlsServer.emit('connection', socket);
        }
    });

    if (options.socks) {
        socksServer = buildSocksServer(options.socks === true ? {} : options.socks);
        socksServer.on('socks-tcp-connect', (socket: net.Socket, address: SocksTcpAddress) => {
            const addressString = formatHostAndPort(
                address.type === 'hostname' ? address.hostname : address.ip,
                address.port
            );

            if (options.debug) console.log(`Proxying SOCKS TCP connection to ${addressString}`);

            socket[SocketTimingInfo]!.tunnelSetupTimestamp = now();
            socket[LastTunnelAddress] = addressString;

            // Put the socket back into the server, so we can handle the data within:
            server.emit('connection', socket);
        });
    }

    if (options.passthroughUnknownProtocols) {
        unknownProtocolServer = net.createServer((socket) => {
            const tunnelAddress = socket[LastTunnelAddress];

            try {
                let error: Error | undefined;
                if (!tunnelAddress) {
                    error = new CustomError('Unknown protocol without destination', {
                        code: 'UNKNOWN_PROTOCOL_NO_DESTINATION'
                    });
                } else if (!splitHostAndPortLeniently(tunnelAddress)[1]) {
                    // Both CONNECT & SOCKS require a port, so this shouldn't happen
                    error = new CustomError('Unknown protocol without destination port', {
                        code: 'UNKNOWN_PROTOCOL_NO_DESTINATION_PORT'
                    });
                }

                if (error) {
                    // Attach what data we have for debugging later:
                    (error as any).rawPacket = socket.read();
                    server.emit('clientError', error, socket);
                    return;
                }

                const { hostname, port } = getDestination('unknown', tunnelAddress!); // Has port, so no protocol required
                options.rawPassthroughListener(socket, hostname, port);
            } catch (e) {
                console.error('Unknown protocol server error', e);
                resetOrDestroy(socket);
            }
        });
    }

    server = httpolyglot.createServer({
        tls: tlsDispatcher,
        socks: socksServer,
        unknownProtocol: unknownProtocolServer,
        http: {
            // In Node v20, this option was added, rejecting all requests with no host
            // header. While that's good, in our case, we want to handle the garbage
            // requests too, so we disable it:
            requireHostHeader: false
        },
        http2: {
            // In Node v24.15+ this option was added to allow duplicate single-value headers
            // to be received rather than rejected during parsing. This matches HTTP/1 and
            // avoids dropping parseable mildly invalid cases.
            strictSingleValueFields: false,
            // Safari sends this, and Node only reports custom settings that are listed here:
            remoteCustomSettings: [9]
        } as http2.ServerOptions
    }, options.requestListener);

    // Disable auto 417 on unknown expect, and map this back to normal request
    // behaviour instead. (Only fires on the HTTP/1 subserver.)
    server.on('checkExpectation', (req, res) => options.requestListener(req, res));

    // Handle Expect: 100-continue ourselves, disabling Node's auto-reply. Fires on
    // both HTTP/1 and HTTP/2 subservers — httpolyglot proxies the listener to both.
    server.on('checkContinue', (
        req: http.IncomingMessage | http2.Http2ServerRequest,
        res: http.ServerResponse | http2.Http2ServerResponse
    ) => {
        req[Expects100Continue] = true;
        options.requestListener(req as http.IncomingMessage, res as http.ServerResponse);
    });

    server.on('connection', (socket: net.Socket | http2.ServerHttp2Stream) => {
        socket[SocketTimingInfo] ||= buildSocketTimingInfo();

        // All sockets are initially marked as using unencrypted upstream connections,
        // if not set elsewhere (TLS) or downgraded by intended hop (CONNECT):
        socket[LastHopEncrypted] ||= false;

        // For actual sockets, set NODELAY to avoid any buffering whilst streaming. This is
        // off by default in Node HTTP, but likely to be enabled soon & is default in curl.
        if ('setNoDelay' in socket) socket.setNoDelay(true);
    });

    server.on('secureConnection', (socket: tls.TLSSocket) => {
        const parentSocket = getParentSocket(socket);
        if (parentSocket) {
            // Sometimes wrapper TLS sockets created by the HTTP/2 server don't include the
            // underlying socket details, so it's better to make sure we copy them up.
            inheritSocketDetails(parentSocket, socket);
            // With TLS metadata, we only propagate directly from parent sockets, not through
            // CONNECT etc - we only want it if the final hop is TLS, previous values don't matter.
            socket[TlsMetadata] ??= parentSocket[TlsMetadata];
            socket[TlsClientHello] ??= parentSocket[TlsClientHello];
        } else if (!socket[SocketTimingInfo]) {
            socket[SocketTimingInfo] = buildSocketTimingInfo();
        }

        socket[SocketTimingInfo]!.tlsConnectedTimestamp = now();

        socket[LastHopEncrypted] = true;
        ifTlsDropped(socket, () => {
            options.tlsClientErrorListener(socket, buildTlsError(socket, 'closed'));
        });
    });

    // Mark HTTP/2 sockets as set up once we receive a first settings frame. This always
    // happens immediately after the connection preface, as long as the connection is OK.
    server!.on('session', (session) => {
        // Cleartext HTTP/2 wraps its socket in a JSStreamSocket, which has no details of its own. Node only
        // exposes it through a proxy that blocks setting these, so we find it via its internal symbol:
        const sessionSocketSymbol = Object.getOwnPropertySymbols(session)
            .find((symbol) => symbol.description === 'socket');
        const sessionSocket: unknown = sessionSocketSymbol && Reflect.get(session, sessionSocketSymbol);
        if (
            sessionSocket instanceof net.Socket &&
            sessionSocket.constructor.name === 'JSStreamSocket' &&
            sessionSocket.stream
        ) {
            inheritSocketDetails(sessionSocket.stream, sessionSocket);
        }

        // Clients send their settings and connection window before their first request. We
        // prepend this, so it's in place before the request is handled:
        session.prependOnceListener('stream', () => {
            session[Http2ClientProfile] = {
                settings: session.remoteSettings,
                connectionWindowSize: session.state.remoteWindowSize ?? 65535
            };
        });

        session.once('remoteSettings', () => {
            (session.socket as tls.TLSSocket)[TlsSetupCompleted] = true;
            session[TlsClientHello] ??= session.initialSocket?.[TlsClientHello];
        });
    });

    server.on('tlsClientError', (error: Error, socket: tls.TLSSocket) => {
        options.tlsClientErrorListener(socket, buildTlsError(socket, getCauseFromError(error)));
    });

    // If the server receives a HTTP/HTTPS CONNECT request, Pretend to tunnel, then just re-handle:
    server.addListener('connect', function (
        req: http.IncomingMessage | http2.Http2ServerRequest,
        resOrSocket: net.Socket | http2.Http2ServerResponse
    ) {
        if (resOrSocket instanceof net.Socket) {
            handleH1Connect(req as http.IncomingMessage, resOrSocket);
        } else {
            handleH2Connect(req as http2.Http2ServerRequest, resOrSocket);
        }
    });

    function handleH1Connect(req: http.IncomingMessage, socket: net.Socket) {
        // Clients may disconnect at this point (for all sorts of reasons), but here
        // nothing else is listening, so we need to catch errors on the socket:
        socket.once('error', (e) => {
            if (options.debug) {
                console.log('Error on client socket', e);
            }
        });

        const connectUrl = req.url || req.headers['host'];
        if (!connectUrl) {
            // If we can't work out where to go, send an error.
            socket.write('HTTP/' + req.httpVersion + ' 400 Bad Request\r\n\r\n', 'utf-8');
            return;
        }

        if (options.debug) console.log(`Proxying HTTP/1 CONNECT to ${connectUrl}`);

        socket.write('HTTP/' + req.httpVersion + ' 200 OK\r\n\r\n', 'utf-8', () => {
            socket[SocketTimingInfo]!.tunnelSetupTimestamp = now();
            socket[LastTunnelAddress] = connectUrl;
            socket[LastHopEncrypted] = false; // Will be updated if TLS is added later
            if (req.headers['proxy-authorization']) {
                socket[SocketMetadata] = getSocketMetadataFromProxyAuth(socket, req.headers['proxy-authorization']);
            }
            server.emit('connection', socket);
        });
    }

    function handleH2Connect(req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) {
        const connectUrl = req.headers[':authority'];

        if (!connectUrl) {
             // If we can't work out where to go, send an error.
             res.writeHead(400, {});
             res.end();
             return;
        }

        if (options.debug) console.log(`Proxying HTTP/2 CONNECT to ${connectUrl}`);

        // Send a 200 OK response, and start the tunnel:
        res.writeHead(200, {});

        inheritSocketDetails(res.socket, res.stream);

        res.stream[LastHopEncrypted] = false; // Will be updated if TLS is added later
        res.stream[LastTunnelAddress] = connectUrl;
        if (req.headers['proxy-authorization']) {
            res.stream[SocketMetadata] = getSocketMetadataFromProxyAuth(res.stream, req.headers['proxy-authorization']);
        }

        // When layering HTTP/2 on JS streams, we have to make sure the JS stream won't autoclose
        // when the other side does, because the upper HTTP/2 layers want to handle shutdown, so
        // they end up trying to write a GOAWAY at the same time as the lower stream shuts down,
        // and we get assertion errors in Node v16.7+.
        if (res.socket.constructor.name.includes('JSStreamSocket')) {
            res.socket.allowHalfOpen = true;
        }

        server.emit('connection', res.stream);
    }

    return Object.assign(makeDestroyable(server), {
        createListener: async (caOptions?: CAOptions) => {
            // The base must not keep its own CA fields, or we'd mix up two different CAs:
            const baseOptions = _.omit(options.https, ['key', 'cert', 'keyPath', 'certPath']);
            const listenerTlsServer = caOptions
                ? await createTlsServer({ ...baseOptions, ...caOptions })
                : undefined;

            return makeDestroyable(net.createServer((socket) => {
                if (listenerTlsServer) socket[ListenerTlsServer] = listenerTlsServer;
                server.emit('connection', socket);
            }));
        }
    });
}


const SOCKET_METADATA = [
    'localAddress',
    'localPort',
    'remoteAddress',
    'remotePort',
    SocketTimingInfo,
    SocketMetadata,
    LastTunnelAddress,
    ListenerTlsServer
] as const;

function inheritSocketDetails(
    source: SocketIsh<typeof SOCKET_METADATA[number]>,
    target: SocketIsh<typeof SOCKET_METADATA[number]>
) {
    // Update the target socket(-ish) with the assorted metadata from the source socket,
    // iff the target has no details of its own.

    // Make sure all properties are writable - HTTP/2 streams notably try to block this.
    Object.defineProperties(target, _.zipObject(
        SOCKET_METADATA,
        _.range(SOCKET_METADATA.length).map(() => ({ writable: true }))
    ) as PropertyDescriptorMap);

    for (let fieldName of SOCKET_METADATA) {
        if (target[fieldName] === undefined) {
            // The listener's TLS server is inherited directly, not cloned:
            if (typeof source[fieldName] === 'object' && fieldName !== ListenerTlsServer) {
                (target as any)[fieldName] = _.cloneDeep(source[fieldName]);
            } else {
                (target as any)[fieldName] = source[fieldName];
            }
        }
    }
}

/**
 * Takes tls passthrough configuration (may be empty) and builds an analyzer which parses the client
 * hello of each TLS socket, attaching its metadata to the socket, and passes matching sockets to the
 * given passthrough listener. Resolves true if the socket was passed through (so TLS setup should not
 * continue).
 */
function buildTlsAnalyzer(
    passthroughList: Required<MockttpHttpsOptions>['tlsPassthrough'] | undefined,
    interceptOnlyList: Required<MockttpHttpsOptions>['tlsInterceptOnly'] | undefined,
    passthroughListener: (socket: net.Socket, hostname: string, port?: number) => void
) {
    if (passthroughList && interceptOnlyList){
        throw new Error('Cannot use both tlsPassthrough and tlsInterceptOnly options at the same time.');
    }
    const passThroughPatterns = passthroughList?.map(({ hostname }) => new URLPattern(`https://${hostname}`)) ?? [];
    const interceptOnlyPatterns = interceptOnlyList?.map(({ hostname }) => new URLPattern(`https://${hostname}`));

    return async (socket: net.Socket): Promise<boolean> => {
        try {
            const helloData = await readTlsClientHello(socket);

            const sniHostname = getExtensionData(helloData, 'sni')?.serverName;

            // SNI is a good clue for where the request is headed, but an explicit proxy address (via
            // CONNECT or SOCKS) is even better. Note that this may be a hostname or IPv4/6 address:
            let upstreamDestination: Destination | undefined;
            if (socket[LastTunnelAddress]) {
                upstreamDestination = getDestination('https', socket[LastTunnelAddress]);
            }

            socket[TlsMetadata] = {
                sniHostname,
                clientAlpn: getExtensionData(helloData, 'alpn')?.protocols,
                ja3Fingerprint: calculateJa3(helloData),
                ja4Fingerprint: calculateJa4(helloData)
            };

            // Keep the raw parsed hello too, so it can be mirrored into the upstream TLS
            // connection later (fingerprint impersonation):
            socket[TlsClientHello] = helloData;

            if (shouldPassThrough(upstreamDestination?.hostname, passThroughPatterns, interceptOnlyPatterns)) {
                passthroughListener(socket, upstreamDestination.hostname, upstreamDestination.port);
                return true; // Do not continue with TLS
            } else if (shouldPassThrough(sniHostname, passThroughPatterns, interceptOnlyPatterns)) {
                passthroughListener(socket, sniHostname!); // Can't guess the port - not included in SNI
                return true; // Do not continue with TLS
            }
        } catch (e) {
            if (!(e instanceof NonTlsError)) { // Don't even warn for non-TLS traffic
                console.warn(`TLS client hello data not available for TLS connection from ${
                    socket.remoteAddress ?? 'unknown address'
                }: ${(e as Error).message ?? e}`);
            }
        }

        // Didn't match a passthrough hostname - continue with TLS setup
        return false;
    };
}
