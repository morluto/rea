import { serializeCanonicalValue } from "../canonicalDigest.js";
import { sameJsonValue } from "../comparisonSemantics.js";
import { z } from "zod";
import {
  processSourceTruncated,
  processTreeCoverageLimitations,
} from "./processCaptureCoverage.js";
import {
  comparableProcessTreeHistories,
  comparableProcessTreeHistory,
  processTreeHistories,
} from "./processTreeEvents.js";
import type {
  ProcessObservationLocation,
  ProcessObservationSource,
} from "./processObservation.js";

import type { ProcessCapture } from "./processCaptureParsing.js";
import type { FileState } from "./processCapture.js";
import {
  comparableProcessObservationPayload,
  comparableTerminalFrame,
} from "./processObservation.js";
import { AnalysisInputError } from "../analysisErrorCore.js";
import { jsonValueSchema } from "../jsonValue.js";
import type { ProcessTraceSpecification } from "./processTraceSpecification.js";
import { processTraceComparisonResultSchema } from "./processTraceEvaluation.js";
import {
  dimensionsForTraceSources,
  traceCoversObservedDimension,
} from "./processTraceDimensionProjection.js";

import {
  evaluateProcessTraceComparison,
  processTraceOutcomesDiffer,
} from "./processTraceComparison.js";
const OPERATION = "compare_process_captures";

const DIFFERING_FIELD_LIMIT = 8;

export const comparisonStatusSchema = z.enum([
  "unchanged",
  "added",
  "removed",
  "changed",
  "truncated",
  "unknown",
  "contradiction",
]);
type ComparisonStatus = z.infer<typeof comparisonStatusSchema>;

export const PROCESS_COMPARISON_DIMENSIONS = [
  "terminal",
  "interaction",
  "exit",
  "filesystem",
  "process",
  "process_events",
] as const;
export type ProcessComparisonDimension =
  (typeof PROCESS_COMPARISON_DIMENSIONS)[number];

export interface ProcessCaptureComparisonOptions {
  readonly maxCaptureAgeMs?: number;
  readonly traceSpecification?: ProcessTraceSpecification;
}

const deriveProcessComparisonStatus = (
  dimensions: readonly ComparisonStatus[],
): ComparisonStatus => {
  if (dimensions.includes("truncated")) return "truncated";
  if (dimensions.includes("contradiction")) return "contradiction";
  if (
    dimensions.some((status) =>
      ["changed", "added", "removed"].includes(status),
    )
  )
    return "changed";
  return dimensions.includes("unknown") ? "unknown" : "unchanged";
};

type ComparisonDimensions = Readonly<
  Record<
    Exclude<ProcessComparisonDimension, "process_events">,
    ComparisonStatus
  >
> & { readonly process_events?: ComparisonStatus | undefined };

const comparedDimensionStatuses = (
  dimensions: ComparisonDimensions,
): readonly ComparisonStatus[] =>
  PROCESS_COMPARISON_DIMENSIONS.flatMap((dimension) => {
    const status = dimensions[dimension];
    return status === undefined ? [] : [status];
  });

export const processCaptureComparisonSchema = z
  .object({
    status: comparisonStatusSchema,
    terminal: comparisonStatusSchema,
    interaction: comparisonStatusSchema,
    exit: comparisonStatusSchema,
    filesystem: comparisonStatusSchema,
    process: comparisonStatusSchema,
    process_events: comparisonStatusSchema
      .optional()
      .describe(
        "Comparison of reported spawn, exec, and exit records, including creator and exit-parent endpoints. Unchanged describes those observations; intermediate adoptions remain unknown. Absent when neither capture observed events.",
      ),
    first_divergence: z.discriminatedUnion("status", [
      z.object({ status: z.literal("none") }),
      z.object({ status: z.literal("unknown"), reason: z.string() }),
      z.object({
        status: z.literal("found"),
        dimension: z.enum(PROCESS_COMPARISON_DIMENSIONS),
        index: z.int().nonnegative(),
        left_at_ms: z.int().nonnegative().nullable(),
        right_at_ms: z.int().nonnegative().nullable(),
        fields: z
          .array(z.string().min(1))
          .max(DIFFERING_FIELD_LIMIT)
          .optional()
          .describe(
            "Sorted names of the fields the selected projection compared and that differ, with array positions as bracketed indices and `$` for a whole observation. Bounded to eight names; `left` and `right` retain the complete observations.",
          ),
        left: jsonValueSchema.nullable(),
        right: jsonValueSchema.nullable(),
      }),
    ]),
    trace: processTraceComparisonResultSchema.optional(),
    limitations: z.array(z.string()),
  })
  .superRefine((comparison, context) => {
    const expected = deriveProcessComparisonStatus(
      comparedDimensionStatuses(comparison),
    );
    if (comparison.status !== expected)
      context.addIssue({
        code: "custom",
        message: "Process comparison status contradicts its dimensions",
        path: ["status"],
        params: { constraint: "status-matches-dimensions" },
      });
    const divergence = comparison.first_divergence;
    if (
      divergence.status === "found" &&
      divergence.dimension === "process_events" &&
      (comparison.process_events === undefined ||
        comparison.process_events === "unknown")
    )
      context.addIssue({
        code: "custom",
        message:
          "A process-event divergence requires comparable event coverage",
        path: ["first_divergence", "dimension"],
        params: { constraint: "process-event-divergence-requires-coverage" },
      });
  });
