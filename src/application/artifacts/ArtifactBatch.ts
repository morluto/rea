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
  AnalysisResourceConstraintError,
  cancelledBy,
  measuredHeapConstraint,
  measuredReaderConstraint,
  measuredResourceConstraint,
  occupiedHostCapacityConstraint,
} from "../../domain/analysisErrorCore.js";
import { hostRangeErrorKind } from "../../domain/parseFailure.js";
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

type StagedRecordRef = {
  readonly index: number;
  readonly id: string;
  readonly path: string;
  readonly staged_file: string;
  readonly bytes: number;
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
  readonly unread: StagedRecordRef[];
  readonly unreadable: StagedRecordRef[];
  heapFailure?: AnalysisResourceConstraintError;
}

const stagedFile = (directory: string, index: number) =>
  join(directory, `${index}.json`);

const baseOutputRemediation =
  "Check free space and permissions in the temporary directory and retry.";

const retainedStageRemediation = (
  directory: string,
  hasUnread: boolean,
  hasUnreadable: boolean,
) => {
  const steps: string[] = [];
  if (hasUnread)
    steps.push(
      "Read the staged JSON files listed in details.diagnostics.retained_stage.unread_records.",
    );
  if (hasUnreadable)
    steps.push(
      "Inspect the files listed in details.diagnostics.retained_stage.unreadable_records for read or JSON errors.",
    );
  steps.push(`Remove ${directory} after recovery.`);
  return steps.join(" ");
};

const appendRemediation = (
  existing: string | undefined,
  addition: string,
): string => (existing === undefined ? addition : `${existing} ${addition}`);

const rebuildConstraintWithStageRecovery = (
  failure: AnalysisResourceConstraintError,
  recovery: string,
): AnalysisResourceConstraintError => {
  if (
    failure.fixedAllowance !== undefined ||
    failure.hostCapacity !== undefined ||
    failure.limit !== undefined
  )
    return failure;
  const measuredExhaustion =
    "measuredExhaustion" in failure.recovery
      ? failure.recovery.measuredExhaustion
      : undefined;
  const rebuilt = measuredResourceConstraint(
    failure.operation,
    failure.resource,
    failure.reason,
    failure.reportedLimits ?? {},
    {
      cause: failure.cause,
      ...(failure.diagnostics === undefined
        ? {}
        : { diagnostics: failure.diagnostics }),
      ...(failure.invocationDiagnostics === undefined
        ? {}
        : { invocationDiagnostics: failure.invocationDiagnostics }),
      ...(failure.related === undefined ? {} : { related: failure.related }),
      ...(failure.partialObservation === undefined
        ? {}
        : { partialObservation: failure.partialObservation }),
      ...(measuredExhaustion === undefined ? {} : { measuredExhaustion }),
      retryable: false,
      remediationAction: appendRemediation(failure.remediationAction, recovery),
    },
  );
  if (failure.stack !== undefined) rebuilt.stack = failure.stack;
  for (const secondary of failure.secondaryFailures)
    rebuilt.retainSecondaryFailure(secondary);
  return rebuilt;
};

const attachRetainedStage = (
  failure: AnalysisError,
  stage: BatchStage,
  recovery: string,
): AnalysisError => {
  const enriched =
    failure instanceof AnalysisResourceConstraintError
      ? rebuildConstraintWithStageRecovery(failure, recovery)
      : failure;
  enriched.retainDiagnostics({
    retained_stage: {
      directory: stage.directory,
      summary: { ...stage.summary },
      ...(stage.unread.length === 0
        ? {}
        : { unread_records: stage.unread.map((record) => ({ ...record })) }),
      ...(stage.unreadable.length === 0
        ? {}
        : {
            unreadable_records: stage.unreadable.map((record) => ({
              ...record,
            })),
          }),
    },
  });
  const heapFailure = stage.heapFailure;
  if (
    heapFailure !== undefined &&
    heapFailure !== failure &&
    !(
      enriched instanceof AnalysisResourceConstraintError &&
      enriched.resource === "memory"
    )
  )
    enriched.retainSecondaryFailure(heapFailure);
  return enriched;
};

const buildBatchFailure = (
  cause: unknown,
  report: BatchReport,
  stage: BatchStage | undefined,
): { readonly failure: AnalysisError; readonly stageRetained: boolean } => {
  const retainStage =
    stage !== undefined &&
    (stage.unread.length > 0 || stage.unreadable.length > 0);
  const recovery = retainStage
    ? retainedStageRemediation(
        stage.directory,
        stage.unread.length > 0,
        stage.unreadable.length > 0,
      )
    : undefined;
  let failure =
    cause instanceof AnalysisError
      ? cause
      : new AnalysisOutputError(
          operation,
          "Could not stage or read the artifact report",
          {
            cause,
            remediationAction: recovery ?? baseOutputRemediation,
          },
        );
  if (report.items.length > 0) failure.retainPartialObservation(report);
  if (retainStage && recovery !== undefined)
    failure = attachRetainedStage(failure, stage, recovery);
  return { failure, stageRetained: retainStage };
};

