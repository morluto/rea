import { z } from "zod";

import { createAnalysisExecution } from "../ports/AnalysisProvider.js";
import type { AndroidAnalysisExecution } from "../ports/android/AndroidAnalysisPort.js";
import {
  AnalysisError,
  type AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisTimeoutError,
  cancelledBy,
  carriedReason,
  environmentLimitConstraint,
} from "../domain/analysisErrorCore.js";
import {
  androidResultSchemas,
  type AndroidRequest,
} from "../domain/android/androidAnalysis.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { createEvidence } from "../domain/evidence.js";
import {
  jsonObjectSchema,
  jsonValueSchema,
  type JsonValue,
} from "../domain/jsonValue.js";
import { parseJsonWithDuplicatePolicy } from "../domain/jsonDuplicateMember.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import type { ProviderProcessSnapshot } from "../process/ProviderProcess.js";
import {
  regularFileCancellation,
  RegularFileCleanupFailure,
} from "../filesystem/OwnedRegularFile.js";
import { stableFileHashCause } from "../filesystem/StableFileHash.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import {
  AnalysisCleanupLeaseGroup,
  ArtifactResourceRetryFailure,
  type AnalysisCleanupLease,
} from "../resources/index.js";
import {
  DEFAULT_ASC_MAX_APK_BYTES,
  DEFAULT_ASC_MAX_DEX_BYTES,
  DEFAULT_ASC_MAX_OUTPUT_BYTES,
  MAXIMUM_ASC_MAX_APK_BYTES,
  MAXIMUM_ASC_MAX_DEX_BYTES,
  MAXIMUM_ASC_MAX_OUTPUT_BYTES,
  MINIMUM_ASC_MAX_APK_BYTES,
  MINIMUM_ASC_MAX_DEX_BYTES,
  MINIMUM_ASC_MAX_OUTPUT_BYTES,
  ascEnvironmentLimit,
  type AscConfiguration,
} from "./AscConfiguration.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  classifyProviderOutcome,
  type ProviderDialectOutcome,
  type ProviderOutcomeContext,
} from "../process/classifyProviderOutcome.js";

export const ASC_PROVIDER_IDENTITY = {
  id: "asc",
  name: "DroidASC",
  version: null,
} as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().nonnegative().safe();
const providerSchema = z.object({
  name: z.literal("droidasc"),
  version: z.null(),
  python_executable: z.string().min(1),
  fingerprint_scope: z.string().min(1),
  modules: z
    .array(
      z.object({
        name: z.string().min(1),
        path: z.string().min(1).nullable(),
        sha256: digest.nullable(),
      }),
    )
    .min(1),
});
const failureSchema = z.object({
  kind: z.string().min(1),
  message: z.string(),
  budget: z
    .object({
      name: z.literal("REA_ASC_MAX_DEX_BYTES"),
      effective_bytes: count,
      floor_bytes: count,
    })
    .optional(),
});
const probeSchema = z.object({
  complete: z.boolean(),
  provider: providerSchema.nullable(),
  error: failureSchema.nullable(),
});
const classSchema = probeSchema.extend({
  input: z.object({ path: z.string().min(1), sha256: digest.nullable() }),
  operation: z.literal("classes"),
  query: z.string(),
  total_classes: count,
  coverage: z.object({
    root_dex_entries: count,
    examined_entries: z.array(z.string().min(1)),
    excluded_entries: count,
    scope: z.string().min(1),
  }),
  dexes: z.array(
    z.object({
      entry: z.string().min(1),
      logical_name: z.string().min(1),
      entry_sha256: digest,
      sha256: digest,
    }),
  ),
  classes: z.array(
    z.object({
      dex: count,
      descriptor: z.string().min(1),
      name: z.string().min(1),
    }),
  ),
  occurrences: z.array(z.unknown()).length(0),
});
const LIMITATIONS = [
  "Static DroidASC DEX definitions, including inner classes, use raw canonical names with $ preserved. This inventory is not JADX's top-level decompiler aliases; the APK is never executed.",
  "Coverage is limited to root ZIP DEX entries; embedded DEX, split APK merging, resources, signatures and runtime behavior are not established.",
  "The engine fingerprint covers reported loaded ASC/mutf8 module files and explicit missing-file markers, not executed-byte identity, the full dependency tree or publisher authenticity. Installed-distribution metadata is not treated as source revision or version.",
  "Input, advertised expanded DEX and JSON output budgets do not enforce a process RSS limit. Shared target admission and streaming hashes have separate costs; no OS sandbox or memory cap is claimed.",
] as const;