export type ProcessCaptureComparison = z.infer<
  typeof processCaptureComparisonSchema
>;

const rawTerminalObservations = (capture: ProcessCapture): readonly unknown[] =>
  capture.frames.map((frame) => ({
    kind: "raw" as const,
    ...comparableTerminalFrame(frame),
  }));

const renderedTerminalObservations = (
  capture: ProcessCapture,
): readonly unknown[] =>
  capture.rendered_frames.map((frame) => ({
    kind: "rendered" as const,
    ...frame,
  }));

const terminalObservations = (capture: ProcessCapture): readonly unknown[] => [
  ...rawTerminalObservations(capture),
  ...renderedTerminalObservations(capture),
];

const containerEntries = (value: unknown): readonly string[] | null =>
  Array.isArray(value)
    ? value.map((_entry, index) => String(index))
    : value !== null && typeof value === "object"
      ? Object.keys(value)
      : null;

const differingFieldPaths = (
  left: unknown,
  right: unknown,
): readonly string[] => {
  const output: string[] = [];
  const walk = (
    leftValue: unknown,
    rightValue: unknown,
    path: string,
  ): void => {
    if (output.length >= DIFFERING_FIELD_LIMIT) return;
    if (sameJsonValue(leftValue, rightValue)) return;
    const leftKeys = containerEntries(leftValue);
    const rightKeys = containerEntries(rightValue);
    if (
      leftKeys === null ||
      rightKeys === null ||
      Array.isArray(leftValue) !== Array.isArray(rightValue)
    ) {
      output.push(path.length === 0 ? "$" : path);
      return;
    }
    for (const key of [...new Set([...leftKeys, ...rightKeys])].sort())
      walk(
        Reflect.get(leftValue as object, key),
        Reflect.get(rightValue as object, key),
        Array.isArray(leftValue)
          ? `${path}[${key}]`
          : path.length === 0
            ? key
            : `${path}.${key}`,
      );
  };
  walk(left, right, "");
  return output.sort();
};

const semanticExitObservation = ({
  finalization,
  ...exit
}: ProcessCapture["exit"]) => ({
  ...exit,
  ...(finalization === undefined
    ? {}
    : {
        finalization: {
          requested_ms: finalization.requested_ms,
          exit_code: finalization.exit_code,
          signals: finalization.signals.map(
            ({ sent_at_ms: _sentAtMs, ...signal }) => signal,
          ),
        },
      }),
});

const semanticSettlement = ({
  elapsed_ms: _elapsedMs,
  ...settlement
}: ProcessCapture["settlement"]) => settlement;

const exitComparisonObservation = (
  capture: ProcessCapture,
  timing?: TimedSource,
): unknown =>
  comparableProcessObservationPayload(
    {
      ...(timing?.indices.has(0) === false
        ? semanticExitObservation(capture.exit)
        : capture.exit),
      settlement: comparableProcessObservationPayload(
        timing?.indices.has(1) === false
          ? semanticSettlement(capture.settlement)
          : capture.settlement,
        timing?.ignoredFields,
      ),
    },
    timing?.ignoredFields,
  );

export const processDimensionObservations = (
  capture: ProcessCapture,
  dimension: (typeof PROCESS_COMPARISON_DIMENSIONS)[number],
): readonly unknown[] => {
  switch (dimension) {
    case "terminal":
      return terminalObservations(capture);
    case "interaction":
      return capture.interaction_events;
    case "exit":
      return [exitComparisonObservation(capture)];
    case "filesystem":
      return capture.filesystem_checkpoints;
    case "process":
      return capture.process_samples;
    case "process_events":
      return processTreeHistories(capture.process_tree).map(
        ({ observed }) => observed,
      );
  }
};

