import { ResponseBodyCleanup } from "../../providers/ResponseBodyCleanup.js";
import type { HttpHostname } from "../../domain/httpHostname.js";
import { STATE_INTAKE_LIMIT_BYTES } from "../../application/environment/environmentStateDocument.js";
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  fromJsonSchema,
  readRequestBody,
  type CallToolResult,
  type Transport,
} from "@modelcontextprotocol/server";
import type { Logger } from "pino";

import type { ReplayArguments } from "../../application/environment/environmentReplay.js";
import type { EnvironmentSource } from "../../application/environment/environmentSource.js";
import {
  servedCatalog,
  type EnvironmentState,
} from "../../application/environment/environmentState.js";
import {
  environmentToolAnswer,
  type EnvironmentToolAnswer,
} from "../../application/environment/environmentToolAnswer.js";
import { EnvironmentStateStore } from "../../application/environment/environmentStateStore.js";
import { ArtifactResourceScope } from "../../resources/index.js";
import { transformAdvertisedInputJsonSchema } from "../../contracts/toolSchemaMetadata.js";
import {
  advertisedEnvironmentTool,
  environmentCard,
  REPLAY_CATALOG_INSTRUCTIONS,
  type EnvironmentCard,
  type EnvironmentToolDefinition,
} from "../../application/environment/environmentTools.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { AnalysisCleanupRelease } from "../../domain/analysisCleanupRelease.js";
import { safeParseJson } from "../../domain/safeJson.js";
import {
  AnalysisOutputError,
  isAborted,
  type AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import type { StreamableHttpListenError } from "../http/streamableHttpListenError.js";
import { ok, type Result } from "../../domain/result.js";
import { PRODUCT_IDENTITY } from "../../identity.js";
import {
  jsonRpcErrorResponse,
  serveStreamableHttp,
  type StreamableHttpRoute,
  type StreamableHttpServer,
} from "../http/serveStreamableHttp.js";
import {
  TARGET_CONTENT_RESULT_META,
  UNTRUSTED_CONTENT_INSTRUCTIONS,
} from "../toolResultEncoding.js";
import { RequestTrackingMcpServer } from "../RequestTrackingMcpServer.js";
import {
  stateDataPlane,
  type RpcMethods,
  type RpcOutcome,
} from "./environmentDataPlane.js";
import {
  DEFAULT_STATE_INTAKE,
  exactJsonReviver,
  SERVER_ERROR,
  type RpcError,
  type StateFetcher,
} from "./stateIntake.js";
import { TargetContentTransport } from "./targetContentTransport.js";
import {
  bufferedJsonParts,
  jsonParts,
} from "../../domain/jsonSerialization.js";
import { isRecord } from "../../kernel/isRecord.js";

export const ENVIRONMENT_CARD_PATH = "/.well-known/agent-env.json";
export const ENVIRONMENT_RPC_PATH = "/agentenv";

const METHOD_NOT_FOUND = -32601;
const INVALID_REQUEST = -32600;
const PARSE_ERROR = -32700;
const PAYLOAD_TOO_LARGE = -32000;

class EnvironmentMcpServer extends RequestTrackingMcpServer {
  override connect(transport: Transport): Promise<void> {
    return super.connect(new TargetContentTransport(transport));
  }
}

const MAX_RPC_BATCH_MESSAGES = 100;

const isRpcMessage = (
  message: unknown,
): message is Readonly<Record<string, unknown>> =>
  isRecord(message) &&
  message.jsonrpc === "2.0" &&
  typeof message.method === "string" &&
  (!("id" in message) ||
    typeof message.id === "string" ||
    typeof message.id === "number" ||
    message.id === null) &&
  (!("params" in message) ||
    (typeof message.params === "object" && message.params !== null));

export const createEnvironmentMcpServer = (
  name: string,
  tools: readonly EnvironmentToolDefinition[],
  answer: EnvironmentToolAnswer,
): RequestTrackingMcpServer => {
  const server = new EnvironmentMcpServer(
    { name, version: PRODUCT_IDENTITY.packageVersion },
    {
      instructions: `${UNTRUSTED_CONTENT_INSTRUCTIONS} ${REPLAY_CATALOG_INSTRUCTIONS}`,
    },
  );
  for (const definition of tools) {
    const advertised = advertisedEnvironmentTool(definition);
    server.registerTool(
      definition.name,
      {
        description: advertised.description,
        inputSchema: transformAdvertisedInputJsonSchema(
          fromJsonSchema<ReplayArguments>(definition.inputSchema),
          () => advertised.inputSchema,
        ),
        annotations: definition.annotations,
      },
      (args): CallToolResult => {
        const replayed = answer(definition.tool, args);
        if (!replayed.ok)
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify(projectAnalysisError(replayed.error)),
              },
            ],
          };
        return {
          content: [{ type: "text", text: JSON.stringify(replayed.value) }],
          structuredContent: replayed.value,
          _meta: TARGET_CONTENT_RESULT_META,
        };
      },
    );
  }
  return server;
};