export const parseAscOutput = (
  snapshot: ProviderProcessSnapshot,
  operation: string,
): JsonValue => {
  if (
    snapshot.stdout.invalidUtf8 === true ||
    snapshot.stderr.invalidUtf8 === true
  )
    throw new AnalysisOutputError(
      operation,
      "ASC worker returned malformed JSON or UTF-8.",
      { capturedOutput: capturedProviderOutput(snapshot) },
    );
  const decoded = parseJsonWithDuplicatePolicy(snapshot.stdout.text, "reject");
  if (!decoded.ok)
    throw new AnalysisOutputError(
      operation,
      "ASC worker returned malformed JSON or UTF-8.",
      {
        cause: decoded.cause ?? decoded.duplicate,
        capturedOutput: capturedProviderOutput(snapshot),
      },
    );
  try {
    return jsonValueSchema.parse(decoded.value);
  } catch (cause: unknown) {
    throw new AnalysisOutputError(
      operation,
      "ASC worker returned malformed JSON or UTF-8.",
      { cause, capturedOutput: capturedProviderOutput(snapshot) },
    );
  }
};

export const parseAscProbe = (
  raw: JsonValue,
  snapshot: ProviderProcessSnapshot,
  operation: string,
  limits?: Partial<
    Pick<AscConfiguration, "maxApkBytes" | "maxDexBytes" | "maxOutputBytes">
  >,
): z.infer<typeof providerSchema> => {
  const probe = probeSchema.parse(raw);
  if (!probe.complete || probe.error !== null || snapshot.exitCode !== 0) {
    const options = { capturedOutput: capturedProviderOutput(snapshot) };
    const message =
      probe.error?.message ??
      "ASC did not return a complete successful observation.";
    if (probe.error?.kind === "provider_unavailable")
      throw new AnalysisCapabilityUnavailableError("asc", operation, message, {
        ...options,
        remediationAction:
          "Supply a compatible reviewed DroidASC installation or PYTHONPATH to the explicit REA_ASC_PYTHON interpreter; REA installs nothing.",
      });
    if (probe.error?.kind === "unsupported")
      throw new AnalysisCapabilityUnavailableError("asc", operation, message, {
        ...options,
        remediationAction:
          "Select a supported standalone APK/DEX format or use the existing JADX workflow explicitly.",
      });
    if (probe.error?.kind === "capacity")
      throw environmentLimitConstraint(operation, "capacity", message, null, {
        ...options,
        remediationAction:
          "Reduce the requested ASC query scope or raise the named REA_ASC_* budget within the host budget, then retry; repeating the unchanged request fails the same way.",
        limit:
          probe.error.budget !== undefined
            ? ascEnvironmentLimit(
                probe.error.budget.name,
                probe.error.budget.effective_bytes,
                "bytes",
                DEFAULT_ASC_MAX_DEX_BYTES,
                probe.error.budget.floor_bytes,
                MAXIMUM_ASC_MAX_DEX_BYTES,
              )
            : message.includes("max-apk-bytes")
              ? ascEnvironmentLimit(
                  "REA_ASC_MAX_APK_BYTES",
                  limits?.maxApkBytes ?? DEFAULT_ASC_MAX_APK_BYTES,
                  "bytes",
                  DEFAULT_ASC_MAX_APK_BYTES,
                  MINIMUM_ASC_MAX_APK_BYTES,
                  MAXIMUM_ASC_MAX_APK_BYTES,
                )
              : message.includes("max-dex-bytes")
                ? ascEnvironmentLimit(
                    "REA_ASC_MAX_DEX_BYTES",
                    limits?.maxDexBytes ?? DEFAULT_ASC_MAX_DEX_BYTES,
                    "bytes",
                    DEFAULT_ASC_MAX_DEX_BYTES,
                    MINIMUM_ASC_MAX_DEX_BYTES,
                    MAXIMUM_ASC_MAX_DEX_BYTES,
                  )
                : ascEnvironmentLimit(
                    "REA_ASC_MAX_OUTPUT_BYTES",
                    limits?.maxOutputBytes ?? DEFAULT_ASC_MAX_OUTPUT_BYTES,
                    "bytes",
                    DEFAULT_ASC_MAX_OUTPUT_BYTES,
                    MINIMUM_ASC_MAX_OUTPUT_BYTES,
                    MAXIMUM_ASC_MAX_OUTPUT_BYTES,
                  ),
      });
    if (probe.error?.kind === "identity" || probe.error?.kind === "input")
      throw new AnalysisInputError(operation, options, [
        { path: ["path"], reason: "invalid_value", message },
      ]);
    throw new AnalysisOutputError(operation, message, options);
  }
  if (probe.provider === null)
    throw new AnalysisOutputError(
      operation,
      "ASC omitted its producing module identity.",
    );
  const modules = probe.provider.modules;
  if (
    new Set(modules.map(({ name }) => name)).size !== modules.length ||
    modules.some(({ path, sha256 }) => (path === null) !== (sha256 === null))
  )
    throw new AnalysisOutputError(
      operation,
      "ASC reported duplicate or inconsistent module fingerprint identities.",
    );
  return probe.provider;
};