const comparableProcessDimensionObservations = (
  capture: ProcessCapture,
  dimension: ProcessComparisonDimension,
): readonly unknown[] => {
  switch (dimension) {
    case "terminal":
      return [
        ...capture.frames.map(({ sequence, data }) => ({
          kind: "raw" as const,
          sequence,
          data,
        })),
        ...capture.rendered_frames.map(({ at_ms: _atMs, ...frame }) => ({
          kind: "rendered" as const,
          ...frame,
        })),
      ];
    case "interaction":
      return capture.interaction_events.map(
        ({ dispatched_at_ms: _dispatchedAtMs, ...event }) => event,
      );
    case "exit":
      return [
        {
          ...semanticExitObservation(capture.exit),
          settlement: semanticSettlement(capture.settlement),
        },
      ];
    case "filesystem":
      return capture.filesystem_checkpoints.map(
        ({ at_ms: _atMs, ...checkpoint }) => checkpoint,
      );
    case "process":
      return capture.process_samples.map(
        ({ at_ms: _atMs, ...sample }) => sample,
      );
    case "process_events":
      return comparableProcessTreeHistories(capture.process_tree);
  }
};

const classifyCollection = (
  left: readonly unknown[],
  right: readonly unknown[],
): ComparisonStatus => {
  if (sameJsonValue(left, right)) return "unchanged";
  if (left.length === 0) return "added";
  if (right.length === 0) return "removed";
  return "changed";
};

const hasUnknown = (
  capture: ProcessCapture,
  scope: ProcessCapture["residual_unknowns"][number]["scope"],
): boolean => capture.residual_unknowns.some((item) => item.scope === scope);

const hasUnknownFilesystemEffects = (capture: ProcessCapture): boolean =>
  capture.filesystem_effects.some(({ status }) => status === "unknown") ||
  capture.filesystem_checkpoints.some(({ effects }) =>
    effects.some(({ status }) => status === "unknown"),
  );

const indexCheckpointFiles = (files: readonly FileState[]) => {
  const index = new Map<string, FileState | null>();
  for (const file of files)
    index.set(file.path, index.has(file.path) ? null : file);
  return index;
};

const checkpointProvesAbsence = (
  capture: ProcessCapture,
  checkpoint: ProcessCapture["filesystem_checkpoints"][number],
  files: ReadonlyMap<string, FileState | null>,
): ((path: string) => boolean) => {
  const coverage =
    checkpoint.name === "before"
      ? capture.truncation_details.filesystem_before
      : checkpoint.name === "after_settlement"
        ? capture.truncation_details.filesystem_after
        : undefined;
  if (
    coverage === undefined ||
    coverage.enumeration_truncated ||
    coverage.unobserved_subtrees === undefined
  )
    return () => false;
  const gaps = coverage.unobserved_subtrees;
  let excluded: Map<string, boolean> | undefined;
  return (path) => {
    const colon = path.indexOf(":");
    if (colon < 1) return false;
    const root = `${path.slice(0, colon)}:.`;
    if (files.get(root)?.type !== "directory") return false;
    if (gaps.length === 0) return true;
    if (excluded === undefined) {
      excluded = new Map();
      for (const gap of gaps)
        if (!excluded.has(gap.path) || gap.reason === "observer_owned")
          excluded.set(gap.path, gap.reason === "observer_owned");
    }
    // An unobserved root covers every descendant. A symlink gap covers
    // descendants only, whereas an observer-owned entry also hides itself.
    if (path !== root && (excluded.has(root) || excluded.get(path)))
      return false;
    for (let i = 0; i < path.length; i++)
      if (
        (path[i] === "/" || path[i] === "\\") &&
        excluded.has(path.slice(0, i))
      )
        return false;
    return true;
  };
};

const hasKnownFilesystemDifference = (
  left: ProcessCapture,
  right: ProcessCapture,
): boolean =>
  left.filesystem_checkpoints.some((checkpoint) => {
    const peer = right.filesystem_checkpoints.find(
      ({ name }) => name === checkpoint.name,
    );
    if (peer === undefined) return false;
    const files = indexCheckpointFiles(checkpoint.files);
    const peers = indexCheckpointFiles(peer.files);
    const missingRight = checkpointProvesAbsence(right, peer, peers);
    const missingLeft = checkpointProvesAbsence(left, checkpoint, files);
    for (const [path, file] of files) {
      if (file === null) continue;
      const other = peers.get(path);
      if (other === undefined) {
        if (missingRight(path)) return true;
        continue;
      }
      if (other === null) continue;
      if (
        file.type !== other.type ||
        file.mode !== other.mode ||
        file.size !== other.size
      )
        return true;
      if (
        file.type === "file" &&
        other.type === "file" &&
        file.sha256 !== null &&
        other.sha256 !== null &&
        file.sha256 !== other.sha256
      )
        return true;
      if (
        file.type === "symlink" &&
        other.type === "symlink" &&
        file.symlink_target_hex !== other.symlink_target_hex
      )
        return true;
    }
    for (const [path, file] of peers)
      if (file !== null && !files.has(path) && missingLeft(path)) return true;
    return false;
  });

