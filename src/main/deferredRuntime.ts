import { readFileSync } from "node:fs";
import {
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import {
  RECORDED_MCP_CATALOG_SHA256,
  type RecordedMcpCatalog,
} from "../recordedMcpCatalog.js";
import type { AppConfig } from "../config/types.js";
import { RECORDED_CATALOG_DIGEST_PROFILES } from "../contracts/catalog/recordedCatalogDigests.js";
import { DeferredEvidenceMcpServer } from "../server/DeferredEvidenceMcpServer.js";
import { ToolResultDelivery } from "../server/ToolResultDelivery.js";
import { createLogger } from "../logger.js";
import { toolFamilyScope } from "../contracts/toolFamilyIds.js";
import { reportMcpShutdownFailure } from "./shutdown.js";
import type { McpServerHandle, RuntimeDependencies } from "./types.js";
import { SERVER_START_FAILED } from "../server/serverStartFailure.js";
import { reportMcpTransportError } from "./reportMcpTransportError.js";
import { OwnedMcpServers } from "./OwnedMcpServers.js";
import {
  COMPACT_INPUT_SCHEMA_PRESENTATION,
  type McpOutputSchemaProfile,
} from "../contracts/mcpSchemaPresentation.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

const deferredCatalogDigests = (
  catalog: RecordedMcpCatalog,
  profile: McpOutputSchemaProfile | undefined,
): RecordedMcpCatalog["identity"]["digests"] =>
  RECORDED_CATALOG_DIGEST_PROFILES?.[profile ?? "off"] ??
  catalog.identity.digests;

const readCatalog = (): RecordedMcpCatalog => {
  const bytes = readFileSync(new URL("../mcp-catalog.json", import.meta.url));
  if (sha256Hex(bytes) !== RECORDED_MCP_CATALOG_SHA256)
    throw new Error(SERVER_START_FAILED);
  const catalog: unknown = JSON.parse(bytes.toString("utf8"));
  if (
    typeof catalog !== "object" ||
    catalog === null ||
    Reflect.get(catalog, "version") !== 1
  )
    throw new Error(SERVER_START_FAILED);
  return catalog as RecordedMcpCatalog;
};

const initializeRuntime = async (
  server: DeferredEvidenceMcpServer,
  dependencies: RuntimeDependencies,
  context: McpRequestContext,
  config: AppConfig,
  startedAt: string,
  signal: AbortSignal,
): Promise<void> => {
  let shutdown: (() => Promise<void>) | undefined;
  let closeSession: (() => Promise<void>) | undefined;
  let disposeSession: (() => Promise<void>) | undefined;
  let sessionClosed = false;
  server.ownRuntimeCleanup(async () => {
    if (shutdown !== undefined) return shutdown();
    const results = await Promise.allSettled([
      server.closeRuntimeHooks(),
      (async () => {
        if (!sessionClosed && closeSession !== undefined) {
          await closeSession();
          sessionClosed = true;
        }
      })(),
    ]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0)
      throw new AggregateError(failures, "MCP startup cleanup failed");
    await disposeSession?.();
  });
  const [{ runEager }, { createServer }] = await Promise.all([
    import("./eagerRuntime.js"),
    import("../server/createServer.js"),
  ]);
  if (signal.aborted) return;
  const result = await runEager(
    {
      ...dependencies,
      startupSignal: signal,
      stdin: undefined,
      registerShutdown: () => () => undefined,
      captureShutdown: (close) => {
        shutdown = close;
      },
      createServer: (source, options) => {
        if (source.kind === "session") {
          closeSession = async () => {
            source.session.beginShutdown();
            const result = await source.session.close({
              retainProviderDocuments: true,
            });
            if (!result.ok) throw result.error;
          };
          disposeSession = async () => {
            const result = await source.session.dispose({
              retainProviderDocuments: true,
            });
            if (!result.ok) throw result.error;
          };
        }
        return createServer(source, {
          ...options,
          mcpServer: server,
          startedAt,
        });
      },
      closeServer: () => server.closeRuntimeHooks(),
      serve: (factory) => {
        server.materialize(() => {
          if (factory(context) !== server) throw new Error(SERVER_START_FAILED);
        });
        return { close: async () => {} };
      },
    },
    config,
  );
  if (result === 0 && signal.aborted && shutdown !== undefined) return;
  if (result !== 0 || shutdown === undefined)
    throw new Error(SERVER_START_FAILED);
};

export const runDeferred = async (
  dependencies: RuntimeDependencies,
  config: AppConfig,
): Promise<number> => {
  const toolFamilies = toolFamilyScope(config.mcpToolFamilies);
  let firstCatalog =
    toolFamilies !== undefined && config.mcpToolCatalogProfile === "hot-cold"
      ? undefined
      : readCatalog();
  if (
    firstCatalog === undefined ||
    (config.mcpOutputSchemaProfile === "compact" &&
      firstCatalog.compactOutputSchemas === undefined)
  ) {
    const { runEager } = await import("./eagerRuntime.js");
    return runEager(dependencies, config);
  }
  const serverLogger = createLogger("mcp", config.logLevel).child({
    layer: "server",
  });
  const servers = new OwnedMcpServers<DeferredEvidenceMcpServer>();
  let handle: McpServerHandle | undefined;
  let attempt: Promise<void> | undefined;
  let unregister: () => void = () => undefined;
  let closing = false;
  let finishServing!: () => void;
  const serving = new Promise<void>((resolve) => {
    finishServing = resolve;
  });
  const close = (): Promise<void> => {
    closing = true;
    attempt ??= Promise.resolve()
      .then(async () => {
        await serving;
        const ownedHandle = handle;
        const handleResults = Promise.allSettled(
          ownedHandle === undefined
            ? []
            : [
                Promise.resolve()
                  .then(() => ownedHandle.close())
                  .then(() => {
                    handle = undefined;
                  }),
              ],
        );
        const [handles, instances] = await Promise.all([
          handleResults,
          servers.closeAll(),
        ]);
        const failures = [...handles, ...instances].flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (failures.length > 0)
          throw new AggregateError(failures, "MCP cleanup failed");
        unregister();
      })
      .catch((cause) => {
        attempt = undefined;
        throw cause;
      });
    return attempt;
  };
  const requestClose = () => {
    void close().catch((cause) =>
      reportMcpShutdownFailure(cause, dependencies, serverLogger),
    );
  };
  try {
    unregister = dependencies.registerShutdown(requestClose);
    dependencies.captureShutdown?.(close);
    try {
      handle = await dependencies.serve(
        (context) => {
          const server = servers.create(() => {
            const catalog = firstCatalog ?? readCatalog();
            firstCatalog = undefined;
            const startedAt = new Date().toISOString();
            const server = new DeferredEvidenceMcpServer(
              catalog,
              new ToolResultDelivery(
                config.mcpMaxResponseBytes ?? STDIO_DEFAULT_MAX_BUFFER_SIZE,
              ),
              (target, signal) =>
                initializeRuntime(
                  target,
                  dependencies,
                  context,
                  config,
                  startedAt,
                  signal,
                ).catch((cause) => {
                  dependencies.setExitCode(1);
                  throw cause;
                }),
              {
                maximumInputElements: config.mcpMaxInputElements,
                toolsListPageBudget: config.mcpToolsListPageBudget,
                compactPresentation: COMPACT_INPUT_SCHEMA_PRESENTATION,
                outputProfile: config.mcpOutputSchemaProfile,
                toolFamilies,
                identity: {
                  ...catalog.identity,
                  digests: deferredCatalogDigests(
                    catalog,
                    config.mcpOutputSchemaProfile,
                  ),
                },
              },
            );
            if (config.mcpToolCatalogProfile === "hot-cold")
              server.enableProgressiveCatalog();
            return server;
          });
          server.registerTransportCloseHook(requestClose);
          return server;
        },
        {
          onerror: (error) =>
            reportMcpTransportError(
              error,
              serverLogger,
              dependencies.writeStderr,
            ),
        },
      );
    } finally {
      finishServing();
    }
  } catch (cause) {
    finishServing();
    serverLogger.error({ error: errorMessage(cause) }, SERVER_START_FAILED);
    try {
      await close();
    } catch (cleanupCause) {
      throw new AggregateError(
        [cause, cleanupCause],
        "MCP startup and cleanup failed",
      );
    }
    dependencies.writeStderr(`${SERVER_START_FAILED}\n`);
    return 1;
  }
  if (closing) await close();
  return 0;
};