export const normalizeAscClassSearch = (
  raw: JsonValue,
  snapshot: ProviderProcessSnapshot,
  target: BinaryTarget,
  request: Extract<AndroidRequest, { operation: "search_android_classes" }>,
  limits?: Partial<
    Pick<AscConfiguration, "maxApkBytes" | "maxDexBytes" | "maxOutputBytes">
  >,
): AndroidAnalysisExecution => {
  const provider = parseAscProbe(raw, snapshot, request.operation, limits);
  const report = classSchema.parse(raw);
  if (
    report.input.path !== target.path ||
    report.input.sha256 !== target.sha256 ||
    report.query !== request.input.query
  )
    throw new AnalysisOutputError(
      request.operation,
      "ASC returned a different target or query.",
    );
  const examined = new Set(report.coverage.examined_entries);
  const dexEntries = new Set(report.dexes.map(({ entry }) => entry));
  if (
    report.coverage.root_dex_entries === 0 ||
    examined.size !== report.coverage.root_dex_entries ||
    examined.size !== report.coverage.examined_entries.length ||
    report.dexes.length === 0 ||
    dexEntries.size !== examined.size ||
    [...dexEntries].some((entry) => !examined.has(entry)) ||
    report.classes.length > report.total_classes ||
    (request.input.query === "" &&
      report.classes.length !== report.total_classes) ||
    report.classes.some(
      (cls) =>
        report.dexes[cls.dex] === undefined ||
        !cls.name.includes(request.input.query),
    )
  )
    throw new AnalysisOutputError(
      request.operation,
      "ASC class definitions or examined DEX coverage are incomplete or inconsistent.",
    );
  const modules = [...provider.modules]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ name, sha256 }) => ({ name, sha256 }));
  const allMatches = report.classes.map((cls) => cls.name);
  const matchOffset = request.input.offset ?? 0;
  const matchLimit = request.input.limit;
  const matches = allMatches.slice(matchOffset, matchOffset + matchLimit);
  const nextOffset =
    matchOffset + matches.length < allMatches.length
      ? matchOffset + matches.length
      : null;
  const occurrences = new Map<string, number>();
  for (const name of matches)
    occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
  const result = androidResultSchemas.search_android_classes.parse({
    engine: {
      name: "DroidASC",
      version: null,
      artifact_sha256: sha256Hex(JSON.stringify(modules)),
      source_revision: null,
      worker_count: 1,
      heap_limit_mib: null,
    },
    inventory_kind: "dex_definitions",
    query: request.input.query,
    total_classes: report.total_classes,
    matches,
    next_offset: nextOffset,
    duplicate_names: [...occurrences]
      .filter(([, count]) => count > 1)
      .map(([name, count]) => ({ name, occurrences: count })),
    coverage: matches.length < allMatches.length ? "partial" : "complete",
  });
  const rawRecord = jsonObjectSchema.parse(raw);
  const rawSummary = { ...rawRecord };
  delete rawSummary["classes"];
  return {
    ...createAnalysisExecution(result, ASC_PROVIDER_IDENTITY, {
      subject: target,
      rawResult: raw,
      limitations: [
        ...LIMITATIONS,
        report.coverage.scope,
        provider.fingerprint_scope,
      ],
      locations: report.dexes.map(({ entry }) => ({
        kind: "artifact-path" as const,
        path: entry,
      })),
    }),
    searchRawSummary: {
      ...rawSummary,
      classes_omitted: report.classes.length,
    },
  };
};