type FoundDivergence = Extract<
  ProcessCaptureComparison["first_divergence"],
  { readonly status: "found" }
>;

const EVENT_TIME_FIELD: Readonly<Record<ProcessComparisonDimension, string>> = {
  terminal: "at_ms",
  interaction: "dispatched_at_ms",
  exit: "at_ms",
  filesystem: "at_ms",
  process: "at_ms",
  process_events: "at_ms",
};

const eventTime = (
  dimension: ProcessComparisonDimension,
  value: unknown,
): number | null => {
  if (typeof value !== "object" || value === null) return null;
  const time: unknown = Reflect.get(value, EVENT_TIME_FIELD[dimension]);
  return typeof time === "number" && Number.isSafeInteger(time) && time >= 0
    ? time
    : null;
};

const DIVERGENCE_ROWS_PER_STEP = 128;

function* firstCollectionDivergence(
  dimension: ProcessComparisonDimension,
  leftComparable: readonly unknown[],
  rightComparable: readonly unknown[],
  leftObserved: readonly unknown[],
  rightObserved: readonly unknown[],
  indices?: ReadonlySet<number>,
): Generator<void, FoundDivergence | null> {
  const length = Math.max(leftComparable.length, rightComparable.length);
  for (let index = 0; index < length; index += 1) {
    if (index > 0 && index % DIVERGENCE_ROWS_PER_STEP === 0) yield;
    if (indices !== undefined && !indices.has(index)) continue;
    const leftComparisonValue = leftComparable[index] ?? null;
    const rightComparisonValue = rightComparable[index] ?? null;
    if (sameJsonValue(leftComparisonValue, rightComparisonValue)) continue;
    const leftValue = leftObserved[index] ?? null;
    const rightValue = rightObserved[index] ?? null;
    return {
      status: "found",
      dimension,
      index,
      left_at_ms: eventTime(dimension, leftValue),
      right_at_ms: eventTime(dimension, rightValue),
      fields: [
        ...differingFieldPaths(leftComparisonValue, rightComparisonValue),
      ],
      left: jsonValueSchema.parse(leftValue),
      right: jsonValueSchema.parse(rightValue),
    };
  }
  return null;
}

function* firstDifferingIndex(
  left: readonly unknown[],
  right: readonly unknown[],
): Generator<void, number | undefined> {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (index > 0 && index % DIVERGENCE_ROWS_PER_STEP === 0) yield;
    if (!sameJsonValue(left[index] ?? null, right[index] ?? null)) return index;
  }
  return undefined;
}

const divergenceTime = ({
  left_at_ms,
  right_at_ms,
}: Pick<FoundDivergence, "left_at_ms" | "right_at_ms">): number =>
  Math.min(
    left_at_ms ?? Number.MAX_SAFE_INTEGER,
    right_at_ms ?? Number.MAX_SAFE_INTEGER,
  );

function* firstProcessTreeDivergence(
  left: ProcessCapture,
  right: ProcessCapture,
  includeTiming: boolean,
): Generator<void, FoundDivergence | null> {
  const historiesByLineage = (capture: ProcessCapture) => {
    let unresolvedIndex = 0;
    return new Map(
      processTreeHistories(capture.process_tree).map(
        ({ observed, projected }, index) => [
          observed.process === "unknown" ? unresolvedIndex++ : observed.process,
          {
            index,
            observed,
            comparable: includeTiming
              ? projected
              : comparableProcessTreeHistory(projected),
          },
        ],
      ),
    );
  };
  const leftHistories = historiesByLineage(left);
  const rightHistories = historiesByLineage(right);
  const lineages = new Set([...leftHistories.keys(), ...rightHistories.keys()]);
  let first: FoundDivergence | null = null;
  let examined = 0;
  for (const lineage of lineages) {
    if (examined > 0 && examined % DIVERGENCE_ROWS_PER_STEP === 0) yield;
    examined += 1;
    const before = leftHistories.get(lineage);
    const after = rightHistories.get(lineage);
    const index = before?.index ?? after?.index;
    const event =
      before === undefined || after === undefined
        ? 0
        : yield* firstDifferingIndex(
            before.comparable.events,
            after.comparable.events,
          );
    if (index === undefined || event === undefined) continue;
    const timing = {
      left_at_ms: before?.observed.events[event]?.at_ms ?? null,
      right_at_ms: after?.observed.events[event]?.at_ms ?? null,
    };
    if (first !== null && divergenceTime(first) <= divergenceTime(timing))
      continue;
    first = {
      status: "found",
      dimension: "process_events",
      index,
      ...timing,
      fields: [
        ...differingFieldPaths(
          before?.comparable ?? null,
          after?.comparable ?? null,
        ),
      ],
      left: jsonValueSchema.parse(before?.observed ?? null),
      right: jsonValueSchema.parse(after?.observed ?? null),
    };
  }
  return first;
}

