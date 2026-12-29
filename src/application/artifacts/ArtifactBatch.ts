import { mkdtemp, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { z } from "zod";
import { CLI_COMMANDS } from "../../contracts/cliCommandNames.js";
import { openBinaryTargetSelection } from "../../contracts/sessionLifecycleInputs.js";
import type {
  ArtifactBatchConcurrency,
  ArtifactBatchManifest,
} from "../../domain/artifactBatchManifest.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisErrorWithCancellation } from "../../domain/analysisErrorCancellation.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { InternalInvariantError } from "../../domain/internalInvariant.js";
import {
  AnalysisOutputError,
  cancelledBy,
  measuredHeapConstraint,
  occupiedHostCapacityConstraint,
} from "../../domain/analysisErrorCore.js";
import {
  projectAnalysisError,
  type AnalysisErrorProjection,
} from "../../domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../../domain/analysisErrorProjectionSchema.js";
import { evidenceSchema, type Evidence } from "../../domain/evidence.js";
import {
  bufferedJsonParts,
  jsonByteLength,
  jsonParts,
} from "../../domain/jsonSerialization.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { err, ok, type Result } from "../../domain/result.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import {
  ArtifactResourceScope,
  translateArtifactFailure,
} from "../../resources/index.js";
import { nativeJsonParseRequiredBytes } from "../JsonInputFile.js";
import { parseUtf8Json } from "../Utf8JsonInput.js";

const operation = CLI_COMMANDS.batchArtifacts;

export const createArtifactBatchHost = () => ({
  mkdtemp,
  statfs,
  getHeapStatistics,
  writeFile,
  readFile,
  rm,
});
type BatchHost = ReturnType<typeof createArtifactBatchHost>;

type Item = ArtifactBatchManifest["items"][number];
type Inspection = (
  path: string,
  parameters: Pick<Item, "integrity_policy" | "artifact_limits">,
  signal: AbortSignal,
  selection: ReturnType<typeof openBinaryTargetSelection>,
) => Promise<Result<Evidence, AnalysisErrorProjection>>;
const identity = { id: z.string(), path: z.string() };
const recordSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...identity,
    status: z.literal("ok"),
    result: evidenceSchema,
  }),
  z.strictObject({
    ...identity,
    status: z.literal("error"),
    error: analysisErrorProjectionSchema,
  }),
]);
type ArtifactBatchRecord = z.output<typeof recordSchema>;

const inspectItem = async (
  item: Item,
  signal: AbortSignal,
  inspect: Inspection,
): Promise<ArtifactBatchRecord> => {
  const {
    id,
    path,
    format,
    flash_offset,
    partition_table_offset,
    ...parameters
  } = item;
  try {
    if (signal.aborted) throw cancelledBy("inspect_artifact", signal);
    const selection = openBinaryTargetSelection({
      format,
      flash_offset,
      partition_table_offset,
    });
    const outcome = await inspect(path, parameters, signal, selection);
    return outcome.ok
      ? { id, path, status: "ok", result: outcome.value }
      : { id, path, status: "error", error: outcome.error };
  } catch (cause: unknown) {
    const failure = translateArtifactFailure("inspect_artifact", path, cause);
    return {
      id,
      path,
      status: "error",
      error: projectAnalysisError(
        signal.aborted
          ? analysisErrorWithCancellation(
              failure,
              cancelledBy("inspect_artifact", signal),
            )
          : failure,
        "invocation",
      ),
    };
  }
};

interface BatchOptions {
  readonly concurrency: ArtifactBatchConcurrency;
  readonly signal: AbortSignal;
  readonly inspect: Inspection;
  readonly retainCleanup: (scope: ArtifactResourceScope) => void;
  readonly host?: BatchHost;
}

const requireReportHeadroom = (bytes: number, host: BatchHost) => {
  const heap = host.getHeapStatistics();
  const required = nativeJsonParseRequiredBytes(bytes);
  if (required > heap.total_available_size)
    throw measuredHeapConstraint(
      operation,
      "Insufficient heap headroom to assemble the ordered artifact report",
      {
        record_bytes: bytes,
        required_heap_bytes: required,
        available_heap_bytes: heap.total_available_size,
        heap_size_limit_bytes: heap.heap_size_limit,
      },
      "Split the manifest into smaller batches or restart REA with more heap memory.",
    );
};

type BatchReport = {
  readonly summary: { total: number; succeeded: number; failed: number };
  readonly items: ArtifactBatchRecord[];
};

interface BatchStage {
  readonly directory: string;
  readonly host: BatchHost;
  readonly summary: BatchReport["summary"];
  readonly sizes: (number | undefined)[];
  readonly settled: (
    | { readonly record: ArtifactBatchRecord; readonly size: number }
    | undefined
  )[];
}

const stagedFile = (directory: string, index: number) =>
  join(directory, `${index}.json`);