type RpcReply = {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
} & RpcOutcome;

export const MAX_RPC_RESPONSE_BYTES = 2 * STATE_INTAKE_LIMIT_BYTES;

const replyIdOf = (message: unknown): string | number | null =>
  isRecord(message) &&
  (typeof message.id === "string" || typeof message.id === "number")
    ? message.id
    : null;

const expectsReply = (message: unknown): boolean =>
  !isRpcMessage(message) || "id" in message;

const startRpc = (
  message: unknown,
  methods: RpcMethods | undefined,
  signal: AbortSignal,
): Promise<RpcReply | undefined> => {
  const id = replyIdOf(message);
  if (!isRpcMessage(message))
    return Promise.resolve({
      jsonrpc: "2.0",
      id,
      error: { code: INVALID_REQUEST, message: "invalid request" },
    });
  const method = String(message.method);
  const outcome =
    methods === undefined
      ? Promise.resolve(undefined)
      : methods(method, message.params, signal);
  const replies = expectsReply(message);
  return outcome.then((settled): RpcReply | undefined =>
    replies
      ? {
          jsonrpc: "2.0",
          id,
          ...(settled ?? {
            error: {
              code: METHOD_NOT_FOUND,
              message: `method not found: ${method}`,
            },
          }),
        }
      : undefined,
  );
};

const replyBytesFor = (id: RpcReply["id"], resultBytes: number): number =>
  resultBytes +
  Buffer.byteLength(
    JSON.stringify({ jsonrpc: "2.0", id, result: "x" }),
    "utf8",
  ) -
  3;

const overBudget = (replyBytes: number): RpcError => ({
  code: SERVER_ERROR,
  message: `the reply would take this response past its ${String(MAX_RPC_RESPONSE_BYTES)}-byte budget; the call ran, so repeat a read in another request`,
  data: { max_response_bytes: MAX_RPC_RESPONSE_BYTES, reply_bytes: replyBytes },
});

const refusalBytes = (message: unknown): number =>
  Buffer.byteLength(
    JSON.stringify({
      jsonrpc: "2.0",
      id: replyIdOf(message),
      error: overBudget(Number.MAX_SAFE_INTEGER),
    }),
    "utf8",
  );

const replyEncoder = (
  messages: readonly unknown[],
  framed: boolean,
): ((reply: RpcReply) => string) => {
  const refusals = messages.filter(expectsReply).map(refusalBytes);
  let reserved = refusals.reduce((sum, bytes) => sum + bytes, 0);
  let used = framed ? 2 + Math.max(0, refusals.length - 1) : 0;
  let index = 0;
  return ({ resultBytes, ...reply }) => {
    reserved -= refusals[index] ?? 0;
    index += 1;
    const room = MAX_RPC_RESPONSE_BYTES - used - reserved;
    const knownBytes =
      resultBytes === undefined
        ? undefined
        : replyBytesFor(reply.id, resultBytes);
    if (knownBytes !== undefined && knownBytes > room) {
      const refused = JSON.stringify({
        jsonrpc: "2.0",
        id: reply.id,
        error: overBudget(knownBytes),
      });
      const refusedBytes = Buffer.byteLength(refused, "utf8");
      used += refusedBytes;
      return refused;
    }
    const parts: string[] = [];
    let bytes = 0;
    for (const part of bufferedJsonParts(jsonParts(reply))) {
      bytes += Buffer.byteLength(part, "utf8");
      if (bytes <= room) parts.push(part);
    }
    if (bytes <= room) {
      used += bytes;
      return parts.join("");
    }
    const refused = JSON.stringify({
      jsonrpc: "2.0",
      id: reply.id,
      error: overBudget(bytes),
    });
    const refusedBytes = Buffer.byteLength(refused, "utf8");
    if (refusedBytes < bytes) {
      used += refusedBytes;
      return refused;
    }
    used += bytes;
    return JSON.stringify(reply);
  };
};