function* firstTerminalDivergence(
  left: ProcessCapture,
  right: ProcessCapture,
  timedSources: TimedSources | null,
): Generator<void, FoundDivergence | null> {
  const leftRaw = rawTerminalObservations(left);
  const rightRaw = rawTerminalObservations(right);
  const leftRendered = renderedTerminalObservations(left);
  const rightRendered = renderedTerminalObservations(right);
  const semanticRaw = (capture: ProcessCapture): readonly unknown[] =>
    capture.frames.map(({ sequence, data }) => ({
      kind: "raw" as const,
      sequence,
      data,
    }));
  const semanticRendered = (capture: ProcessCapture): readonly unknown[] =>
    capture.rendered_frames.map(({ at_ms: _atMs, ...frame }) => ({
      kind: "rendered" as const,
      ...frame,
    }));
  const candidate = chooseFirstDivergence([
    yield* firstCollectionDivergence(
      "terminal",
      timedSources?.has("terminal_raw") === true ? leftRaw : semanticRaw(left),
      timedSources?.has("terminal_raw") === true
        ? rightRaw
        : semanticRaw(right),
      leftRaw,
      rightRaw,
      timedSources?.get("terminal_raw")?.indices,
    ),
    yield* firstCollectionDivergence(
      "terminal",
      timedSources?.has("terminal_rendered") === true
        ? leftRendered
        : semanticRendered(left),
      timedSources?.has("terminal_rendered") === true
        ? rightRendered
        : semanticRendered(right),
      leftRendered,
      rightRendered,
      timedSources?.get("terminal_rendered")?.indices,
    ),
  ]);
  return candidate.status === "found" ? candidate : null;
}

const chooseFirstDivergence = (
  candidates: ReadonlyArray<FoundDivergence | null>,
): ProcessCaptureComparison["first_divergence"] => {
  const found = candidates.filter(
    (candidate): candidate is NonNullable<typeof candidate> =>
      candidate !== null,
  );
  return (
    found.sort(
      (left, right) => divergenceTime(left) - divergenceTime(right),
    )[0] ?? { status: "none" }
  );
};

const CAPTURE_LOCAL_TIMING_FIELDS = new Set([
  "at_ms",
  "dispatched_at_ms",
  "elapsed_ms",
  "sent_at_ms",
]);

const includesCaptureLocalTiming = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some(includesCaptureLocalTiming);
  return Object.entries(value).some(
    ([field, nested]) =>
      CAPTURE_LOCAL_TIMING_FIELDS.has(field) ||
      includesCaptureLocalTiming(nested),
  );
};

interface TimedSource {
  readonly ignoredFields: readonly string[] | undefined;
  readonly indices: ReadonlySet<number>;
}

type TimedSources = ReadonlyMap<ProcessObservationSource, TimedSource>;

const rejectedTimedSources = (
  specification: ProcessTraceSpecification,
  evaluation: ReturnType<typeof evaluateProcessTraceComparison>,
): TimedSources => {
  const rejected = new Map<ProcessObservationSource, Set<number>>();
  for (const { source, location } of evaluation.rejectedPredicates) {
    const indices = rejected.get(source);
    if (indices === undefined) rejected.set(source, new Set([location.index]));
    else indices.add(location.index);
  }
  const timed = new Map<ProcessObservationSource, TimedSource>();
  for (const event of specification.events) {
    const indices = rejected.get(event.source);
    if (indices === undefined || timed.has(event.source)) continue;
    const exact = comparableProcessObservationPayload(
      event.exact,
      event.ignore_fields,
    );
    if (includesCaptureLocalTiming(exact))
      timed.set(event.source, { ignoredFields: event.ignore_fields, indices });
  }
  return timed;
};

const timedProcessDimensionObservations = (
  capture: ProcessCapture,
  dimension: Exclude<ProcessComparisonDimension, "terminal">,
  observed: readonly unknown[],
  timedSources: TimedSources,
): readonly unknown[] => {
  if (dimension === "exit")
    return [exitComparisonObservation(capture, timedSources.get("lifecycle"))];
  if (dimension !== "interaction") return observed;
  const ignoredFields = timedSources.get("interaction")?.ignoredFields;
  return ignoredFields === undefined
    ? observed
    : observed.map((value) =>
        comparableProcessObservationPayload(value, ignoredFields),
      );
};

