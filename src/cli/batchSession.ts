import { setImmediate } from "node:timers/promises";
import {
  Client,
  InMemoryTransport,
  ProtocolError,
  SdkError,
} from "@modelcontextprotocol/client";
import type { Logger } from "pino";
import { AnalysisSettings } from "../application/AnalysisSettings.js";
import { createBinarySession } from "../composition/binary.js";
import {
  createOptionalObservationFactories,
  optionalObservationOwners,
  loadOptionalObservationProviders,
} from "../composition/optionalObservationProviders.js";
import { parseConfig } from "../config/parseConfig.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { createServer } from "../server/createServer.js";
import { createToolResultDelivery } from "../server/toolResult.js";
import type { BatchCall, BatchRecord } from "./batchCalls.js";
import type { BatchOptions } from "./batchCommands.js";
import type { BatchCompletion, OwnBatchResource } from "./batchResources.js";

type BatchResponse = Omit<BatchRecord, "duration_ms">;

export const runBatchSession = async (input: {
  readonly calls: readonly BatchCall[];
  readonly options: BatchOptions;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  readonly emit: (record: BatchRecord) => Promise<void>;
  readonly own: OwnBatchResource;
}): Promise<BatchCompletion> => {
  const { calls, options, logger, signal, emit, own } = input;
  const environment = snapshotEnvironment(
    {
      ...input.environment,
      ...(options.provider === undefined
        ? {}
        : { REA_ANALYSIS_PROVIDER: options.provider }),
    },
    HOST_PLATFORM.platform,
  );
  const config = parseConfig(environment);
  if (!config.ok) throw config.error;
  if (signal.aborted) throw cancelledBy("batch", signal);
  const analysisSettings = new AnalysisSettings(environment);
  const session = createBinarySession(
    config.value,
    logger,
    environment,
    analysisSettings.read,
    "reference",
  );
  own("batch session", async () => {
    const closed = await session.close();
    if (!closed.ok) throw closed.error;
  });
  const optional = await loadOptionalObservationProviders(
    createOptionalObservationFactories(environment, analysisSettings.read),
  );
  for (const { name, close } of optionalObservationOwners(optional))
    own(`batch ${name}`, close);
  if (signal.aborted) throw cancelledBy("batch", signal);
  const server = createServer(
    { kind: "session", session },
    {
      environment,
      logger,
      analysisSettings,
      ...optional,
      optionalObservationProviderOwner: "caller",
      delivery: createToolResultDelivery(undefined, environment, "local"),
    },
  );
  own("batch server", () => server.close());
  const client = new Client({ name: "rea-cli-batch", version: "1" });
  own("batch client", () => client.close());
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const failed = await runOrderedBatchCalls({
    client,
    server,
    calls,
    signal,
    emit,
    continueOnError: options.continue,
    timeout:
      options.timeoutMs ??
      Math.max(
        config.value.ghidraStartupTimeoutMs,
        config.value.hopperStartupTimeoutMs,
      ),
  });
  if (options.snapshot === undefined || signal.aborted) return { failed };
  const saved = await session.closeWithSnapshot(options.snapshot, false, {
    signal,
  });
  if (!saved.ok)
    throw signal.aborted
      ? saved.error.retainPrimaryDiagnostics({ batch_failed: failed })
      : saved.error;
  return { failed, publishedSnapshotPath: saved.value.path };
};

export const runOrderedBatchCalls = async (input: {
  readonly client: Client;
  readonly server: Pick<
    ReturnType<typeof createServer>,
    "enableRequestTracking" | "drainRequests"
  >;
  readonly calls: readonly BatchCall[];
  readonly signal: AbortSignal;
  readonly timeout: number;
  readonly continueOnError: boolean;
  readonly emit: (record: BatchRecord) => Promise<void>;
}): Promise<boolean> => {
  input.server.enableRequestTracking();
  let failed = false;
  for (const call of input.calls) {
    await setImmediate();
    if (input.signal.aborted) throw cancelledBy("batch", input.signal);
    let record: BatchResponse;
    const started = performance.now();
    try {
      record = await callBatchTool({ ...input, call });
    } finally {
      await input.server.drainRequests();
    }
    await input.emit({ ...record, duration_ms: performance.now() - started });
    if (record.status === "error") {
      failed = true;
      if (!input.continueOnError || input.signal.aborted) break;
    }
  }
  return failed;
};

const callBatchTool = async (input: {
  readonly client: Client;
  readonly call: BatchCall;
  readonly signal: AbortSignal;
  readonly timeout: number;
}): Promise<BatchResponse> => {
  const { client, call, signal, timeout } = input;
  const request = { id: call.id, tool: call.tool };
  try {
    const result = await client.callTool(
      { name: call.tool, arguments: call.arguments },
      { signal, timeout },
    );
    if (result.isError === true || result.structuredContent === undefined) {
      return {
        ...request,
        status: result.isError === true ? "error" : "ok",
        result,
      };
    }
    return {
      ...request,
      status: "ok",
      result: result.structuredContent,
      ...(result.content.length === 0 ? {} : { content: result.content }),
      ...(result._meta === undefined ? {} : { _meta: result._meta }),
    };
  } catch (cause: unknown) {
    const error = signal.aborted
      ? projectAnalysisError(cancelledBy(call.tool, signal))
      : cause instanceof ProtocolError || cause instanceof SdkError
        ? {
            code: cause.code,
            message: cause.message,
            ...(cause.data === undefined ? {} : { data: cause.data }),
          }
        : projectAnalysisError(
            cause instanceof AnalysisError
              ? cause
              : new ProviderAdapterError("rea-batch", call.tool, { cause }),
          );
    return { ...request, status: "error", error };
  }
};
