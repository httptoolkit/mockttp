import { Buffer } from 'buffer';
import * as http from 'http';
import * as net from 'net';

import _ from 'lodash';
import connect from 'connect';
import cors from 'cors';
import type { CorsOptions } from 'cors';
import { json as jsonParser } from 'milliparsec';
import Ws from 'ws';

import { createHandler as createGraphQLHandler } from 'graphql-http';
import { execute, GraphQLScalarType, subscribe } from 'graphql';
import gql from 'graphql-tag';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { SubscriptionServer } from '@httptoolkit/subscriptions-transport-ws';
import { EventEmitter } from 'stream';
import DuplexPair from 'native-duplexpair';

import { makeDestroyable, DestroyableServer } from "destroyable-server";
import { isErrorLike } from '@httptoolkit/util';
import { objectAllPromise } from '../util/promise';

import { DEFAULT_ADMIN_SERVER_PORT } from '../types';

import { RuleParameters } from '../rules/rule-parameters';
import { AdminPlugin, PluginConstructorMap, PluginStartDefaults, PluginStartParamsMap } from './admin-plugin-types';
import { parseAnyAst } from './graphql-utils';

export interface AdminServerOptions<Plugins extends { [key: string]: AdminPlugin<any, any> }> {
    /**
     * Should the admin server print extra debug information? This enables admin server debugging
     * only - individual mock session debugging must be enabled separately.
     */
    debug?: boolean;

    /**
     * Set CORS options to limit the sites which can send requests to manage this admin server.
     */
    corsOptions?: CorsOptions & {
        strict?: boolean,
        allowPrivateNetworkAccess?: boolean
    };

    /**
     * Set a keep alive frequency in milliseconds for the subscription & stream websockets of each
     * session, to ensure they remain connected in long-lived connections, especially in browsers which
     * often close quiet background connections automatically.
     */
    webSocketKeepAlive?: number;

    /**
     * Override the default parameters for sessions started from this admin server. These values will be
     * used for each setting that is not explicitly specified by the client when creating a mock session.
     */
    pluginDefaults?: PluginStartDefaults<Plugins>;

    /**
     * Some rule options can't easily be specified in remote clients, since they need to access
     * server-side state or Node APIs directly. To handle this, referenceable parameters can
     * be provided here, and referenced with a `{ [MOCKTTP_PARAM_REF]: <value> }` value in place
     * of the real parameter in the remote client.
     */
    ruleParameters?: {
        [key: string]: any
    }

    /**
     * @internal
     *
     * This API is not yet stable, and is intended for internal use only. It may change in future
     * in minor versions without warning.
     *
     * This defines admin plugin modules: remote-controlled types of mocks that should be attached to this
     * admin server, to allow configuring other mocking services through the same HTTP infrastructure.
     *
     * This can be useful when mocking non-HTTP protocols like WebRTC.
     */
    adminPlugins?: PluginConstructorMap<Plugins>
}

// Whether the CORS middleware allowed this request's origin:
function hasAllowedOrigin(req: http.IncomingMessage, res: http.ServerResponse) {
    const origin = req.headers.origin?.toLowerCase().trim();
    if (!origin) return false;

    const allowed = res.getHeader('access-control-allow-origin')?.toString().toLowerCase().trim();
    return allowed === '*' || origin === allowed;
}