const assertComparable = (
  left: ProcessCapture,
  right: ProcessCapture,
  options: { readonly maxCaptureAgeMs?: number },
): void => {
  if (
    left.manifest.comparison_contract_sha256 !==
    right.manifest.comparison_contract_sha256
  ) {
    const fields = differingContractFields(
      left.manifest.comparison_contract,
      right.manifest.comparison_contract,
    );
    throw new AnalysisInputError(OPERATION, undefined, [
      {
        path: ["right"],
        reason: "invalid_value",
        message: `Process captures have incompatible comparison contracts${fields.length === 0 ? "" : `; these scenario fields differ: ${fields.join(", ")}`}. Capture both scenarios with the same values for these fields, then compare them.`,
        expected: fields,
      },
    ]);
  }
  if (options.maxCaptureAgeMs === undefined) return;
  const maxCaptureAgeMs = options.maxCaptureAgeMs;
  const now = Date.now();
  const stale = (
    [
      ["left", left],
      ["right", right],
    ] as const
  ).flatMap(([side, { manifest }]) => {
    const age = now - Date.parse(manifest.completed_at);
    return age > maxCaptureAgeMs
      ? [
          `${side} completed at ${manifest.completed_at} (${String(age)} ms ago)`,
        ]
      : [];
  });
  if (stale.length > 0)
    throw new AnalysisInputError(OPERATION, undefined, [
      {
        path: ["max_capture_age_ms"],
        reason: "out_of_range",
        message: `Process capture exceeds max_capture_age_ms ${String(maxCaptureAgeMs)}: ${stale.join("; ")}. Recapture the stale scenario or raise max_capture_age_ms.`,
      },
    ]);
};

const differingContractFields = (
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
): string[] =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter(
      (field) =>
        !Object.hasOwn(left, field) ||
        !Object.hasOwn(right, field) ||
        serializeCanonicalValue(left[field]) !==
          serializeCanonicalValue(right[field]),
    )
    .sort();

const LOCATION_SOURCES = {
  frames: "terminal_raw",
  rendered_frames: "terminal_rendered",
  interaction_events: "interaction",
  lifecycle: "lifecycle",
  process_samples: "process",
  process_tree_events: "process_events",
  filesystem_checkpoints: "filesystem",
} as const satisfies Record<
  ProcessObservationLocation["collection"],
  ProcessObservationSource
>;

const applyTraceVerdict = (
  dimensions: ComparisonDimensions,
  specification: ProcessTraceSpecification,
  evaluation: ReturnType<typeof evaluateProcessTraceComparison>,
  captures: readonly [left: ProcessCapture, right: ProcessCapture],
): ComparisonDimensions => {
  const { result: trace, diagnostics } = evaluation;
  if (trace.verdict === "nonconforming") return dimensions;
  const traceShowsDifference = processTraceOutcomesDiffer(trace);
  const traceStatus =
    trace.verdict === "unknown"
      ? "unknown"
      : trace.verdict === "equivalent" || !traceShowsDifference
        ? "unchanged"
        : "changed";
  const sources = new Set(specification.events.map(({ source }) => source));
  const covered = dimensionsForTraceSources(sources);
  let attributed = covered;
  if (trace.verdict === "different" && traceShowsDifference) {
    const diagnosticSources = new Set<ProcessObservationSource>();
    const eventIds = new Set<string>();
    for (const diagnostic of diagnostics) {
      for (const id of diagnostic.event_ids) eventIds.add(id);
      for (const { collection } of diagnostic.locations)
        diagnosticSources.add(LOCATION_SOURCES[collection]);
    }
    if (eventIds.size > 0)
      for (const { id, source } of specification.events)
        if (eventIds.has(id)) diagnosticSources.add(source);
    if (diagnosticSources.size > 0)
      attributed = dimensionsForTraceSources(diagnosticSources);
  }
  const statusFor = (
    dimension: (typeof PROCESS_COMPARISON_DIMENSIONS)[number],
    exact: ComparisonStatus,
  ): ComparisonStatus => {
    if (!covered.has(dimension)) return exact;
    if (trace.verdict === "different")
      return traceShowsDifference && attributed.has(dimension)
        ? "changed"
        : exact;
    if (
      dimension === "filesystem" &&
      captures.some(hasUnknownFilesystemEffects)
    )
      return exact;
    if (
      trace.verdict === "unknown" &&
      ["changed", "added", "removed"].includes(exact)
    )
      return exact;
    return traceCoversObservedDimension(
      dimension,
      sources,
      captures[0],
      captures[1],
    )
      ? traceStatus
      : exact;
  };
  return {
    terminal: statusFor("terminal", dimensions.terminal),
    interaction: statusFor("interaction", dimensions.interaction),
    exit: statusFor("exit", dimensions.exit),
    filesystem: statusFor("filesystem", dimensions.filesystem),
    process: statusFor("process", dimensions.process),
    ...(dimensions.process_events === undefined
      ? {}
      : {
          process_events: statusFor(
            "process_events",
            dimensions.process_events,
          ),
        }),
  };
};