const releaseStageDirectory = async (
  path: string,
  host: BatchHost,
  retainCleanup: BatchOptions["retainCleanup"],
): Promise<ProviderCleanupError | undefined> => {
  const resources = new ArtifactResourceScope();
  const released = await resources.release({
    kind: "private-runtime-root",
    resource: path,
    root: {
      path,
      close: () => host.rm(path, { recursive: true, force: true }),
    },
  });
  if (released.kind !== "failed") return undefined;
  retainCleanup(resources);
  const cleanup = new ProviderCleanupError(
    "rea",
    [path],
    {
      reason: "Could not remove the staged artifact report",
    },
    { operation, cause: released.cause },
  );
  released.lease.bindCleanupError(cleanup);
  return cleanup;
};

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

const recordStagedReadFailure = (
  stage: BatchStage,
  manifest: ArtifactBatchManifest,
  index: number,
  size: number,
  cause: unknown,
): AnalysisResourceConstraintError | undefined => {
  const path = stagedFile(stage.directory, index);
  const item = manifest.items[index];
  const ref: StagedRecordRef = {
    index,
    id: item?.id ?? String(index),
    path: item?.path ?? path,
    staged_file: path,
    bytes: size,
  };
  if (
    cause instanceof AnalysisResourceConstraintError &&
    cause.resource === "memory"
  ) {
    stage.unread.push(ref);
    stage.heapFailure ??= cause;
    return cause;
  }
  if (hostRangeErrorKind(cause) === "host-capacity") {
    const constraint = measuredReaderConstraint(
      operation,
      "memory",
      cause instanceof Error ? cause : new Error(String(cause)),
      { input_path: path, record_bytes: size },
    );
    stage.unread.push(ref);
    stage.heapFailure ??= constraint;
    return constraint;
  }
  stage.unreadable.push(ref);
  return undefined;
};

const readSingleStagedRecord = async (
  stage: BatchStage,
  index: number,
  size: number,
  requiredBytes: number,
): Promise<ArtifactBatchRecord> => {
  requireReportHeadroom(requiredBytes, stage.host);
  const path = stagedFile(stage.directory, index);
  const parsed = parseUtf8Json(
    await stage.host.readFile(path),
    operation,
    path,
  );
  if (!parsed.ok) throw parsed.cause ?? new Error(parsed.error);
  return recordSchema.parse(parsed.value);
};

const readStagedRecords = async (
  stage: BatchStage,
  manifest: ArtifactBatchManifest,
  items: ArtifactBatchRecord[],
  mode: "report" | "recover",
) => {
  let firstFailure: { cause: unknown } | undefined;
  let recoveredBytes = 0;
  const count = Math.max(stage.sizes.length, stage.settled.length);
  for (let index = 0; index < count; index++) {
    const size = stage.sizes[index];
    const inFlight = stage.settled[index];
    if (size === undefined && inFlight === undefined) continue;
    try {
      if (size !== undefined) {
        const requiredBytes =
          mode === "report" && firstFailure === undefined
            ? size
            : recoveredBytes + size;
        items.push(
          await readSingleStagedRecord(stage, index, size, requiredBytes),
        );
        recoveredBytes += size;
      } else if (inFlight !== undefined) {
        items.push(inFlight.record);
        recoveredBytes += inFlight.size;
        if (inFlight.record.status === "ok") stage.summary.succeeded++;
        else stage.summary.failed++;
      }
    } catch (cause: unknown) {
      if (cause instanceof InternalInvariantError) throw cause;
      const recorded =
        size === undefined
          ? undefined
          : recordStagedReadFailure(stage, manifest, index, size, cause);
      if (mode === "report") firstFailure ??= { cause: recorded ?? cause };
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
  let stage: BatchStage | undefined;
  let failure: AnalysisError | undefined;
  let cleanup: ProviderCleanupError | undefined;
  let finalizationSignal: AbortSignal | undefined;
  let stageRetained = false;
  try {
    directory = await host.mkdtemp(join(tmpdir(), "rea-artifact-report-"));
    stage = {
      directory,
      host,
      summary: report.summary,
      sizes: [],
      settled: [],
      unread: [],
      unreadable: [],
    };
    try {
      finalizationSignal = await stageBatch(stage, manifest, options);
    } catch (cause: unknown) {
      if (!(cause instanceof InternalInvariantError))
        await readStagedRecords(stage, manifest, report.items, "recover");
      throw cause;
    }
    await readStagedRecords(stage, manifest, report.items, "report");
  } catch (cause: unknown) {
    if (cause instanceof InternalInvariantError) throw cause;
    const built = buildBatchFailure(cause, report, stage);
    failure = built.failure;
    stageRetained = built.stageRetained;
  } finally {
    if (directory !== undefined && !stageRetained)
      cleanup = await releaseStageDirectory(
        directory,
        host,
        options.retainCleanup,
      );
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
