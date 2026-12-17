import {
  hostHeaderValidationResponse,
  isInitializeRequest,
  isJsonContentType,
  localhostAllowedHostnames,
  originValidationResponse,
  readRequestBody,
  WebStandardStreamableHTTPServerTransport,
  type McpServer,
  type McpRequestContext,
  type Server,
} from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { isIPv4, type AddressInfo } from "node:net";
import type { Logger } from "pino";
import {
  normalizeHttpHostname,
  type HttpHostname,
} from "../../domain/httpHostname.js";

import {
  toWebRequest,
  UnsupportedRequestTargetError,
  writeWebResponse,
} from "./nodeHttpBridge.js";
import { listenHttpServer } from "./listenHttpServer.js";
import { markTransportOwnerClose } from "../transportOwnerClose.js";
import {
  StreamableHttpHostAllowlistError,
  StreamableHttpListenError,
} from "./streamableHttpListenError.js";
import {
  NodeHttpRequestOwner,
  type HttpAdmissionLifetime,
  type NodeHttpExchangeContext,
} from "./NodeHttpRequestOwner.js";
import { RequestTrackingMcpServer } from "../RequestTrackingMcpServer.js";
import {
  AnalysisResourceConstraintError,
  isAborted,
  OwnerCancellation,
} from "../../domain/analysisErrorCore.js";
import { errorMessage } from "../../kernel/errorMessage.js";

export const MCP_HTTP_PATH = "/mcp";

export interface StreamableHttpRoute {
  readonly method: string;
  readonly path: string;
  readonly handle: (request: Request) => Response | Promise<Response>;
}

export interface ServeStreamableHttpOptions {
  readonly host: string;
  readonly port: number;
  readonly allowedHosts?: readonly HttpHostname[];
  readonly signal?: AbortSignal;
  readonly createMcpServer: (
    context: McpRequestContext,
  ) => RequestTrackingMcpServer | Promise<RequestTrackingMcpServer>;
  readonly sessionDrainTimeoutMs?: number;
  readonly maxConcurrentDispatches?: number;
  readonly routes?: readonly StreamableHttpRoute[];
  readonly logger?: Logger;
  readonly onerror?: (error: StreamableHttpListenError) => void;
  readonly closeInstance?: boolean;
}

export interface StreamableHttpServer {
  readonly url: string;
  readonly prepareShutdown: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const isLoopbackIpv4 = (address: string): boolean =>
  isIPv4(address) && address.startsWith("127.");
const isLoopbackAddress = (hostname: string): boolean => {
  if (isLoopbackIpv4(hostname)) return true;
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return false;
  const inner = hostname.slice(1, -1);
  if (inner === "::1") return true;
  if (!inner.startsWith("::ffff:")) return false;
  const mapped = inner.slice("::ffff:".length);
  if (isLoopbackIpv4(mapped)) return true;
  const hex = /^([0-9a-f]{1,4}):[0-9a-f]{1,4}$/u.exec(mapped);
  return hex !== null && Number.parseInt(hex[1] ?? "0", 16) >> 8 === 0x7f;
};
export const hostHeaderAllowlist = (
  host: string,
  boundAddress: string,
): string[] | undefined => {
  const bound = normalizeHttpHostname(boundAddress);
  if (bound === undefined || !isLoopbackAddress(bound)) return undefined;
  const names = [normalizeHttpHostname(host), bound];
  const known = names.filter((name): name is string => name !== undefined);
  return [...new Set([...localhostAllowedHostnames(), ...known])];
};

export const jsonRpcErrorResponse = (
  status: number,
  code: number,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): Response =>
  Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers },
  );
const jsonError = jsonRpcErrorResponse;

/**
 * Seconds a client should wait before retrying a refused dispatch. The permit
 * clears when the pending dispatch finishes, which is bounded by the caller's
 * own upload rather than by a server timer, so one second keeps a retrying
 * client well inside that window without adding a second bound to enforce.
 */
const CAPACITY_RETRY_AFTER_SECONDS = 1;