const comparableProcessTrees = (
  left: ProcessCapture,
  right: ProcessCapture,
): boolean => {
  const leftCoverage = left.process_tree?.coverage;
  const rightCoverage = right.process_tree?.coverage;
  return (
    leftCoverage?.state === "observed" &&
    rightCoverage?.state === "observed" &&
    !processSourceTruncated(left, "process_events") &&
    !processSourceTruncated(right, "process_events") &&
    sameJsonValue(
      [...leftCoverage.observed_kinds].sort(),
      [...rightCoverage.observed_kinds].sort(),
    )
  );
};

const compareDimensions = (
  left: ProcessCapture,
  right: ProcessCapture,
  sameNormalization: boolean,
): ComparisonDimensions => {
  const classify = (
    dimension: Exclude<ProcessComparisonDimension, "process_events">,
    source: ProcessObservationSource,
  ): ComparisonStatus => {
    if (!sameNormalization) return "unknown";
    const truncated =
      processSourceTruncated(left, source) ||
      processSourceTruncated(right, source);
    if (
      dimension === "filesystem" &&
      (truncated ||
        hasUnknownFilesystemEffects(left) ||
        hasUnknownFilesystemEffects(right))
    ) {
      return hasKnownFilesystemDifference(left, right) ? "changed" : "unknown";
    }
    if (
      truncated ||
      hasUnknown(left, dimension) ||
      hasUnknown(right, dimension)
    )
      return "unknown";
    return classifyCollection(
      comparableProcessDimensionObservations(left, dimension),
      comparableProcessDimensionObservations(right, dimension),
    );
  };
  return {
    terminal: classify("terminal", "terminal_rendered"),
    interaction: classify("interaction", "interaction"),
    exit:
      hasUnknown(left, "exit") || hasUnknown(right, "exit")
        ? "unknown"
        : sameJsonValue(
              comparableProcessDimensionObservations(left, "exit"),
              comparableProcessDimensionObservations(right, "exit"),
            )
          ? "unchanged"
          : "changed",
    filesystem: classify("filesystem", "filesystem"),
    process: classify("process", "process"),
    ...(left.process_tree?.coverage.state !== "observed" &&
    right.process_tree?.coverage.state !== "observed"
      ? {}
      : {
          process_events:
            sameNormalization && comparableProcessTrees(left, right)
              ? classifyCollection(
                  comparableProcessDimensionObservations(
                    left,
                    "process_events",
                  ),
                  comparableProcessDimensionObservations(
                    right,
                    "process_events",
                  ),
                )
              : "unknown",
        }),
  };
};

const LEGACY_SAMPLING_LIMITATION =
  "Process trees are sampled and may omit short-lived descendants.";

const comparisonLimitations = (
  left: ProcessCapture,
  right: ProcessCapture,
  sameNormalization: boolean,
): string[] => {
  const captures = [left, right];
  const reasons = new Set<string>();
  for (const capture of captures)
    for (const reason of capture.limitations) reasons.add(reason);
  for (const capture of captures)
    for (const { reason } of capture.residual_unknowns) reasons.add(reason);
  reasons.delete(LEGACY_SAMPLING_LIMITATION);
  if (!sameNormalization) reasons.add("Capture normalization rules differ.");
  for (const capture of captures)
    for (const reason of processTreeCoverageLimitations(capture))
      reasons.add(reason);
  return [...reasons];
};

