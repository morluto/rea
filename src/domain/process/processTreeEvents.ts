import { z } from "zod";

import {
  knownCoverageStatusSchema,
  type KnownCoverageStatus,
} from "../coverage.js";
import { knownCoverage } from "../coverageAccumulator.js";

export const PROCESS_TREE_EVENT_KINDS = ["spawn", "exec", "exit"] as const;
export const PROCESS_TREE_ROOT = 1;

const instanceSchema = z.int().positive();
const relatedProcessSchema = z
  .union([instanceSchema, z.enum(["external", "unknown"])])
  .describe(
    "A capture-local process instance, a process outside the observed tree, or an identity that was not established.",
  );
export type RelatedProcess = z.infer<typeof relatedProcessSchema>;

const eventShape = {
  sequence: z.int().nonnegative(),
  at_ms: z.int().nonnegative(),
  process: instanceSchema.describe(
    "Capture-local process instance. The launched root is 1. A reused PID receives a new instance.",
  ),
};

const processTreeEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...eventShape,
    kind: z.literal("spawn"),
    basis: z.literal("reported"),
    creator: relatedProcessSchema,
    pid: z.int().positive().optional(),
  }),
  z.strictObject({
    ...eventShape,
    kind: z.literal("exec"),
    basis: z.literal("reported"),
    image: z.string(),
  }),
  z.strictObject({
    ...eventShape,
    kind: z.literal("exit"),
    basis: z.literal("reported"),
    parent: relatedProcessSchema,
    parent_endpoint_difference: z
      .strictObject({
        basis: z.literal("derived"),
        creator: instanceSchema,
      })
      .optional()
      .describe(
        "The reported creator and exit parent differ. The exit timestamp identifies the parent observation; intermediate parent history is unknown.",
      ),
  }),
]);
export type ProcessTreeEvent = Readonly<z.infer<typeof processTreeEventSchema>>;

export const reportedProcessTreeEvent = (event: ProcessTreeEvent) => {
  if (event.kind !== "exit") return event;
  const { parent_endpoint_difference: _difference, ...reported } = event;
  return reported;
};

export const processTreeGapSchema = z.enum([
  "target_start_unobserved",
  "records_lost",
  "record_limit",
  "cpu_set_changed",
  "privileged_exec",
  "missing_history",
  "capture_interrupted",
]);
export type ProcessTreeGap = z.infer<typeof processTreeGapSchema>;

const processTreeUnavailableReasonSchema = z.enum([
  "unsupported_host",
  "observer_missing",
  "observer_invalid",
  "observation_denied",
  "observer_failed",
]);
export type ProcessTreeUnavailableReason = z.infer<
  typeof processTreeUnavailableReasonSchema
>;

const processTreeCoverageSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("unavailable"),
    reason: processTreeUnavailableReasonSchema,
    detail: z.string().min(1),
  }),
  z.strictObject({
    state: z.literal("observed"),
    source: z.literal("linux_perf_task_events"),
    completeness: knownCoverageStatusSchema.describe(
      "Coverage of reported task records for the listed event kinds.",
    ),
    observed_kinds: z
      .array(z.enum(PROCESS_TREE_EVENT_KINDS))
      .length(PROCESS_TREE_EVENT_KINDS.length),
    parent_history: z.strictObject({
      scope: z.literal("endpoints_only"),
      unresolved_endpoints: z.boolean(),
    }),
    start_ms: z.int().nonnegative(),
    end_ms: z.int().nonnegative(),
    lost_records: z.int().nonnegative(),
    omitted_records: z.int().nonnegative(),
    gaps: z.array(processTreeGapSchema),
  }),
]);
type ProcessTreeCoverage = Readonly<z.infer<typeof processTreeCoverageSchema>>;

export const processTreeObservationSchema = z
  .strictObject({
    coverage: processTreeCoverageSchema,
    events: z.array(processTreeEventSchema),
  })
  .describe(
    "Reported spawn, exec and exit records for descendants of the launched root, separate from process_samples. An absent field means the capture had no event observer. Complete coverage applies to the reported event kinds from the target's first exec through settlement. Parent history identifies endpoints and leaves intermediate adoptions unknown. Root exit stays in exit and cleanup is excluded.",
  );