const protocolOf = (instance: McpServer | Server): Server =>
  "server" in instance ? instance.server : instance;

const NO_SHUTDOWN_HOOK = (): void => undefined;
const SHUTTING_DOWN = (): Response =>
  jsonError(503, -32000, "Server shutting down");
const SESSION_NOT_FOUND = (): Response =>
  jsonError(404, -32001, "Session not found");
const DEFAULT_SESSION_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONCURRENT_DISPATCHES = 8;

class SessionDrainTimeoutError extends AnalysisResourceConstraintError {
  constructor(timeoutMs: number) {
    super(
      "mcp_http_session",
      "transport",
      "Previous MCP session still has running requests; retry after they finish",
      { drain_timeout_ms: timeoutMs },
    );
  }
}

/** Split a header field on `separator` outside quoted strings, honouring backslash escapes (RFC 9110). */
const splitUnquoted = (value: string, separator: string): string[] => {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let escaped = false;
  for (const char of value) {
    if (escaped) escaped = false;
    else if (quoted && char === "\\") escaped = true;
    else if (char === '"') quoted = !quoted;
    else if (char === separator && !quoted) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
};
const mediaType = (value: string): string =>
  (splitUnquoted(value, ";")[0] ?? "").trim().toLowerCase();
/** An Accept range's quality weight; a missing or unreadable `q` counts as 1, as in RFC 9110. */
const quality = (range: string): number => {
  const q = splitUnquoted(range, ";")
    .slice(1)
    .map((parameter) => parameter.split("="))
    .find(([name]) => name?.trim().toLowerCase() === "q")?.[1];
  const value = q === undefined ? 1 : Number(q.trim());
  return Number.isFinite(value) ? value : 1;
};
const hasStreamablePostHeaders = (request: Request): boolean => {
  const accept = request.headers.get("accept") ?? "";
  const accepted = new Set(
    splitUnquoted(accept, ",")
      .filter((range) => quality(range) > 0)
      .map(mediaType),
  );
  // The SDK's own checks too: its Accept test is a case-sensitive substring match, so a header it
  // would refuse with 406 (such as `Application/JSON`) must not close the live session first.
  return (
    accepted.has("application/json") &&
    accepted.has("text/event-stream") &&
    accept.includes("application/json") &&
    accept.includes("text/event-stream") &&
    isJsonContentType(request.headers.get("content-type"))
  );
};

const classifyInitializePost = async (
  request: Request,
): Promise<"initialize" | "batch" | undefined> => {
  if (
    request.method !== "POST" ||
    request.headers.has("mcp-session-id") ||
    !hasStreamablePostHeaders(request)
  )
    return undefined;
  const probe = request.clone();
  try {
    const read = await readRequestBody(probe);
    if (read.tooLarge) return undefined;
    const body: unknown = JSON.parse(read.text);
    if (Array.isArray(body))
      return body.some(isInitializeRequest) ? "batch" : undefined;
    return isInitializeRequest(body) ? "initialize" : undefined;
  } catch {
    return undefined;
  } finally {
    void probe.body?.cancel().catch(() => undefined);
  }
};

class LiveSession {
  #closed = false;
  readonly #bodyAbort = new AbortController();
  readonly #shutdown: () => Promise<void>;

  constructor(
    readonly transport: WebStandardStreamableHTTPServerTransport,
    private readonly instance: RequestTrackingMcpServer,
  ) {
    this.#shutdown = transport.close.bind(transport);
  }

  fenceDispatch(): void {
    const dispatch = this.transport.onmessage;
    this.transport.onmessage = (...args) => {
      if (!this.#closed) dispatch?.(...args);
    };
  }

  handle(request: Request): Promise<Response> {
    if (this.#closed) return Promise.resolve(SESSION_NOT_FOUND());
    if (request.method === "DELETE")
      return this.transport.handleRequest(request);
    return Promise.resolve(
      this.instance.runRequest(undefined, async () => {
        if (this.#closed) return SESSION_NOT_FOUND();
        const bodyAbort = new AbortController();
        try {
          const guarded =
            request.body === null
              ? request
              : new Request(request, {
                  body: request.body.pipeThrough(
                    new TransformStream<Uint8Array, Uint8Array>(),
                    {
                      signal: AbortSignal.any([
                        this.#bodyAbort.signal,
                        bodyAbort.signal,
                      ]),
                    },
                  ),
                  duplex: "half",
                } as RequestInit);
          const response = await this.transport.handleRequest(guarded);
          if (!this.#closed) return response;
          await response.body?.cancel();
          return SESSION_NOT_FOUND();
        } finally {
          bodyAbort.abort(OwnerCancellation.ownerClosed);
        }
      }),
    );
  }

  shutdown(): Promise<void> {
    this.#closed = true;
    this.#bodyAbort.abort(OwnerCancellation.ownerClosed);
    return this.#shutdown();
  }
}

const closeAsOwner = (session: LiveSession): Promise<void> => {
  markTransportOwnerClose(session.transport);
  return session.transport.close();
};

export class McpSessionSlot {
  #live: LiveSession | undefined;
  #arming: Promise<LiveSession> | undefined;
  #handover: Promise<void> = Promise.resolve();
  #closed = false;
  #hookRan = false;
  #draining = false;
  #ending: Promise<void> | undefined;
  readonly #shutdownHook: () => void;

  constructor(
    private readonly instance: RequestTrackingMcpServer,
    private readonly logger: Logger | undefined,
    private readonly drainTimeoutMs = DEFAULT_SESSION_DRAIN_TIMEOUT_MS,
  ) {
    instance.enableRequestTracking();
    const protocol = protocolOf(instance);
    const captured = protocol.onclose ?? NO_SHUTDOWN_HOOK;
    let running = false;
    this.#shutdownHook = () => {
      if (this.#hookRan || running) return;
      running = true;
      try {
        captured();
        this.#hookRan = true;
      } finally {
        running = false;
      }
    };
    protocol.onclose = this.#shutdownHook;
  }

  async handle(request: Request): Promise<Response> {
    try {
      return await this.#handle(request);
    } catch (cause: unknown) {
      if (!(cause instanceof SessionDrainTimeoutError)) throw cause;
      return jsonError(503, -32000, cause.message);
    }
  }

  async #handle(request: Request): Promise<Response> {
    if (this.#closed) return SHUTTING_DOWN();
    if (request.headers.has("mcp-session-id")) return this.#presented(request);
    const initialization = await classifyInitializePost(request);
    if (initialization === "batch")
      return jsonError(
        400,
        -32600,
        "Initialize must be a single JSON-RPC object, not a batch",
      );
    if (initialization === "initialize")
      return this.#enqueueInitialize(request);
    return this.#useCurrent(request);
  }

  #enqueueInitialize(request: Request): Promise<Response> {
    const previous = this.#handover;
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settled = previous.then(
      () => undefined,
      () => undefined,
    );
    this.#handover = settled.then(() => gate);
    return settled.then(() => this.#openInitialize(request)).finally(release);
  }

  async #openInitialize(request: Request): Promise<Response> {
    if (this.#closed) return SHUTTING_DOWN();
    if (this.#draining) await this.#live?.transport.close();
    if (this.#closed) return SHUTTING_DOWN();
    const open = this.#live;
    if (open?.transport.sessionId !== undefined && !isAborted(request.signal)) {
      if (this.#closed) return SHUTTING_DOWN();
      this.logger?.info("MCP HTTP session replaced by a new client");
      await closeAsOwner(open);
    }
    return this.#useCurrent(request);
  }

  async #useCurrent(request: Request): Promise<Response> {
    if (this.#draining) await this.#live?.transport.close();
    if (this.#closed) return SHUTTING_DOWN();
    const session = await this.#current();
    if (this.#closed) return SHUTTING_DOWN();
    return session.handle(request);
  }

  async #presented(request: Request): Promise<Response> {
    const presented = request.headers.get("mcp-session-id");
    const matches = (
      session: LiveSession | undefined,
    ): session is LiveSession =>
      presented !== null &&
      session !== undefined &&
      session.transport.sessionId !== undefined &&
      session.transport.sessionId === presented;
    // An unmatched id must not join the drain. A timeout there would answer 503.
    if (!matches(this.#live)) return SESSION_NOT_FOUND();
    if (this.#draining) await this.#live?.transport.close();
    if (this.#closed) return SHUTTING_DOWN();
    const current = this.#live;
    if (!matches(current)) return SESSION_NOT_FOUND();
    return current.handle(request);
  }

  async prepareShutdown(): Promise<void> {
    this.#closed = true;
    await this.#handover.catch(() => undefined);
    await this.#arming?.catch(() => undefined);
    const open = this.#live;
    try {
      if (open !== undefined) await closeAsOwner(open);
    } catch (cause: unknown) {
      if (!(cause instanceof SessionDrainTimeoutError)) throw cause;
      await open?.transport.close();
    }
    if (this.#live === open) this.#live = undefined;
  }

  async close(): Promise<void> {
    await this.prepareShutdown();
    this.#shutdownHook();
  }

  #current(): Promise<LiveSession> {
    if (this.#closed)
      return Promise.reject(new Error("MCP HTTP session slot is closed"));
    if (this.#live !== undefined) return Promise.resolve(this.#live);
    this.#arming ??= this.#arm().finally(() => {
      this.#arming = undefined;
    });
    return this.#arming;
  }

  async #arm(): Promise<LiveSession> {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: () => this.logger?.info("MCP HTTP session opened"),
      onsessionclosed: () =>
        this.logger?.info("MCP HTTP session closed by the client"),
    });
    const session = new LiveSession(transport, this.instance);
    transport.close = () => this.#endSession(session);
    await this.instance.connect(transport);
    session.fenceDispatch();
    this.#live = session;
    return session;
  }

  async #endSession(session: LiveSession): Promise<void> {
    if (this.#live !== session) return;
    if (this.#ending !== undefined) return this.#ending;
    this.#draining = true;
    const ending = this.#finishSession(session).finally(() => {
      if (this.#ending === ending) this.#ending = undefined;
    });
    this.#ending = ending;
    return ending;
  }

  async #finishSession(session: LiveSession): Promise<void> {
    const protocol = protocolOf(this.instance);
    protocol.onclose = NO_SHUTDOWN_HOOK;
    try {
      await session.shutdown();
      if (
        !(await this.instance.drainRequests(
          this.#closed ? undefined : this.drainTimeoutMs,
        ))
      )
        throw new SessionDrainTimeoutError(this.drainTimeoutMs);
      if (this.#live === session) this.#live = undefined;
      this.#draining = false;
    } finally {
      protocol.onclose = this.#shutdownHook;
    }
  }
}

const endpointUrl = (address: AddressInfo): string => {
  const host =
    address.family === "IPv6" ? `[${address.address}]` : address.address;
  return `http://${host}:${String(address.port)}${MCP_HTTP_PATH}`;
};

interface NodeRequestTarget {
  readonly route: (request: Request) => Promise<{
    readonly response: Response;
    readonly admissionLifetime: HttpAdmissionLifetime;
  }>;
  readonly origin: () => string;
  readonly logger: Logger | undefined;
}

export const serveStreamableHttp = async (
  options: ServeStreamableHttpOptions,
): Promise<StreamableHttpServer> => {
  const { host, port, logger, routes = [], closeInstance = true } = options;
  if (host.includes("%"))
    throw new StreamableHttpListenError(
      new Error(`scoped IPv6 bind address ${host} is not supported`),
    );
  let allowedHosts: string[] | undefined;
  let slot: McpSessionSlot | undefined;
  let origin = "";
  let stopped = false;
  const route: NodeRequestTarget["route"] = async (request) => {
    const local = (response: Response) => ({
      response,
      admissionLifetime: "response" as const,
    });
    if (stopped) return local(jsonError(503, -32000, "Server shutting down"));
    const refused =
      allowedHosts === undefined
        ? undefined
        : (hostHeaderValidationResponse(request, allowedHosts) ??
          originValidationResponse(request, allowedHosts));
    if (refused !== undefined) return local(refused);
    if (slot === undefined)
      return local(jsonError(503, -32000, "Server starting"));
    const { pathname } = new URL(request.url);
    if (pathname === MCP_HTTP_PATH)
      return {
        response: await slot.handle(request),
        admissionLifetime: "dispatch",
      };
    const match = routes.find(
      (candidate) =>
        candidate.path === pathname && candidate.method === request.method,
    );
    return local(
      match === undefined
        ? jsonError(404, -32601, `No route for ${request.method} ${pathname}`)
        : await match.handle(request),
    );
  };
  const httpServer = createHttpServer();
  const target: NodeRequestTarget = { route, origin: () => origin, logger };
  const requests = new NodeHttpRequestOwner(
    options.maxConcurrentDispatches ?? DEFAULT_MAX_CONCURRENT_DISPATCHES,
    {
      serve: (request, response, context) =>
        serveNodeRequest(target, request, response, context),
      refuse: (reason) =>
        // Capacity is transient and clears when a pending dispatch finishes, so
        // it is answered with 429 and Retry-After. A cleanup failure is terminal
        // for this listener and stays 503 with no Retry-After. A client that
        // retries any non-2xx response still retries the terminal case; the two
        // are distinguishable only by status or Retry-After.
        reason === "capacity"
          ? jsonError(
              429,
              -32000,
              "HTTP request capacity is full; retry after pending dispatches finish",
              { "retry-after": String(CAPACITY_RETRY_AFTER_SECONDS) },
            )
          : jsonError(
              503,
              -32000,
              "HTTP response cleanup failed; this server is not accepting new requests",
            ),
    },
  );
  const prepareTransportShutdown = stagedClose([
    async () => {
      stopped = true;
      await closeHttpServer(httpServer);
    },
    () => slot?.prepareShutdown() ?? Promise.resolve(),
    () => requests.drain(),
  ]);
  try {
    await listenHttpServer(httpServer, host, port, options.signal);
    options.signal?.throwIfAborted();
  } catch (cause: unknown) {
    if (isAborted(options.signal) && cause === options.signal.reason) {
      if (httpServer.listening) await prepareTransportShutdown();
      throw cause;
    }
    throw new StreamableHttpListenError(cause);
  }
  const bound = httpServer.address();
  let url: string;
  try {
    if (bound === null || typeof bound === "string")
      throw new TypeError("MCP HTTP listener has no TCP address");
    const endpoint = new URL(endpointUrl(bound));
    const declaredHosts = options.allowedHosts ?? [];
    const loopbackHosts = hostHeaderAllowlist(host, bound.address);
    if (loopbackHosts === undefined && declaredHosts.length === 0)
      throw new StreamableHttpHostAllowlistError(bound.address);
    allowedHosts = [...new Set([...(loopbackHosts ?? []), ...declaredHosts])];
    const announcedHost = allowedHosts.includes(endpoint.hostname)
      ? endpoint.hostname
      : allowedHosts[0];
    if (announcedHost === undefined)
      throw new StreamableHttpHostAllowlistError(bound.address);
    endpoint.hostname = announcedHost;
    url = endpoint.href;
    origin = endpoint.origin;
  } catch (cause: unknown) {
    await prepareTransportShutdown().catch(() => undefined);
    throw new StreamableHttpListenError(cause);
  }
  httpServer.on("request", (request, response) => {
    void requests.handle(request, response).catch((cause: unknown) => {
      logger?.warn(
        { error: errorMessage(cause) },
        "MCP HTTP request did not complete",
      );
      response.destroy();
    });
  });
  httpServer.on("error", (error) =>
    options.onerror?.(new StreamableHttpListenError(error, "serving")),
  );
  let instance: RequestTrackingMcpServer;
  try {
    instance = await options.createMcpServer({ era: "legacy" });
  } catch (cause: unknown) {
    await prepareTransportShutdown().catch(() => undefined);
    throw cause;
  }
  protocolOf(instance).onerror = (error) =>
    logger?.warn({ error: error.message }, "MCP HTTP request rejected");
  const live = new McpSessionSlot(
    instance,
    logger,
    options.sessionDrainTimeoutMs,
  );
  slot = live;
  const prepareShutdown = stagedClose([
    prepareTransportShutdown,
    () => live.close(),
  ]);
  const close = stagedClose([
    prepareShutdown,
    ...(closeInstance ? [() => instance.close()] : []),
  ]);
  if (isAborted(options.signal)) {
    await close();
    throw options.signal.reason;
  }
  logger
    ?.child({}, { level: "info" })
    .info({ transport: "streamable-http", url }, "MCP transport listening");
  return { url, prepareShutdown, close };
};

const closeHttpServer = (
  httpServer: ReturnType<typeof createHttpServer>,
): Promise<void> => {
  const closed = new Promise<void>((resolve, reject) => {
    httpServer.close((error) =>
      error === undefined ? resolve() : reject(error),
    );
  });
  httpServer.closeAllConnections();
  return closed;
};

const serveNodeRequest = async (
  target: NodeRequestTarget,
  request: IncomingMessage,
  response: ServerResponse,
  context: NodeHttpExchangeContext,
): Promise<void> => {
  const { route, origin, logger } = target;
  const declaresBody =
    request.headers["content-length"] !== undefined ||
    request.headers["transfer-encoding"] !== undefined;
  let webRequest: Request | undefined;
  const unreadBody = (): boolean => declaresBody && !request.readableEnded;
  let reported = false;
  let admissionLifetime: HttpAdmissionLifetime = "response";
  const settled = (): void => {
    if (reported) return;
    reported = true;
    context.onDispatchSettled({
      hasUnreadBody: unreadBody(),
      admissionLifetime,
    });
  };
  try {
    try {
      webRequest = toWebRequest(request, response, origin());
    } catch (cause: unknown) {
      const target = cause instanceof UnsupportedRequestTargetError;
      await writeWebResponse(
        jsonError(
          target ? 400 : 405,
          -32600,
          target
            ? "Unsupported request target"
            : `Unsupported method ${request.method ?? ""}`,
        ),
        response,
        { closeConnection: true, onBodyCleanup: context.onBodyCleanup },
      );
      return;
    }
    let webResponse: Response;
    try {
      const routed = await route(webRequest);
      webResponse = routed.response;
      admissionLifetime = routed.admissionLifetime;
    } finally {
      settled();
    }
    await writeWebResponse(webResponse, response, {
      closeConnection: unreadBody(),
      onBodyCleanup: context.onBodyCleanup,
    });
  } catch (cause: unknown) {
    logger?.[response.headersSent ? "debug" : "warn"](
      { error: errorMessage(cause) },
      "MCP HTTP request did not complete",
    );
    if (response.headersSent) response.destroy();
    else
      await writeWebResponse(
        jsonError(500, -32603, "Internal server error"),
        response,
        { closeConnection: unreadBody(), onBodyCleanup: context.onBodyCleanup },
      ).catch(() => undefined);
  } finally {
    settled();
  }
};

const stagedClose = (
  stages: readonly (() => Promise<void>)[],
): (() => Promise<void>) => {
  const done = stages.map(() => false);
  let closing: Promise<void> | undefined;
  return () => {
    if (closing !== undefined) return closing;
    const attempt = (async () => {
      for (const [index, stage] of stages.entries()) {
        if (done[index]) continue;
        await stage();
        done[index] = true;
      }
    })();
    closing = attempt;
    void attempt.catch(() => {
      if (closing === attempt) closing = undefined;
    });
    return attempt;
  };
};