export const ascInterruptedObservation = (
  raw: JsonValue,
  snapshot: ProviderProcessSnapshot,
  target: BinaryTarget,
  request: Extract<AndroidRequest, { operation: "search_android_classes" }>,
) => {
  const report = classSchema.parse(raw);
  if (report.complete !== false || report.error?.kind !== "cancelled")
    throw new AnalysisOutputError(
      request.operation,
      "ASC returned an unexpected interrupted report.",
    );
  if (
    report.input.path !== target.path ||
    report.input.sha256 !== target.sha256 ||
    report.query !== request.input.query
  )
    throw new AnalysisOutputError(
      request.operation,
      "ASC returned a different target or query.",
    );
  const examined = [...new Set(report.coverage.examined_entries)];
  const records = examined.map((entry) =>
    report.dexes.find((dex) => dex.entry === entry),
  );
  if (
    examined.length !== report.coverage.examined_entries.length ||
    examined.length > report.coverage.root_dex_entries ||
    records.some((record) => record === undefined) ||
    report.classes.length > report.total_classes ||
    report.classes.some(
      (cls) =>
        report.dexes[cls.dex] === undefined ||
        !cls.name.includes(request.input.query),
    )
  )
    throw new AnalysisOutputError(
      request.operation,
      "ASC class definitions or examined DEX coverage are incomplete or inconsistent.",
    );
  const finished = report.classes
    .map((cls) => ({
      cls,
      dex: examined.indexOf(report.dexes[cls.dex]!.entry),
    }))
    .filter(({ dex }) => dex >= 0)
    .map(({ cls, dex }) => ({ ...cls, dex }));
  const completed = jsonValueSchema.parse({
    ...report,
    dexes: records,
    classes: finished,
  });
  return ascPartialObservation(target, request, completed, {
    result: { status: "partial", complete: false },
    rawResult: completed,
    limitations: [
      ...LIMITATIONS,
      "The worker was interrupted after the listed DEX entries were examined; later entries, the entry still being examined and their matches are omitted.",
    ],
    locations: [],
  });
};

export const ascPartialObservation = (
  target: BinaryTarget,
  request: AndroidRequest,
  raw: JsonValue,
  completed?: Pick<
    AndroidAnalysisExecution,
    "result" | "rawResult" | "limitations" | "locations"
  >,
) =>
  createEvidence(target, ASC_PROVIDER_IDENTITY, {
    operation: request.operation,
    parameters: request.input,
    result: completed?.result ?? { status: "partial", complete: false },
    rawResult: completed?.rawResult ?? raw,
    confidence: "observed",
    limitations: completed?.limitations ?? [
      "Producer output is incomplete, invalid or not bound to the selected input; it is not a successful class search.",
    ],
    locations: completed?.locations ?? [],
  });

export interface AscFailureContext {
  readonly operation: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal: AbortSignal;
  readonly interruption: "cancelled" | "timeout" | undefined;
}

export interface AscFailureDialectOptions {
  readonly fileLeaseFor?: (
    owner: OwnedFileHandle,
  ) => AnalysisCleanupLease | undefined;
  readonly cleanupResources?: () => readonly string[];
}

export const ascTimeoutIfInterrupted = (
  failure: AnalysisError,
  context: AscFailureContext,
): AnalysisError =>
  failure instanceof AnalysisCancelledError &&
  context.interruption === "timeout" &&
  failure.cause === context.signal.reason
    ? new AnalysisTimeoutError(context.operation, context.timeoutMs, {
        cause: failure.cause,
        ...(failure.capturedOutput === undefined
          ? {}
          : { capturedOutput: failure.capturedOutput }),
        ...(failure.partialObservation === undefined
          ? {}
          : { partialObservation: failure.partialObservation }),
      })
    : failure;