export type ProcessTreeObservation = Readonly<
  z.infer<typeof processTreeObservationSchema>
>;

export const processTreeCompleteness = (
  gaps: readonly ProcessTreeGap[],
): KnownCoverageStatus => knownCoverage(gaps.length === 0);

export const processTreeComplete = (
  tree: ProcessTreeObservation | undefined,
): boolean =>
  tree?.coverage.state === "observed" &&
  tree.coverage.completeness === "complete";

const coverageIssue = (tree: ProcessTreeObservation): string | undefined => {
  const { coverage, events } = tree;
  if (coverage.state === "unavailable")
    return events.length === 0
      ? undefined
      : "an unavailable observer cannot report events";
  if (new Set(coverage.gaps).size !== coverage.gaps.length)
    return "gap reasons must be unique";
  if (coverage.completeness !== processTreeCompleteness(coverage.gaps))
    return "completeness must follow from the reported gaps";
  if (coverage.gaps.includes("records_lost") !== coverage.lost_records > 0)
    return "lost records must agree with the reported gaps";
  if (coverage.gaps.includes("record_limit") !== coverage.omitted_records > 0)
    return "omitted records must agree with the reported gaps";
  if (coverage.end_ms < coverage.start_ms)
    return "the observed interval must not end before it starts";
  const kinds = new Set(coverage.observed_kinds);
  if (
    coverage.observed_kinds.length !== PROCESS_TREE_EVENT_KINDS.length ||
    PROCESS_TREE_EVENT_KINDS.some((kind) => !kinds.has(kind))
  )
    return "Linux event coverage requires each reported event kind exactly once";
  return events.every(
    ({ at_ms, kind }) =>
      kinds.has(kind) && at_ms >= coverage.start_ms && at_ms <= coverage.end_ms,
  )
    ? undefined
    : "events must have an observed kind and fall inside the observed interval";
};

export const processTreeIssue = (
  tree: ProcessTreeObservation,
  pidsNormalized: boolean | undefined,
): string | undefined => {
  const invalidCoverage = coverageIssue(tree);
  if (invalidCoverage !== undefined) return invalidCoverage;
  const complete = processTreeComplete(tree);
  const unresolvedEndpoints =
    tree.coverage.state === "observed" &&
    tree.coverage.parent_history.unresolved_endpoints;
  const spawned = new Set<number>([PROCESS_TREE_ROOT]);
  const seen = new Set<number>([PROCESS_TREE_ROOT]);
  const exited = new Set<number>();
  const creators = new Map<number, RelatedProcess>();
  let previous = 0;
  for (const [index, event] of tree.events.entries()) {
    if (event.sequence !== index)
      return "event sequence must be contiguous from zero";
    if (event.at_ms < previous) return "event timestamps must be ordered";
    previous = event.at_ms;
    if (exited.has(event.process))
      return "a process instance cannot act after its exit";
    if (event.kind === "spawn") {
      if (seen.has(event.process))
        return "a process instance can be spawned only once";
      if (typeof event.creator === "number" && exited.has(event.creator))
        return "a process instance cannot create a child after its exit";
      if (pidsNormalized !== undefined && pidsNormalized === "pid" in event)
        return "spawn PIDs must be withheld exactly when PID normalization is selected";
      spawned.add(event.process);
      creators.set(event.process, event.creator);
    } else if (complete && !spawned.has(event.process))
      return "complete coverage requires the spawn of every process instance";
    seen.add(event.process);
    const reference =
      event.kind === "spawn"
        ? event.creator
        : event.kind === "exit"
          ? event.parent
          : undefined;
    if (reference === event.process)
      return "a process instance cannot be its own parent";
    if (typeof reference === "number" && !seen.has(reference))
      return "related processes must reference an observed instance";
    if (reference === "unknown") {
      if (complete)
        return "complete coverage cannot contain an unknown relationship";
      if (!unresolvedEndpoints)
        return "unknown relationships require unresolved parent endpoints";
    }
    if (event.kind === "exit") {
      if (event.process === PROCESS_TREE_ROOT)
        return "root exit belongs to the capture exit observation";
      const difference = event.parent_endpoint_difference;
      if (
        difference !== undefined &&
        (creators.get(event.process) !== difference.creator ||
          event.parent === "unknown" ||
          difference.creator === event.parent)
      )
        return "a derived parent endpoint difference requires a recorded creator and a different exit parent";
      exited.add(event.process);
    }
  }
  return undefined;
};