// The loopback & local address spaces from https://wicg.github.io/local-network-access/, which
// browsers use to block requests from public pages. IPv4-mapped IPv6 addresses are also covered.
const NON_PUBLIC_ADDRESSES = new net.BlockList();
NON_PUBLIC_ADDRESSES.addSubnet('0.0.0.0', 8, 'ipv4');
NON_PUBLIC_ADDRESSES.addSubnet('10.0.0.0', 8, 'ipv4');
NON_PUBLIC_ADDRESSES.addSubnet('100.64.0.0', 10, 'ipv4');
NON_PUBLIC_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
NON_PUBLIC_ADDRESSES.addSubnet('169.254.0.0', 16, 'ipv4');
NON_PUBLIC_ADDRESSES.addSubnet('172.16.0.0', 12, 'ipv4');
NON_PUBLIC_ADDRESSES.addSubnet('192.168.0.0', 16, 'ipv4');
NON_PUBLIC_ADDRESSES.addSubnet('198.18.0.0', 15, 'ipv4');
NON_PUBLIC_ADDRESSES.addAddress('::', 'ipv6');
NON_PUBLIC_ADDRESSES.addAddress('::1', 'ipv6');
NON_PUBLIC_ADDRESSES.addSubnet('2001:db8::', 32, 'ipv6');
NON_PUBLIC_ADDRESSES.addSubnet('3fff::', 20, 'ipv6');
NON_PUBLIC_ADDRESSES.addSubnet('fc00::', 7, 'ipv6');
NON_PUBLIC_ADDRESSES.addSubnet('fe80::', 10, 'ipv6');
NON_PUBLIC_ADDRESSES.addSubnet('fec0::', 10, 'ipv6');

// Names that can never be registered publicly, so pages there are local or private:
const NON_PUBLIC_NAME_SUFFIXES = ['localhost', 'local', 'test', 'internal', 'home.arpa'];

const isPublicHostname = (hostname: string) => {
    hostname = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const ipVersion = net.isIP(hostname);
    if (ipVersion) return !NON_PUBLIC_ADDRESSES.check(hostname, ipVersion === 4 ? 'ipv4' : 'ipv6');

    return hostname.includes('.') && !NON_PUBLIC_NAME_SUFFIXES.some((suffix) =>
        hostname === suffix || hostname.endsWith(`.${suffix}`)
    );
};

// We block public web origin access to this API by default:
function isPublicWebOrigin(origin: string | undefined) {
    if (origin === undefined) return false;

    let originUrl: URL;
    try {
        originUrl = new URL(origin);
    } catch {
        return true; // Includes 'null', used by sandboxed pages, data: URLs, etc
    }

    return (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') &&
        isPublicHostname(originUrl.hostname);
}

type JsonRequest = http.IncomingMessage & { body?: unknown };
type RequestHandler = (req: JsonRequest, res: http.ServerResponse, next: connect.NextFunction) => void;

const getPathname = (url: string | undefined) => (url ?? '/').split('?')[0];

const matchesRoute = (req: http.IncomingMessage, method: string, path: string) =>
    req.method === method && [path, `${path}/`].includes(getPathname(req.url));

const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
};

const catchErrors = (handler: (...args: Parameters<RequestHandler>) => Promise<void>): RequestHandler =>
    (req, res, next) => {
        handler(req, res, next).catch(next);
    };

export class AdminServer<Plugins extends { [key: string]: AdminPlugin<any, any> }> {

    private debug: boolean;
    private corsMiddleware: connect.NextHandleFunction;
    private strictOrigin: boolean;
    private hasConfiguredOrigin: boolean;
    private webSocketKeepAlive: number | undefined;
    private ruleParams: RuleParameters;

    private app = connect();
    private server: DestroyableServer<http.Server> | null = null;
    private eventEmitter = new EventEmitter();

    private adminPlugins: PluginConstructorMap<Plugins>;

    private sessions = new Map<string, {
        handleRequest: RequestHandler,
        stop: () => Promise<void>,

        subscriptionServer: SubscriptionServer,
        streamServer: Ws.Server,

        sessionPlugins: Plugins
    }>();