const jsonResponse = (text: string, status: number): Response =>
  new Response(text, {
    status,
    headers: { "content-type": "application/json" },
  });

const answerBatch = async (
  messages: readonly unknown[],
  methods: RpcMethods | undefined,
  signal: AbortSignal,
): Promise<Response> => {
  if (messages.length === 0)
    return jsonRpcErrorResponse(400, INVALID_REQUEST, "invalid request");
  if (messages.length > MAX_RPC_BATCH_MESSAGES)
    return jsonRpcErrorResponse(
      400,
      INVALID_REQUEST,
      `batch exceeds ${String(MAX_RPC_BATCH_MESSAGES)} messages`,
    );
  const pending = messages.map((message) => startRpc(message, methods, signal));
  for (const reply of pending) void reply.catch(() => undefined);
  const encode = replyEncoder(messages, true);
  const texts: string[] = [];
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    const reply = await next;
    if (reply !== undefined) texts.push(encode(reply));
  }
  return texts.length === 0
    ? new Response(null, { status: 202 })
    : jsonResponse(`[${texts.join(",")}]`, 200);
};

const answerRpc = async (
  request: Request,
  methods: RpcMethods | undefined,
): Promise<Response> => {
  const read = await readRequestBody(request, DEFAULT_MAX_REQUEST_BODY_SIZE);
  if (read.tooLarge)
    return jsonRpcErrorResponse(
      413,
      PAYLOAD_TOO_LARGE,
      `Request body must not exceed ${String(DEFAULT_MAX_REQUEST_BODY_SIZE)} bytes`,
    );
  const parsed = safeParseJson(read.text, exactJsonReviver);
  if (!parsed.ok) return jsonRpcErrorResponse(400, PARSE_ERROR, "parse error");
  if (Array.isArray(parsed.value))
    return answerBatch(parsed.value, methods, request.signal);
  const reply = await startRpc(parsed.value, methods, request.signal);
  return reply === undefined
    ? new Response(null, { status: 202 })
    : jsonResponse(
        replyEncoder([parsed.value], false)(reply),
        "error" in reply && reply.error.code === INVALID_REQUEST ? 400 : 200,
      );
};

export const environmentRoutes = (
  card: EnvironmentCard,
  methods?: RpcMethods,
): readonly StreamableHttpRoute[] => [
  {
    method: "GET",
    path: ENVIRONMENT_CARD_PATH,
    handle: () => Response.json(card),
  },
  {
    method: "POST",
    path: ENVIRONMENT_RPC_PATH,
    handle: (request) => answerRpc(request, methods),
  },
];

export interface ServeEnvironmentOptions {
  readonly source: EnvironmentSource;
  readonly host: string;
  readonly port: number;
  readonly allowedHosts?: readonly HttpHostname[];
  readonly signal?: AbortSignal;
  readonly environmentName?: string;
  readonly logger?: Logger;
  readonly onerror?: (error: StreamableHttpListenError) => void;
  readonly state?: EnvironmentState;
  readonly fetchState?: StateFetcher;
}

export interface ServedEnvironment extends StreamableHttpServer {
  readonly card: EnvironmentCard;
}

interface EnvironmentShutdownOwner {
  readonly cleanupResources: readonly string[];
  close(): Promise<void>;
}

const retainedEnvironmentShutdowns = new Set<EnvironmentShutdownOwner>();