const stageBatch = async (
  { directory, host, summary, sizes, settled }: BatchStage,
  manifest: ArtifactBatchManifest,
  { concurrency, signal, inspect }: BatchOptions,
) => {
  const { bsize, bavail } = await host.statfs(directory);
  const pending = manifest.items.entries();
  let inspectionFailedAfterAbort = false;
  let bytes = 0;
  let blocks = 0;
  let failure: { cause: unknown } | undefined;
  const worker = async () => {
    try {
      for (const [index, item] of pending) {
        if (failure) return;
        const record = await inspectItem(item, signal, inspect);
        inspectionFailedAfterAbort ||=
          signal.aborted && record.status === "error";
        const size = jsonByteLength(record);
        settled[index] = { record, size };
        if (failure) return;
        bytes += size;
        blocks += Math.ceil(size / bsize);
        requireReportHeadroom(bytes, host);
        if (blocks > bavail)
          throw occupiedHostCapacityConstraint(
            operation,
            "Insufficient temporary storage for the artifact report",
            { required_bytes: blocks * bsize, available_bytes: bavail * bsize },
            {
              remediationAction:
                "Free space in the temporary directory or split the manifest into smaller batches.",
            },
          );
        await host.writeFile(
          stagedFile(directory, index),
          bufferedJsonParts(jsonParts(record)),
          {
            flag: "wx",
            mode: 0o600,
          },
        );
        sizes[index] = size;
        settled[index] = undefined;
        if (record.status === "ok") summary.succeeded++;
        else summary.failed++;
      }
    } catch (cause: unknown) {
      failure ??= { cause };
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, summary.total) }, worker),
  );
  if (failure) throw failure.cause;
  requireReportHeadroom(bytes, host);
  return inspectionFailedAfterAbort ? undefined : signal;
};

const readStagedRecords = async (
  { directory, host, summary, sizes, settled }: BatchStage,
  items: ArtifactBatchRecord[],
  mode: "report" | "recover",
) => {
  let firstFailure: { cause: unknown } | undefined;
  let recoveredBytes = 0;
  const count = Math.max(sizes.length, settled.length);
  for (let index = 0; index < count; index++) {
    const size = sizes[index];
    const inFlight = settled[index];
    if (size === undefined && inFlight === undefined) continue;
    try {
      if (size !== undefined) {
        if (mode === "recover" || firstFailure !== undefined)
          requireReportHeadroom(recoveredBytes + size, host);
        const path = stagedFile(directory, index);
        const parsed = parseUtf8Json(
          await host.readFile(path),
          operation,
          path,
        );
        if (!parsed.ok) throw parsed.cause ?? new Error(parsed.error);
        items.push(recordSchema.parse(parsed.value));
        recoveredBytes += size;
      } else if (inFlight !== undefined) {
        requireReportHeadroom(recoveredBytes + inFlight.size, host);
        items.push(inFlight.record);
        recoveredBytes += inFlight.size;
        if (inFlight.record.status === "ok") summary.succeeded++;
        else summary.failed++;
      }
    } catch (cause: unknown) {
      if (cause instanceof InternalInvariantError) throw cause;
      if (mode === "report") firstFailure ??= { cause };
    }
  }
  if (firstFailure !== undefined) throw firstFailure.cause;
};

export const runArtifactBatch = async (
  manifest: ArtifactBatchManifest,
  options: BatchOptions,
): Promise<Result<BatchReport, AnalysisError>> => {
  const report: BatchReport = {
    summary: { total: manifest.items.length, succeeded: 0, failed: 0 },
    items: [],
  };
  if (report.summary.total === 0) return ok(report);
  const host = options.host ?? createArtifactBatchHost();
  let directory: string | undefined;
  let failure: AnalysisError | undefined;
  let cleanup: ProviderCleanupError | undefined;
  let finalizationSignal: AbortSignal | undefined;
  try {
    directory = await host.mkdtemp(join(tmpdir(), "rea-artifact-report-"));
    const stage: BatchStage = {
      directory,
      host,
      summary: report.summary,
      sizes: [],
      settled: [],
    };
    try {
      finalizationSignal = await stageBatch(stage, manifest, options);
    } catch (cause: unknown) {
      if (!(cause instanceof InternalInvariantError))
        await readStagedRecords(stage, report.items, "recover");
      throw cause;
    }
    await readStagedRecords(stage, report.items, "report");
  } catch (cause: unknown) {
    if (cause instanceof InternalInvariantError) throw cause;
    failure =
      cause instanceof AnalysisError
        ? cause
        : new AnalysisOutputError(
            operation,
            "Could not stage or read the artifact report",
            {
              cause,
              remediationAction:
                "Check free space and permissions in the temporary directory and retry.",
            },
          );
    if (report.items.length > 0) failure.retainPartialObservation(report);
  } finally {
    if (directory !== undefined) {
      const path = directory;
      const resources = new ArtifactResourceScope();
      const released = await resources.release({
        kind: "private-runtime-root",
        resource: path,
        root: {
          path,
          close: () => host.rm(path, { recursive: true, force: true }),
        },
      });
      if (released.kind === "failed") {
        options.retainCleanup(resources);
        cleanup = new ProviderCleanupError(
          "rea",
          [path],
          {
            reason: "Could not remove the staged artifact report",
          },
          { operation, cause: released.cause },
        );
        released.lease.bindCleanupError(cleanup);
      }
    }
  }
  await dispatchQueuedInterrupts();
  if (failure) {
    if (options.signal.aborted)
      failure = analysisErrorWithCancellation(
        failure,
        cancelledBy(operation, options.signal),
      );
  } else if (finalizationSignal?.aborted) {
    failure = cancelledBy(operation, finalizationSignal, {
      partialObservation: report,
    });
  }
  if (cleanup)
    failure = failure
      ? analysisErrorWithCleanupDependencies(failure, cleanup, operation)
      : cleanup.retainPartialObservation(report);
  return failure ? err(failure) : ok(report);
};