    constructor(options: AdminServerOptions<Plugins> = {}) {
        this.debug = options.debug || false;
        if (this.debug) console.log('Admin server started in debug mode');

        this.webSocketKeepAlive = options.webSocketKeepAlive || undefined;
        this.ruleParams = options.ruleParameters || {};
        this.adminPlugins = options.adminPlugins || {} as PluginConstructorMap<Plugins>;

        if (options.corsOptions?.allowPrivateNetworkAccess) {
            // Allow web pages on non-local URLs (testsite.example.com, not localhost) to
            // send requests to this admin server too. Without this, those requests will
            // fail after rejected preflights in recent Chrome (from ~v102, ish? Unclear).
            // This is combined with the origin restrictions that may be set, so only
            // accepted origins will be allowed to make these requests.
            this.app.use((req, res, next) => {
                if (req.headers["access-control-request-private-network"]) {
                    res.setHeader("access-control-allow-private-network", "true");
                }
                next();
            });
        }

        this.corsMiddleware = cors(options.corsOptions);
        const configuredOrigin = options.corsOptions?.origin;
        this.hasConfiguredOrigin = configuredOrigin !== undefined;
        this.strictOrigin = !!options.corsOptions?.strict &&
            this.hasConfiguredOrigin &&
            typeof configuredOrigin !== 'boolean';

        this.app.use(catchErrors(async (req, res, next) => {
            if (await this.isOriginAllowed(req, res)) return next();
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
            res.end(this.logOriginRejection(req.headers.origin));
        }));

        const parseJsonBody = jsonParser({ payloadLimit: 50 * 1024 * 1024 });
        this.app.use((req, res, next) => {
            // On parse errors, milliparsec calls next(error) and then next() again, which would
            // continue handling the request after the error response has been sent.
            let nextCalled = false;
            parseJsonBody(req, res, (error?: unknown) => {
                if (nextCalled) return;
                nextCalled = true;
                next(error);
            });
        });

        const defaultPluginStartParams: PluginStartDefaults<Plugins> = options.pluginDefaults ?? {};

        const startSession = async (req: JsonRequest, res: http.ServerResponse) => {
            try {
                const rawConfig = req.body as { plugins: PluginStartParamsMap<Plugins> };
                const providedPluginStartParams = rawConfig.plugins;

                // For each plugin that was specified, we pull default params into their start params.
                const pluginStartParams = _.mapValues((providedPluginStartParams), (params, pluginId) => {
                    return _.merge({}, defaultPluginStartParams[pluginId], params);
                });

                if (this.debug) console.log('Admin server starting mock session with config', pluginStartParams);

                const missingPluginId = Object.keys(pluginStartParams).find(pluginId => !(pluginId in this.adminPlugins));
                if (missingPluginId) {
                    sendJson(res, 400, {
                        error: `Request to mock using unrecognized plugin: ${missingPluginId}`
                    });
                    return;
                }

                const sessionPlugins = _.mapValues(pluginStartParams, (__, pluginId: keyof Plugins) => {
                    const PluginType = this.adminPlugins[pluginId];
                    return new PluginType();
                }) as Plugins;

                const pluginStartResults = await objectAllPromise(
                    _.mapValues(sessionPlugins, (plugin, pluginId: keyof Plugins) =>
                        plugin.start(pluginStartParams[pluginId])
                    )
                );

                const sessionId = crypto.randomUUID();
                await this.startSessionManagementAPI(sessionId, sessionPlugins);

                sendJson(res, 200, {
                    id: sessionId,
                    pluginData: _.mapValues(pluginStartResults, (r: unknown) =>
                        r ?? {} // Always return _something_, even if the plugin returns null/undefined.
                    )
                });
            } catch (e) {
                sendJson(res, 500, { error: `Failed to start mock session: ${
                    (isErrorLike(e) && e.message) || e
                }` });
            }
        };

        const resetServer = async (res: http.ServerResponse) => {
            try {
                await this.resetAdminServer();
                sendJson(res, 200, { success: true });
            } catch (e) {
                sendJson(res, 500, {
                    error: (isErrorLike(e) && e.message) || 'Unknown error'
                });
            }
        };

        this.app.use(catchErrors(async (req, res, next) => {
            if (matchesRoute(req, 'POST', '/start')) return startSession(req, res);
            if (matchesRoute(req, 'POST', '/reset')) return resetServer(res);

            // Sessions are routed dynamically, so they can be added & removed at any time:
            const sessionMatch = /^\/session\/([^/]+)(\/.*)?$/.exec(getPathname(req.url));
            if (!sessionMatch) return next();

            const sessionId = sessionMatch[1];
            const session = this.sessions.get(sessionId);

            if (!session) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('Unknown mock session');
                console.error(`Request for unknown mock session with id: ${sessionId}`);
                return;
            }

            session.handleRequest(req, res, next);
        }));
    }

    async resetAdminServer() {
        if (this.debug) console.log('Resetting admin server');
        await Promise.all(
            [...this.sessions.values()].map(({ stop }) => stop())
        );
    }

    /**
     * Subscribe to hear when each mock ession is started. The listener is provided the
     * session plugin data, which can be used to log session startup, add side-effects that
     * run elsewhere at startup, or preconfigure every started plugin in addition ways.
     *
     * This is run synchronously when a session is created, after it has fully started
     * but before its been returned to remote clients.
     */
    on(event: 'mock-session-started', listener: (plugins: Plugins, sessionId: string) => void): void;

    /**
     * Subscribe to hear when a mock session is stopped. The listener is provided with
     * the state of all plugins that are about to be stopped. This can be used to log
     * mock session shutdown, add side-effects that run elsewhere at shutdown, or clean
     * up after sessions in other ways.
     *
     * This is run synchronously immediately before the session is shutdown, whilst all
     * its state is still available, and before remote clients have had any response to
     * their request. This is also run before shutdown when the admin server itself is
     * cleanly shutdown with `adminServer.stop()`.
     */
    on(event: 'mock-session-stopping', listener: (plugins: Plugins, sessionId: string) => void): void;
    on(event: string, listener: (...args: any) => void): void {
        this.eventEmitter.on(event, listener);
    }

    async start(
        listenOptions: number | {
            port: number,
            host?: string
        } = DEFAULT_ADMIN_SERVER_PORT
    ) {
        if (this.server) throw new Error('Admin server already running');

        // By default we bind to localhost only, so the admin server (which can remotely control
        // arbitrary network behaviour) is not exposed to the wider network. A host can be passed
        // explicitly to listen on other interfaces where that's genuinely required.
        const resolvedListenOptions = typeof listenOptions === 'number'
            ? { port: listenOptions, host: '127.0.0.1' }
            : { host: '127.0.0.1', ...listenOptions };

        try {
            await this.listen(resolvedListenOptions);
        } catch (e) {
            // Failed to bind (e.g. EADDRINUSE), so there's no running server to track:
            this.server = null;
            throw e;
        }
    }

    private listen(listenOptions: { port: number, host: string }) {
        return new Promise<void>((resolve, reject) => {
            this.server = makeDestroyable(http.createServer(this.app));
            this.server.on('error', reject);
            this.server.listen(listenOptions, resolve);

            this.server.on('upgrade', async (req, socket, head) => {
                // Nothing else handles socket errors until the upgrade is handled:
                socket.on('error', () => socket.destroy());

                // Upgrades skip the middleware, so we run the same checks against a placeholder
                // response. WebSockets are always GET, and other methods could be CORS preflights.
                if (req.method !== 'GET' || !await this.isOriginAllowed(req, new http.ServerResponse(req))) {
                    this.logOriginRejection(req.headers.origin);
                    socket.destroy();
                    return;
                }

                const isSubscriptionRequest = req.url!.match(/^\/(?:server|session)\/([\w\d\-]+)\/subscription$/);
                const isStreamRequest = req.url!.match(/^\/(?:server|session)\/([\w\d\-]+)\/stream$/);
                const isMatch = isSubscriptionRequest || isStreamRequest;

                if (isMatch) {
                    const sessionId = isMatch[1];

                    const wsServer = isSubscriptionRequest
                        ? this.sessions.get(sessionId)?.subscriptionServer.server
                        : this.sessions.get(sessionId)?.streamServer;

                    if (wsServer) {
                        wsServer.handleUpgrade(req, socket, head, (ws) => {
                            wsServer.emit('connection', ws, req);
                        });
                    } else {
                        console.warn(`Websocket request for unrecognized mock session: ${sessionId}`);
                        socket.destroy();
                    }
                } else {
                    console.warn(`Unrecognized websocket request for ${req.url}`);
                    socket.destroy();
                }
            });
        });
    }

    // Is this request allowed, based on its origin? If strict mode is allowed, we only allow exact
    // matches (so origin must specified in the request). Otherwise, we allow either actual matches
    // or other cases as long as we know they're not from the public web.
    private async isOriginAllowed(req: http.IncomingMessage, res: http.ServerResponse) {
        let corsError: unknown;
        try {
            corsError = await new Promise((resolve) => this.corsMiddleware(req, res, resolve));
        } catch (e) {
            console.warn('CORS origin check failed:', e);
            return false;
        }

        if (corsError) return false;
        if (this.strictOrigin) return hasAllowedOrigin(req, res);
        return !isPublicWebOrigin(req.headers.origin) ||
            (this.hasConfiguredOrigin && hasAllowedOrigin(req, res));
    }

    private logOriginRejection(origin: string | undefined) {
        const message = `Mockttp admin request from origin ${origin} blocked. To allow it, add it to ` +
            'corsOptions.origin on the admin server, or use --allow-origin with the mockttp CLI.';
        if (this.debug) console.warn(message);
        return message;
    }

    private async startSessionManagementAPI(sessionId: string, plugins: Plugins): Promise<void> {
        let running = true;
        const stopSession = async () => {
            if (!running) return;
            running = false;

            this.eventEmitter.emit('mock-session-stopping', plugins);

            const session = this.sessions.get(sessionId)!;
            this.sessions.delete(sessionId);

            await Promise.all(Object.values(plugins).map(plugin => plugin.stop()));

            session.subscriptionServer.close();

            // Close with code 1000 (purpose is complete - no more streaming happening)
            session.streamServer.clients.forEach((client) => {
                client.close(1000);
            });
            session.streamServer.close();
            session.streamServer.emit('close');
        };

        // A pair of sockets, representing the 2-way connection between the session & WSs.
        // All websocket messages are written to wsSocket, and then read from sessionSocket
        // All session messages are written to sessionSocket, and then read from wsSocket and sent
        const { socket1: wsSocket, socket2: sessionSocket } = new DuplexPair();

        // This receives a lot of listeners! One channel per matcher, handler & completion checker,
        // and each adds listeners for data/error/finish/etc. That's OK, it's not generally a leak,
        // but maybe 100 would be a bit suspicious (unless you have 30+ active rules).
        sessionSocket.setMaxListeners(100);

        if (this.debug) {
            sessionSocket.on('data', (d: any) => {
                console.log('Streaming data from WS clients:', d.toString());
            });
            wsSocket.on('data', (d: any) => {
                console.log('Streaming data to WS clients:', d.toString());
            });
        }

        const streamServer = new Ws.Server({ noServer: true });
        streamServer.on('connection', (ws) => {
            let newClientStream = Ws.createWebSocketStream(ws, {});
            wsSocket.pipe(newClientStream).pipe(wsSocket, { end: false });

            const unpipe = () => {
                wsSocket.unpipe(newClientStream);
                newClientStream.unpipe(wsSocket);
            };

            newClientStream.on('error', unpipe);
            wsSocket.on('end', unpipe);
        });

        streamServer.on('close', () => {
            wsSocket.end();
            sessionSocket.end();
        });

        // Handle errors by logging & stopping this session
        const onStreamError = (e: Error) => {
            if (!running) return; // We don't care about connection issues during shutdown
            console.error("Error in admin server stream, shutting down mock session");
            console.error(e);
            stopSession();
        };
        wsSocket.on('error', onStreamError);
        sessionSocket.on('error', onStreamError);

        const schema = makeExecutableSchema({
            typeDefs: [
                AdminServer.baseSchema,
                ...Object.values(plugins).map(plugin => plugin.schema)
            ],
            resolvers: [
                this.buildBaseResolvers(sessionId),
                ...Object.values(plugins).map(plugin =>
                    plugin.buildResolvers(sessionSocket, this.ruleParams)
                )
            ]
        });

        const subscriptionServer = SubscriptionServer.create({
            schema,
            execute,
            subscribe,
            keepAlive: this.webSocketKeepAlive
        }, {
            noServer: true
        });

        const handleGraphQL = createGraphQLHandler<JsonRequest>({
            schema,

            // Add console logging of all GQL errors:
            formatError: (error) => {
                console.error(error.stack);
                return error;
            }
        });

        const handleRequest = catchErrors(async (req, res) => {
            const sessionPath = getPathname(req.url).slice(`/session/${sessionId}`.length) || '/';

            if (req.method === 'POST' && ['/stop', '/stop/'].includes(sessionPath)) {
                await stopSession();
                sendJson(res, 200, { success: true });
                return;
            }

            const [body, init] = await handleGraphQL({
                url: req.url!,
                method: req.method!,
                headers: req.headers,
                // GraphQL-HTTP reads bodies only for POST requests, which are always pre-parsed by the JSON parser
                body: typeof req.body === 'object' ? req.body as Record<string, unknown> | null : null,
                raw: req,
                context: undefined
            });
            res.writeHead(init.status, init.statusText, init.headers).end(body);
        });

        if (this.webSocketKeepAlive) {
            // If we have a keep-alive set, send the client a ping frame every Xms to
            // try and stop closes (especially by browsers) due to inactivity.
            const webSocketKeepAlive = setInterval(() => {
                [
                    ...streamServer.clients,
                    ...subscriptionServer.server.clients
                ].forEach((client) => {
                    if (client.readyState !== Ws.OPEN) return;
                    client.ping();
                });
            }, this.webSocketKeepAlive);

            // We use the stream server's shutdown as an easy proxy event for full shutdown:
            streamServer.on('close', () => clearInterval(webSocketKeepAlive));
        }

        this.sessions.set(sessionId, {
            sessionPlugins: plugins,
            handleRequest,
            streamServer,
            subscriptionServer,
            stop: stopSession
        });

        this.eventEmitter.emit('mock-session-started', plugins, sessionId);
    }

    async stop(): Promise<void> {
        if (!this.server) return Promise.resolve();

        await Promise.all(
            [...this.sessions.values()].map((s) => s.stop())
        );

        await this.server.destroy();
        this.server = null;
    }

    private static baseSchema = gql`
        type Mutation {
            reset: Void
            enableDebug: Void
        }

        type Query {
            ruleParameterKeys: [String!]!
        }

        type Subscription {
            _empty_placeholder_: Void # A placeholder so we can define an empty extendable type
        }

        scalar Void
        scalar Raw
        scalar Json
        scalar Buffer
    `;

    private buildBaseResolvers(sessionId: string) {
        return {
            Query: {
                ruleParameterKeys: () => this.ruleParameterKeys
            },

            Mutation: {
                reset: async () => { await this.resetPluginsForSession(sessionId); return null; },
                enableDebug: async () => { await this.enableDebugForSession(sessionId); return null; }
            },

            Raw: new GraphQLScalarType({
                name: 'Raw',
                description: 'A raw entity, serialized directly (must be JSON-compatible)',
                serialize: (value) => value,
                parseValue: (input): any => input,
                parseLiteral: parseAnyAst
            }),

            // Json exists just for API backward compatibility - all new data should be Raw.
            // Converting to JSON is pointless, since bodies all contain JSON anyway.
            Json: new GraphQLScalarType({
                name: 'Json',
                description: 'A JSON entity, serialized as a simple JSON string',
                serialize: (value: any) => JSON.stringify(value),
                parseValue: (input): any => JSON.parse(input as string),
                parseLiteral: parseAnyAst
            }),

            Void: new GraphQLScalarType({
                name: 'Void',
                description: 'Nothing at all',
                serialize: () => null,
                parseValue: () => null as any,
                parseLiteral: (): any => { throw new Error('Void literals are not supported') }
            }),

            Buffer: new GraphQLScalarType({
                name: 'Buffer',
                description: 'A buffer',
                serialize: (value) => {
                    return (value as Buffer).toString('base64');
                },
                parseValue: (input) => {
                    return Buffer.from(input as string, 'base64');
                },
                parseLiteral: parseAnyAst
            })
        };
    };

    private resetPluginsForSession(sessionId: string) {
        return Promise.all(
            Object.values(this.sessions.get(sessionId)!.sessionPlugins).map(plugin =>
                plugin.reset?.()
            )
        );
    }

    private enableDebugForSession(sessionId: string) {
        return Promise.all(
            Object.values(this.sessions.get(sessionId)!.sessionPlugins).map(plugin =>
                plugin.enableDebug?.()
            )
        );
    }

    get ruleParameterKeys() {
        return Object.keys(this.ruleParams);
    }
}