export const serveEnvironment = async (
  options: ServeEnvironmentOptions,
): Promise<Result<ServedEnvironment, AnalysisResourceConstraintError>> => {
  const { source, host, port, logger } = options;
  const name = options.environmentName ?? source.manifest.name;
  const store =
    options.state === undefined
      ? undefined
      : new EnvironmentStateStore(options.state);
  const catalog = servedCatalog(source, options.state, name);
  if (!catalog.ok) return catalog;
  const { tools, dataPlane } = catalog.value;
  const card = environmentCard(name, tools, dataPlane);
  const answer = environmentToolAnswer(source, store);
  const stopping = new AbortController();
  const stop = (): void => {
    stopping.abort(new Error("The agent environment is stopping"));
  };
  const stateFiles = new ArtifactResourceScope();
  let responseStateChanged = (): void => undefined;
  const stateResponses = new ResponseBodyCleanup("state response body", () =>
    responseStateChanged(),
  );
  const served = await serveStreamableHttp({
    host,
    port,
    ...(options.allowedHosts === undefined
      ? {}
      : { allowedHosts: options.allowedHosts }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    createMcpServer: () => createEnvironmentMcpServer(name, tools, answer),
    routes: environmentRoutes(
      card,
      store === undefined
        ? undefined
        : stateDataPlane(
            store,
            {
              ...DEFAULT_STATE_INTAKE,
              ...(options.fetchState === undefined
                ? {}
                : { fetchState: options.fetchState }),
            },
            stopping.signal,
            stateFiles,
            stateResponses,
          ),
    ),
    ...(logger === undefined ? {} : { logger }),
    onerror: (error) => {
      logger?.error(
        { error: error.message },
        "Agent environment listener failed",
      );
      options.onerror?.(error);
    },
  });
  let httpClosePending = false;
  let stateClosePending = false;
  let responseClosePending = false;
  let settledSuccessful = false;
  let closing: Promise<void> | undefined;
  let shutdownRelease: AnalysisCleanupRelease | undefined;
  const owner: EnvironmentShutdownOwner = {
    get cleanupResources() {
      const stateResources = stateFiles.cleanupResources;
      const responseResources = stateResponses.cleanupResources;
      return [
        ...(httpClosePending ? [served.url] : []),
        ...(stateClosePending
          ? stateResources.length > 0
            ? stateResources
            : ["environment state-file scope"]
          : []),
        ...(responseClosePending
          ? responseResources.length > 0
            ? responseResources
            : ["state response cleanup"]
          : []),
      ];
    },
    close: () => {
      if (closing !== undefined) return closing;
      const attempt = (async () => {
        stop();
        const failures: {
          readonly stage: "http-server" | "state-files" | "state-responses";
          readonly cause: unknown;
        }[] = [];
        try {
          await served.close();
          httpClosePending = false;
        } catch (cause: unknown) {
          httpClosePending = true;
          failures.push({ stage: "http-server", cause });
        }
        try {
          await stateFiles.close();
          stateClosePending = false;
        } catch (cause: unknown) {
          stateClosePending = true;
          failures.push({ stage: "state-files", cause });
        }
        try {
          await stateResponses.close();
          if (stateResponses.cleanupResources.length > 0)
            throw new Error("State response cleanup remains pending");
          responseClosePending = false;
        } catch (cause: unknown) {
          responseClosePending = true;
          failures.push({ stage: "state-responses", cause });
        }
        if (failures.length > 0) {
          retainedEnvironmentShutdowns.add(owner);
          const failure = new AnalysisOutputError(
            "environment-serve",
            failures
              .map(
                ({ stage, cause }) =>
                  `${stage}: ${cause instanceof Error ? cause.message : "Non-Error cleanup failure (original cause retained)."}`,
              )
              .join("; "),
            {
              cause:
                failures.length === 1
                  ? failures[0]?.cause
                  : new AggregateError(
                      failures.map(({ cause }) => cause),
                      "Environment server and state-file cleanup both failed",
                    ),
              diagnostics: {
                cleanup_stages: failures.map(({ stage }) => stage),
              },
              cleanup: {
                reason: "Environment shutdown remains incomplete.",
                resources: owner.cleanupResources,
              },
              remediationAction:
                "Keep this REA process available for cleanup. Confirm the reported resources are released before starting a replacement environment server.",
            },
          ).bindCleanupResourceOwner(owner);
          throw (shutdownRelease ??= new AnalysisCleanupRelease()).bind(
            failure,
          );
        }
        retainedEnvironmentShutdowns.delete(owner);
        shutdownRelease?.confirm();
        shutdownRelease = undefined;
        settledSuccessful = true;
      })();
      closing = attempt;
      void attempt.catch(() => {
        if (closing === attempt) closing = undefined;
      });
      return attempt;
    },
  };
  responseStateChanged = () => {
    if (!isAborted(stopping.signal)) return;
    if (stateResponses.cleanupResources.length > 0) {
      responseClosePending = true;
      retainedEnvironmentShutdowns.add(owner);
      if (settledSuccessful) {
        settledSuccessful = false;
        closing = undefined;
      }
    } else if (
      shutdownRelease === undefined &&
      !httpClosePending &&
      !stateClosePending
    ) {
      responseClosePending = false;
      retainedEnvironmentShutdowns.delete(owner);
    }
  };
  return ok({
    ...served,
    card,
    prepareShutdown: () => {
      stop();
      return served.prepareShutdown();
    },
    close: owner.close,
  });
};