export function* compareProcessCapturesSteps(
  left: ProcessCapture,
  right: ProcessCapture,
  options: ProcessCaptureComparisonOptions = {},
): Generator<void, ProcessCaptureComparison> {
  assertComparable(left, right, options);
  const sameNormalization = sameJsonValue(
    left.normalization,
    right.normalization,
  );
  const exactDimensions = compareDimensions(left, right, sameNormalization);
  const traceEvaluation =
    options.traceSpecification === undefined
      ? undefined
      : evaluateProcessTraceComparison(left, right, options.traceSpecification);
  const trace = traceEvaluation?.result;
  const dimensions = {
    ...(traceEvaluation === undefined ||
    options.traceSpecification === undefined
      ? exactDimensions
      : applyTraceVerdict(
          exactDimensions,
          options.traceSpecification,
          traceEvaluation,
          [left, right],
        )),
  };
  const timedSources: TimedSources =
    traceEvaluation?.result.verdict === "different" &&
    options.traceSpecification !== undefined
      ? rejectedTimedSources(options.traceSpecification, traceEvaluation)
      : new Map();
  const timedDimensions = dimensionsForTraceSources(
    new Set(timedSources.keys()),
  );
  const ignoredInteractionFields =
    timedSources.get("interaction")?.ignoredFields;
  const firstDivergenceBlocker =
    left.truncated || right.truncated
      ? "Incomplete observations prevent locating the first divergence; unaffected dimensions retain their comparisons."
      : hasUnknownFilesystemEffects(left) || hasUnknownFilesystemEffects(right)
        ? "Unresolved filesystem effects prevent locating the first divergence, even when another change is observed."
        : exactDimensions.process_events === "unknown"
          ? "Incomparable process-tree event coverage prevents locating the first divergence across dimensions."
          : undefined;
  const divergenceCandidates: FoundDivergence[] = [];
  for (const dimension of PROCESS_COMPARISON_DIMENSIONS) {
    if (
      firstDivergenceBlocker !== undefined ||
      dimensions[dimension] === undefined ||
      dimensions[dimension] === "unknown"
    )
      continue;
    if (dimension === "process_events") {
      const candidate = yield* firstProcessTreeDivergence(
        left,
        right,
        dimensions.process_events === "changed" &&
          timedDimensions.has(dimension),
      );
      if (candidate !== null) divergenceCandidates.push(candidate);
      continue;
    }
    const observedLeft = processDimensionObservations(left, dimension);
    const observedRight = processDimensionObservations(right, dimension);
    const timedCandidate =
      (dimensions[dimension] === "unchanged" ||
        dimensions[dimension] === "changed") &&
      timedDimensions.has(dimension)
        ? dimension === "terminal"
          ? yield* firstTerminalDivergence(left, right, timedSources)
          : yield* firstCollectionDivergence(
              dimension,
              timedProcessDimensionObservations(
                left,
                dimension,
                observedLeft,
                timedSources,
              ),
              timedProcessDimensionObservations(
                right,
                dimension,
                observedRight,
                timedSources,
              ),
              observedLeft,
              observedRight,
              dimension === "exit"
                ? undefined
                : timedSources.get(dimension)?.indices,
            )
        : null;
    if (timedCandidate !== null) dimensions[dimension] = "changed";
    if (
      dimension === "interaction" &&
      timedCandidate !== null &&
      trace?.verdict === "different" &&
      ignoredInteractionFields !== undefined &&
      ignoredInteractionFields.length > 0
    ) {
      divergenceCandidates.push(timedCandidate);
      continue;
    }
    const semanticCandidate =
      dimension === "terminal"
        ? yield* firstTerminalDivergence(left, right, null)
        : yield* firstCollectionDivergence(
            dimension,
            comparableProcessDimensionObservations(left, dimension),
            comparableProcessDimensionObservations(right, dimension),
            observedLeft,
            observedRight,
          );
    const firstCandidate = chooseFirstDivergence([
      semanticCandidate,
      timedCandidate,
    ]);
    if (firstCandidate.status === "found")
      divergenceCandidates.push(firstCandidate);
  }
  const observedFirstDivergence = chooseFirstDivergence(
    divergenceCandidates.filter(
      (candidate) =>
        trace?.verdict !== "equivalent" ||
        dimensions[candidate.dimension] !== "unchanged",
    ),
  );
  const firstDivergence =
    firstDivergenceBlocker !== undefined
      ? ({ status: "unknown", reason: firstDivergenceBlocker } as const)
      : trace?.verdict === "equivalent" &&
          deriveProcessComparisonStatus(
            comparedDimensionStatuses(dimensions),
          ) === "unchanged"
        ? ({ status: "none" } as const)
        : observedFirstDivergence.status === "found"
          ? observedFirstDivergence
          : trace?.verdict === "different" || trace?.verdict === "unknown"
            ? ({
                status: "unknown",
                reason:
                  "The declared trace differs or has insufficient journal evidence; per-source observations cannot locate its first cross-source divergence.",
              } as const)
            : !sameNormalization ||
                left.residual_unknowns.length > 0 ||
                right.residual_unknowns.length > 0
              ? ({
                  status: "unknown",
                  reason:
                    "Residual unknowns prevent proving that no divergence occurred.",
                } as const)
              : observedFirstDivergence;
  const observedStatus = deriveProcessComparisonStatus(
    comparedDimensionStatuses(dimensions),
  );
  return {
    status: observedStatus,
    ...dimensions,
    first_divergence: firstDivergence,
    ...(trace === undefined ? {} : { trace }),
    limitations: comparisonLimitations(left, right, sameNormalization),
  };
}

export const compareProcessCaptures = (
  left: ProcessCapture,
  right: ProcessCapture,
  options: ProcessCaptureComparisonOptions = {},
): ProcessCaptureComparison => {
  const steps = compareProcessCapturesSteps(left, right, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