const compareLineage = (left: readonly number[], right: readonly number[]) => {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
};

export const processTreeHistories = (
  tree: ProcessTreeObservation | undefined,
) => {
  const lineages = new Map<number, readonly number[]>([
    [PROCESS_TREE_ROOT, []],
  ]);
  const children = new Map<RelatedProcess, number>();
  const histories = new Map<number, ProcessTreeEvent[]>();
  for (const event of tree?.events ?? []) {
    if (event.kind === "spawn") {
      const ordinal = (children.get(event.creator) ?? 0) + 1;
      children.set(event.creator, ordinal);
      const creator =
        typeof event.creator === "number"
          ? lineages.get(event.creator)
          : undefined;
      if (creator !== undefined)
        lineages.set(event.process, [...creator, ordinal]);
    }
    const history = histories.get(event.process);
    if (history === undefined) histories.set(event.process, [event]);
    else history.push(event);
  }
  const name = (reference: RelatedProcess): string => {
    if (typeof reference === "string") return reference;
    const lineage = lineages.get(reference);
    return lineage === undefined ? "unknown" : ["root", ...lineage].join(".");
  };
  return [...histories]
    .map(([process, events]) => {
      const observed = {
        process: name(process),
        at_ms: events[0]?.at_ms ?? 0,
        events,
      };
      const projected = {
        ...observed,
        events: observed.events
          .map(reportedProcessTreeEvent)
          .map(({ sequence: _sequence, process: _process, ...event }) => {
            switch (event.kind) {
              case "spawn": {
                const { pid: _pid, ...spawn } = event;
                return { ...spawn, creator: name(event.creator) };
              }
              case "exec":
                return event;
              case "exit":
                return { ...event, parent: name(event.parent) };
            }
          }),
      };
      return {
        lineage: lineages.get(process) ?? [Number.MAX_SAFE_INTEGER, process],
        history: { observed, projected },
      };
    })
    .sort((left, right) => compareLineage(left.lineage, right.lineage))
    .map(({ history }) => history);
};

type ProcessTreeHistoryProjection = ReturnType<
  typeof processTreeHistories
>[number]["projected"];

export const comparableProcessTreeHistory = ({
  at_ms: _atMs,
  events,
  ...history
}: ProcessTreeHistoryProjection) => ({
  ...history,
  events: events.map(({ at_ms: _eventAtMs, ...facts }) => facts),
});

export const comparableProcessTreeHistories = (
  tree: ProcessTreeObservation | undefined,
) =>
  processTreeHistories(tree).map(({ projected }) =>
    comparableProcessTreeHistory(projected),
  );

const GAP_DESCRIPTIONS = {
  target_start_unobserved: "the target's first exec was not observed",
  records_lost: "the kernel dropped records",
  record_limit: "records beyond the retention limit were omitted",
  cpu_set_changed: "the online CPU set changed",
  privileged_exec:
    "the kernel stopped observing a process at a privileged exec",
  missing_history: "a process appeared without its spawn",
  capture_interrupted: "observation stopped before settlement",
} as const satisfies Record<ProcessTreeGap, string>;

export const processTreeLimitation = (tree: ProcessTreeObservation): string => {
  const { coverage } = tree;
  if (coverage.state === "unavailable")
    return `Process-tree events were not observed: ${coverage.detail}`;
  const limitations = [
    "Process-tree parent history is limited to the reported creator and exit parent. Intermediate adoptions are unknown.",
  ];
  if (coverage.parent_history.unresolved_endpoints)
    limitations.push("Some process parent endpoints could not be established.");
  if (coverage.completeness === "partial")
    limitations.push(
      `Process-tree event coverage is partial: ${coverage.gaps.map((gap) => GAP_DESCRIPTIONS[gap]).join("; ")}.`,
    );
  return limitations.join(" ");
};
