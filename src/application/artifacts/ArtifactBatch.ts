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

const stageBatch = async (
  directory: string,
  manifest: ArtifactBatchManifest,
  { concurrency, signal, inspect }: BatchOptions,
  host: BatchHost,
) => {
  const total = manifest.items.length;
  const { bsize, bavail } = await host.statfs(directory);
  const file = (index: number) => join(directory, `${index}.json`);
  const pending = manifest.items.entries();
  let succeeded = 0;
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
        if (failure) return;
        const size = jsonByteLength(record);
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
          file(index),
          bufferedJsonParts(jsonParts(record)),
          {
            flag: "wx",
            mode: 0o600,
          },
        );
        if (record.status === "ok") succeeded++;
      }
    } catch (cause: unknown) {
      failure ??= { cause };
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, total) }, worker),
  );
  if (failure) throw failure.cause;
  requireReportHeadroom(bytes, host);
  return {
    summary: { total, succeeded, failed: total - succeeded },
    file,
    finalizationSignal: inspectionFailedAfterAbort ? undefined : signal,
  };
};

type BatchOutcome = Result<
  {
    summary: { total: number; succeeded: number; failed: number };
    items: ArtifactBatchRecord[];
  },
  AnalysisError
>;

export const runArtifactBatch = async (
  manifest: ArtifactBatchManifest,
  options: BatchOptions,
): Promise<BatchOutcome> => {
  if (manifest.items.length === 0)
    return ok({ summary: { total: 0, succeeded: 0, failed: 0 }, items: [] });
  const host = options.host ?? createArtifactBatchHost();
  let directory: string | undefined;
  let outcome: BatchOutcome;
  let cleanup: ProviderCleanupError | undefined;
  let finalizationSignal: AbortSignal | undefined;
  let partialSummary:
    | { total: number; succeeded: number; failed: number }
    | undefined;
  const items: ArtifactBatchRecord[] = [];
  try {
    directory = await host.mkdtemp(join(tmpdir(), "rea-artifact-report-"));
    const staged = await stageBatch(directory, manifest, options, host);
    partialSummary = staged.summary;
    finalizationSignal = staged.finalizationSignal;
    const abortedBeforeReadback = options.signal.aborted;
    for (const [index] of manifest.items.entries()) {
      if (!abortedBeforeReadback && options.signal.aborted) break;
      const path = staged.file(index);
      const parsed = parseUtf8Json(await host.readFile(path), operation, path);
      if (!parsed.ok) throw parsed.cause ?? new Error(parsed.error);
      items.push(recordSchema.parse(parsed.value));
    }
    outcome = ok({ summary: staged.summary, items });
  } catch (cause: unknown) {
    if (cause instanceof InternalInvariantError) throw cause;
    const failure =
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
    outcome = err(
      partialSummary !== undefined && items.length > 0
        ? failure.retainPartialObservation({ summary: partialSummary, items })
        : failure,
    );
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
  if (!outcome.ok) {
    if (options.signal.aborted)
      outcome = err(
        analysisErrorWithCancellation(
          outcome.error,
          cancelledBy(operation, options.signal),
        ),
      );
  } else if (finalizationSignal?.aborted) {
    outcome = err(
      cancelledBy(operation, finalizationSignal, {
        partialObservation: outcome.value,
      }),
    );
  }
  if (cleanup === undefined) return outcome;
  return err(
    outcome.ok
      ? cleanup.retainPartialObservation(outcome.value)
      : analysisErrorWithCleanupDependencies(outcome.error, cleanup, operation),
  );
};