export const ascFailureDialect = (
  context: AscFailureContext,
  options: AscFailureDialectOptions = {},
): ProviderFailureDialect => {
  const { operation, timeoutMs, maxOutputBytes, signal, interruption } =
    context;
  const interrupted = (
    reason: unknown,
  ): AnalysisTimeoutError | AnalysisCancelledError =>
    interruption === "timeout" && reason === signal.reason
      ? new AnalysisTimeoutError(operation, timeoutMs, { cause: reason })
      : cancelledBy(operation, carriedReason(reason));
  const command = (): Omit<ProviderOutcomeContext, "providerId"> => ({
    operation,
    capturedOutput: capturedProviderOutput,
    timeout: { ms: timeoutMs },
    outputLimit: {
      reason:
        "ASC combined output exceeded REA_ASC_MAX_OUTPUT_BYTES; complete results were not retained.",
      limits: { max_output_bytes: maxOutputBytes },
      recovery: {
        remediationAction: `Raise REA_ASC_MAX_OUTPUT_BYTES above ${String(maxOutputBytes)} bytes or narrow the query, then retry; repeating the unchanged request fails the same way.`,
      },
      limit: ascEnvironmentLimit(
        "REA_ASC_MAX_OUTPUT_BYTES",
        maxOutputBytes,
        "bytes",
        DEFAULT_ASC_MAX_OUTPUT_BYTES,
        MINIMUM_ASC_MAX_OUTPUT_BYTES,
        MAXIMUM_ASC_MAX_OUTPUT_BYTES,
      ),
    },
    dialect: (
      observed: ProviderDialectOutcome,
      details: AnalysisErrorOptions,
    ) =>
      new ProviderAdapterError("asc", operation, {
        ...details,
        cause: observed.cause,
      }),
  });
  const dialect: ProviderFailureDialect = {
    providerId: "asc",
    operation,
    attribute: (failure) => ascTimeoutIfInterrupted(failure, context),
    command,
    commandCleanup: (_failure, _primary, outcome) =>
      classifyProviderOutcome(outcome, { providerId: "asc", ...command() }),
    recognise: (cause, details) => {
      if (cause instanceof RegularFileCleanupFailure) {
        const cancellation = regularFileCancellation(cause);
        const nested =
          cause.outcome.kind === "failed"
            ? regularFileCancellation(cause.outcome.cause)
            : undefined;
        const primary =
          cancellation !== undefined
            ? interrupted(cancellation.reason)
            : nested !== undefined
              ? interrupted(nested.reason)
              : cause.outcome.kind === "failed"
                ? classifyProviderFailure(cause.outcome.cause, dialect)
                : new ProviderAdapterError("asc", operation, { cause });
        const cleanup = new ProviderCleanupError(
          "asc",
          [cause.path],
          { reason: String(cause.cleanupCause) },
          { operation, cause },
        );
        const lease = options.fileLeaseFor?.(cause.owner);
        if (lease !== undefined)
          new AnalysisCleanupLeaseGroup(cleanup, [lease]);
        return analysisErrorWithCleanupDependencies(
          primary,
          cleanup,
          operation,
        );
      }
      if (cause instanceof ArtifactResourceRetryFailure) {
        const failure = new ProviderCleanupError(
          "asc",
          cause.cleanup?.resources ?? options.cleanupResources?.() ?? [],
          { reason: cause.message },
          { operation, cause },
        );
        new AnalysisCleanupLeaseGroup(failure, cause.cleanupLeases);
        return failure;
      }
      const cancellation = regularFileCancellation(cause);
      if (cancellation !== undefined) return interrupted(cancellation.reason);
      if (cause instanceof z.ZodError || cause instanceof SyntaxError)
        return new AnalysisOutputError(
          operation,
          "ASC returned malformed JSON or violated the worker protocol.",
          { ...details, cause },
        );
      return undefined;
    },
    unclassified: (cause, details) =>
      new ProviderAdapterError("asc", operation, {
        ...details,
        cause: stableFileHashCause(cause),
      }),
  };
  return dialect;
};
