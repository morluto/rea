import { appendToMapList } from "../appendToMapList.js";
import { consumeCount, countValues } from "../valueCounts.js";
import { z } from "zod";

import type { JsonValue } from "../jsonValue.js";
import type { ProcessCapture } from "./processCaptureParsing.js";
import { processSourceTruncated } from "./processCaptureCoverage.js";
import {
  comparableProcessObservationPayload,
  processObservationLocationSchema,
  projectProcessObservation,
  type ProcessObservationLocation,
  type ProcessObservationSource,
} from "./processObservation.js";
import {
  canonicalTraceJson,
  processTraceCardinalityBounds,
  processTraceIdentifierSchema,
  type ProcessTraceSpecification,
} from "./processTraceSpecification.js";

const matchedEventSchema = z.strictObject({
  event_id: processTraceIdentifierSchema,
  location: processObservationLocationSchema,
});

const sideResultShape = {
  satisfied_constraints: z.array(z.string()),
  raw_trace: z.array(matchedEventSchema),
};

const sideResultSchema = z.union([
  z.strictObject({
    ...sideResultShape,
    status: z.literal("pass"),
    matched_variant: processTraceIdentifierSchema.nullable(),
  }),
  z.strictObject({
    ...sideResultShape,
    status: z.enum(["fail", "unknown"]),
    matched_variant: z.null(),
  }),
]);

const diagnosticSchema = z.strictObject({
  kind: z.enum([
    "journal",
    "predicate",
    "cardinality",
    "edge",
    "prefix",
    "suffix",
    "trace",
  ]),
  side: z.enum(["left", "right"]),
  message: z.string(),
  event_ids: z.array(processTraceIdentifierSchema),
  locations: z.array(processObservationLocationSchema),
});

export const processTraceComparisonResultSchema = z.strictObject({
  verdict: z.enum(["equivalent", "different", "nonconforming", "unknown"]),
  left: sideResultSchema,
  right: sideResultSchema,
  diagnostic: diagnosticSchema.nullable(),
});
export type ProcessTraceComparisonResult = z.infer<
  typeof processTraceComparisonResultSchema
>;

type TraceRecord = {
  readonly source: ProcessObservationSource;
  readonly payload: JsonValue;
  readonly location: ProcessObservationLocation;
};

const scopesFor = (
  sources: ReadonlySet<ProcessObservationSource>,
): ReadonlySet<string> =>
  new Set(
    [...sources].map((source) => {
      if (source.startsWith("terminal_")) return "terminal";
      if (source === "lifecycle") return "exit";
      if (source === "filesystem") return "filesystem";
      if (source === "process" || source === "process_events") return source;
      return "interaction";
    }),
  );

const unknownSide = (
  rawTrace: z.infer<typeof matchedEventSchema>[] = [],
): z.infer<typeof sideResultSchema> => ({
  status: "unknown",
  matched_variant: null,
  satisfied_constraints: [],
  raw_trace: rawTrace,
});

export type PredicateRejection = Pick<TraceRecord, "source" | "location">;

export type EvaluatedSide = {
  readonly result: z.infer<typeof sideResultSchema>;
  readonly diagnostic: Omit<z.infer<typeof diagnosticSchema>, "side"> | null;
  readonly rejectedPredicates: readonly PredicateRejection[];
};

type FailureInput = {
  readonly kind: z.infer<typeof diagnosticSchema>["kind"];
  readonly message: string;
  readonly eventIds: readonly string[];
  readonly locations: readonly ProcessObservationLocation[];
  readonly rawTrace: z.infer<typeof matchedEventSchema>[];
};

const failure = (
  input: FailureInput,
  rejectedPredicates: readonly PredicateRejection[] = [],
): EvaluatedSide => ({
  result: {
    status: "fail",
    matched_variant: null,
    satisfied_constraints: [],
    raw_trace: input.rawTrace,
  },
  diagnostic: {
    kind: input.kind,
    message: input.message,
    event_ids: [...input.eventIds],
    locations: [...input.locations],
  },
  rejectedPredicates,
});

const unknownCrossSourceOrder = (
  input: Omit<FailureInput, "message">,
): EvaluatedSide => ({
  result: unknownSide(input.rawTrace),
  diagnostic: {
    kind: input.kind,
    message:
      "Process-tree events are recorded separately, so their order relative to other observations is unknown.",
    event_ids: [...input.eventIds],
    locations: [...input.locations],
  },
  rejectedPredicates: [],
});

type FiniteTraceLanguage = Extract<
  ProcessTraceSpecification["language"],
  { readonly kind: "finite_traces" }
>;

type FiniteTraceEvaluation =
  | { readonly status: "pass"; readonly variant: string }
  | {
      readonly status: "fail";
      readonly matchedPrefix: number;
      readonly eventIds: readonly string[];
      readonly locationIndexes: readonly number[];
    };

const finiteTraceOmissions = (
  ids: readonly string[],
  tokens: FiniteTraceLanguage["variants"][number]["trace"],
): readonly string[] | undefined => {
  let observed = 0;
  const missing: string[] = [];
  for (const token of tokens) {
    const remaining = countValues(
      typeof token === "string" ? [token] : token.unordered,
    );
    while (observed < ids.length) {
      const id = ids[observed];
      if (id === undefined || !consumeCount(remaining, id)) break;
      observed++;
    }
    for (const [id, count] of remaining)
      for (let index = 0; index < count; index++) missing.push(id);
  }
  return observed === ids.length && missing.length > 0 ? missing : undefined;
};

const evaluateFiniteTrace = (
  ids: readonly string[],
  language: FiniteTraceLanguage,
): FiniteTraceEvaluation => {
  let bestPrefix = -1;
  const bestEventIds = new Set<string>();
  const bestLocationIndexes = new Set<number>();

  const recordMismatch = (
    offset: number,
    missing: readonly string[],
    unexpected: readonly { readonly id: string; readonly index: number }[],
  ): void => {
    if (offset > bestPrefix) {
      bestPrefix = offset;
      bestEventIds.clear();
      bestLocationIndexes.clear();
    }
    if (offset !== bestPrefix) return;
    for (const eventId of missing) bestEventIds.add(eventId);
    for (const { id, index } of unexpected) {
      bestEventIds.add(id);
      bestLocationIndexes.add(index);
    }
  };

  for (const variant of language.variants) {
    let offset = 0;
    let mismatched = false;
    for (const token of variant.trace) {
      const expected = typeof token === "string" ? [token] : token.unordered;
      const actual = ids.slice(offset, offset + expected.length);
      const remaining = countValues(expected);
      const unexpected: Array<{ readonly id: string; readonly index: number }> =
        [];
      for (const [index, eventId] of actual.entries())
        if (!consumeCount(remaining, eventId))
          unexpected.push({ id: eventId, index: offset + index });
      const missing = [...remaining].flatMap(([eventId, count]) =>
        Array.from({ length: count }, () => eventId),
      );
      if (
        missing.length > 0 ||
        unexpected.length > 0 ||
        actual.length < expected.length
      ) {
        const omitted = finiteTraceOmissions(ids, variant.trace);
        recordMismatch(
          offset,
          omitted ?? missing,
          omitted === undefined ? unexpected : [],
        );
        mismatched = true;
        break;
      }
      offset += expected.length;
    }

    if (mismatched) continue;
    if (offset === ids.length) return { status: "pass", variant: variant.id };
    const unexpected = ids[offset];
    recordMismatch(
      offset,
      [],
      unexpected === undefined ? [] : [{ id: unexpected, index: offset }],
    );
  }

  return {
    status: "fail",
    matchedPrefix: Math.max(0, bestPrefix),
    eventIds: [...bestEventIds],
    locationIndexes: [...bestLocationIndexes],
  };
};

type MatchedTrace = {
  readonly rawTrace: z.infer<typeof matchedEventSchema>[];
  readonly locationsById: ReadonlyMap<string, ProcessObservationLocation[]>;
};

const isProcessTreeLocation = (location: ProcessObservationLocation): boolean =>
  location.collection === "process_tree_events";

const mixedTraceOrder = (
  { rawTrace }: MatchedTrace,
  specification: ProcessTraceSpecification,
) => {
  const treeEntry = rawTrace.find(({ location }) =>
    isProcessTreeLocation(location),
  );
  const journalEntry = rawTrace.find(
    ({ location }) => !isProcessTreeLocation(location),
  );
  if (treeEntry === undefined || journalEntry === undefined) return null;
  return {
    processEventIds: new Set(
      specification.events.flatMap(({ source, id }) =>
        source === "process_events" ? [id] : [],
      ),
    ),
    locations: [treeEntry.location, journalEntry.location],
    eventIds: [treeEntry.event_id, journalEntry.event_id],
  };
};

type MixedTraceOrder = NonNullable<ReturnType<typeof mixedTraceOrder>>;

const evaluateMixedFiniteTrace = (
  ids: readonly string[],
  language: FiniteTraceLanguage,
  order: MixedTraceOrder,
): FiniteTraceEvaluation | { readonly status: "unknown" } => {
  const streams = [true, false].map((treeStream) => {
    const belongs = (id: string) =>
      order.processEventIds.has(id) === treeStream;
    const entries = ids.flatMap((id, index) =>
      belongs(id) ? [{ id, index }] : [],
    );
    return { belongs, entries, ids: entries.map(({ id }) => id) };
  });
  let compatible = false;
  let bestPrefix = -1;
  const eventIds = new Set<string>();
  const locationIndexes = new Set<number>();
  for (const variant of language.variants) {
    if (compatible && variant.trace.length > 1) continue;
    const projections = streams.map((stream) => {
      const trace = variant.trace.flatMap((token) => {
        const events = (
          typeof token === "string" ? [token] : token.unordered
        ).filter(stream.belongs);
        return events.length === 0 ? [] : [{ unordered: events }];
      });
      return {
        stream,
        evaluation: evaluateFiniteTrace(stream.ids, {
          kind: "finite_traces",
          variants: [{ id: variant.id, trace }],
        }),
      };
    });
    if (projections.every(({ evaluation }) => evaluation.status === "pass")) {
      if (variant.trace.length === 1)
        return { status: "pass", variant: variant.id };
      compatible = true;
      continue;
    }
    const prefix = projections.reduce(
      (count, { stream, evaluation }) =>
        count +
        (evaluation.status === "pass"
          ? stream.ids.length
          : evaluation.matchedPrefix),
      0,
    );
    if (prefix < bestPrefix) continue;
    if (prefix > bestPrefix) {
      bestPrefix = prefix;
      eventIds.clear();
      locationIndexes.clear();
    }
    for (const { stream, evaluation } of projections) {
      if (evaluation.status === "pass") continue;
      for (const id of evaluation.eventIds) eventIds.add(id);
      for (const index of evaluation.locationIndexes) {
        const original = stream.entries[index];
        if (original !== undefined) locationIndexes.add(original.index);
      }
    }
  }
  return compatible
    ? { status: "unknown" }
    : {
        status: "fail",
        matchedPrefix: Math.max(0, bestPrefix),
        eventIds: [...eventIds],
        locationIndexes: [...locationIndexes],
      };
};

const collectRecords = (
  capture: ProcessCapture,
  sources: ReadonlySet<ProcessObservationSource>,
): readonly TraceRecord[] => {
  const records: TraceRecord[] = [];
  for (const location of capture.event_journal) {
    const record = projectProcessObservation(capture, location);
    if (record !== null && sources.has(record.source))
      records.push({
        source: record.source,
        payload: record.payload,
        location,
      });
  }
  return records;
};

const matchRecords = (
  records: readonly TraceRecord[],
  specification: ProcessTraceSpecification,
): {
  readonly trace: MatchedTrace;
  readonly rejectedPredicates: readonly PredicateRejection[];
  readonly failure: EvaluatedSide | null;
} => {
  const rawTrace: z.infer<typeof matchedEventSchema>[] = [];
  const diagnosticTrace: z.infer<typeof matchedEventSchema>[] = [];
  const locationsById = new Map<string, ProcessObservationLocation[]>();
  const ignoredFieldsBySource = new Map<
    ProcessObservationSource,
    readonly string[]
  >();
  const eventsByKey = new Map<
    string,
    ProcessTraceSpecification["events"][number]
  >();
  for (const event of specification.events) {
    const ignoredFields = event.ignore_fields ?? [];
    ignoredFieldsBySource.set(event.source, ignoredFields);
    eventsByKey.set(
      `${event.source}\0${canonicalTraceJson(
        comparableProcessObservationPayload(event.exact, ignoredFields),
      )}`,
      event,
    );
  }
  const rejectedPredicates: PredicateRejection[] = [];
  for (const record of records) {
    const match = eventsByKey.get(
      `${record.source}\0${canonicalTraceJson(
        comparableProcessObservationPayload(
          record.payload,
          ignoredFieldsBySource.get(record.source),
        ),
      )}`,
    );
    if (match === undefined)
      rejectedPredicates.push({
        source: record.source,
        location: record.location,
      });
    else {
      rawTrace.push({ event_id: match.id, location: record.location });
      appendToMapList(locationsById, match.id, record.location);
      if (rejectedPredicates.length === 0)
        diagnosticTrace.push({ event_id: match.id, location: record.location });
    }
  }
  const first = rejectedPredicates[0];
  return {
    trace: { rawTrace, locationsById },
    rejectedPredicates,
    failure:
      first === undefined
        ? null
        : failure(
            {
              kind: "predicate",
              message:
                "Observed event does not match any declared exact predicate.",
              eventIds: [],
              locations: [first.location],
              rawTrace: diagnosticTrace,
            },
            rejectedPredicates,
          ),
  };
};

const unionRejectedPredicates = (
  ...groups: readonly (readonly PredicateRejection[])[]
): readonly PredicateRejection[] => {
  const rejected: PredicateRejection[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const item of group) {
      const key = `${item.source}\0${item.location.collection}:${String(item.location.index)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rejected.push(item);
    }
  }
  return rejected;
};

const rejectedFromLocations = (
  trace: MatchedTrace,
  specification: ProcessTraceSpecification,
  locations: readonly ProcessObservationLocation[],
): readonly PredicateRejection[] => {
  const sourceById = new Map(
    specification.events.map(({ id, source }) => [id, source]),
  );
  const wanted = new Set(
    locations.map(({ collection, index }) => `${collection}:${String(index)}`),
  );
  const rejected: PredicateRejection[] = [];
  const seen = new Set<string>();
  for (const { event_id, location } of trace.rawTrace) {
    const key = `${location.collection}:${String(location.index)}`;
    if (!wanted.has(key) || seen.has(key)) continue;
    const source = sourceById.get(event_id);
    if (source === undefined) continue;
    seen.add(key);
    rejected.push({ source, location });
  }
  return rejected;
};

const cardinalityFailure = (
  trace: MatchedTrace,
  specification: ProcessTraceSpecification,
): EvaluatedSide | null => {
  let first: EvaluatedSide | null = null;
  const rejected: PredicateRejection[] = [];
  for (const event of specification.events) {
    const [minimum, maximum] = processTraceCardinalityBounds(event.cardinality);
    const locations = trace.locationsById.get(event.id) ?? [];
    if (locations.length < minimum || locations.length > maximum) {
      for (const location of locations) {
        rejected.push({ source: event.source, location });
      }
      first ??= failure(
        {
          kind: "cardinality",
          message: `${event.id} observed ${String(locations.length)} times; expected ${String(minimum)}..${String(maximum)}.`,
          eventIds: [event.id],
          locations,
          rawTrace: trace.rawTrace,
        },
        [],
      );
    }
  }
  return first === null ? null : { ...first, rejectedPredicates: rejected };
};

type PartialOrderLanguage = Extract<
  ProcessTraceSpecification["language"],
  { readonly kind: "partial_order" }
>;

const evaluateOrderingConstraints = (
  trace: MatchedTrace,
  specification: ProcessTraceSpecification,
  language: PartialOrderLanguage,
): {
  readonly failure: EvaluatedSide | null;
  readonly uncertainty: EvaluatedSide | null;
  readonly satisfied: string[];
} => {
  const satisfied: string[] = [];
  const failures: Array<FailureInput & { readonly missingEvent: boolean }> = [];
  let uncertainty: EvaluatedSide | null = null;
  const ordered = (
    left: ProcessObservationLocation,
    right: ProcessObservationLocation,
    eventIds: readonly string[],
  ): boolean => {
    if (isProcessTreeLocation(left) === isProcessTreeLocation(right))
      return true;
    uncertainty ??= unknownCrossSourceOrder({
      kind: "edge",
      eventIds,
      locations: [left, right],
      rawTrace: trace.rawTrace,
    });
    return false;
  };
  for (const edge of language.happens_before) {
    const before = trace.locationsById.get(edge.before) ?? [];
    const after = trace.locationsById.get(edge.after) ?? [];
    const lastBefore = before.at(-1);
    const firstAfter = after[0];
    if (
      lastBefore !== undefined &&
      firstAfter !== undefined &&
      !ordered(lastBefore, firstAfter, [edge.before, edge.after])
    )
      continue;
    if (lastBefore === undefined && firstAfter !== undefined)
      failures.push({
        kind: "edge",
        message: `${edge.before} is required when ${edge.after} occurs.`,
        eventIds: [edge.before, edge.after],
        locations: [firstAfter],
        rawTrace: trace.rawTrace,
        missingEvent: true,
      });
    else if (
      lastBefore !== undefined &&
      firstAfter !== undefined &&
      lastBefore.capture_order >= firstAfter.capture_order
    )
      failures.push({
        kind: "edge",
        message: `${edge.before} must happen before ${edge.after}.`,
        eventIds: [edge.before, edge.after],
        locations: [lastBefore, firstAfter],
        rawTrace: trace.rawTrace,
        missingEvent: false,
      });
    else satisfied.push(`happens_before:${edge.before}:${edge.after}`);
  }
  for (const constraint of language.not_before) {
    const events = trace.locationsById.get(constraint.event) ?? [];
    const anchors = trace.locationsById.get(constraint.anchor) ?? [];
    const firstEvent = events[0];
    const firstAnchor = anchors[0];
    if (
      firstEvent !== undefined &&
      firstAnchor !== undefined &&
      !ordered(firstEvent, firstAnchor, [constraint.event, constraint.anchor])
    )
      continue;
    if (firstEvent !== undefined && firstAnchor === undefined)
      failures.push({
        kind: "edge",
        message: `${constraint.anchor} is required when ${constraint.event} occurs.`,
        eventIds: [constraint.event, constraint.anchor],
        locations: [firstEvent],
        rawTrace: trace.rawTrace,
        missingEvent: true,
      });
    else if (
      firstEvent !== undefined &&
      firstAnchor !== undefined &&
      firstEvent.capture_order < firstAnchor.capture_order
    )
      failures.push({
        kind: "edge",
        message: `${constraint.event} must not occur before ${constraint.anchor}.`,
        eventIds: [constraint.event, constraint.anchor],
        locations: [firstEvent, firstAnchor],
        rawTrace: trace.rawTrace,
        missingEvent: false,
      });
    else satisfied.push(`not_before:${constraint.event}:${constraint.anchor}`);
  }
  if (failures.length === 0) return { failure: null, uncertainty, satisfied };
  const unique = <T>(values: readonly T[], key: (value: T) => string): T[] => [
    ...new Map(values.map((value) => [key(value), value])).values(),
  ];
  const locations = unique(
    failures.flatMap(({ locations }) => locations),
    ({ collection, index }) => `${collection}:${String(index)}`,
  );
  const rejectedLocations = unique(
    failures
      .filter(({ missingEvent }) => !missingEvent)
      .flatMap(({ locations }) => locations),
    ({ collection, index }) => `${collection}:${String(index)}`,
  );
  return {
    failure: failure(
      {
        kind: "edge",
        message: failures.map(({ message }) => message).join(" "),
        eventIds: unique(
          failures.flatMap(({ eventIds }) => eventIds),
          String,
        ),
        locations,
        rawTrace: trace.rawTrace,
      },
      rejectedFromLocations(trace, specification, rejectedLocations),
    ),
    uncertainty,
    satisfied,
  };
};

const evaluateBoundary = (
  trace: MatchedTrace,
  specification: ProcessTraceSpecification,
  kind: "prefix" | "suffix",
  expected: readonly string[],
  order: MixedTraceOrder | null,
): EvaluatedSide | null => {
  if (expected.length === 0) return null;
  const groups =
    order === null
      ? [{ observed: trace.rawTrace, required: expected }]
      : [true, false].map((treeStream) => ({
          observed: trace.rawTrace.filter(
            ({ location }) => isProcessTreeLocation(location) === treeStream,
          ),
          required: expected.filter(
            (id) => order.processEventIds.has(id) === treeStream,
          ),
        }));
  for (const { observed, required } of groups) {
    if (required.length === 0) continue;
    const actual =
      kind === "prefix"
        ? observed.slice(0, required.length)
        : observed.slice(-required.length);
    if (
      canonicalTraceJson(actual.map(({ event_id }) => event_id)) ===
      canonicalTraceJson(required)
    )
      continue;
    const locations = actual.map(({ location }) => location);
    const presentIds = new Set(trace.rawTrace.map(({ event_id }) => event_id));
    const sourceById = new Map(
      specification.events.map(({ id, source }) => [id, source]),
    );
    const rejectedLocations = actual.flatMap(
      ({ event_id, location }, index) => {
        const requiredId = required[index];
        if (event_id === requiredId) return [];
        if (requiredId !== undefined && presentIds.has(requiredId))
          return [location];
        const requiredSource =
          requiredId === undefined ? undefined : sourceById.get(requiredId);
        const observedSource = sourceById.get(event_id);
        return requiredSource !== undefined && requiredSource === observedSource
          ? [location]
          : [];
      },
    );
    return failure(
      {
        kind,
        message: `Observed trace does not satisfy the declared ${kind}.`,
        eventIds: expected,
        locations,
        rawTrace: trace.rawTrace,
      },
      rejectedFromLocations(trace, specification, rejectedLocations),
    );
  }
  return order === null
    ? null
    : unknownCrossSourceOrder({
        kind,
        eventIds: expected,
        locations: order.locations,
        rawTrace: trace.rawTrace,
      });
};

const evaluatePartialOrder = (
  trace: MatchedTrace,
  specification: ProcessTraceSpecification,
  language: PartialOrderLanguage,
  order: MixedTraceOrder | null,
): EvaluatedSide => {
  const ordering = evaluateOrderingConstraints(trace, specification, language);
  if (ordering.failure !== null) return ordering.failure;
  const prefix = evaluateBoundary(
    trace,
    specification,
    "prefix",
    language.prefix,
    order,
  );
  if (prefix?.result.status === "fail") return prefix;
  const suffix = evaluateBoundary(
    trace,
    specification,
    "suffix",
    language.suffix,
    order,
  );
  if (suffix?.result.status === "fail") return suffix;
  const uncertain = ordering.uncertainty ?? prefix ?? suffix;
  if (uncertain !== null) return uncertain;
  const satisfied = ordering.satisfied;
  satisfied.push(
    ...language.unordered_groups.map(
      ({ events }) => `unordered:${events.join(":")}`,
    ),
  );
  if (language.prefix.length > 0)
    satisfied.push(`prefix:${language.prefix.join(":")}`);
  if (language.suffix.length > 0)
    satisfied.push(`suffix:${language.suffix.join(":")}`);
  return {
    result: {
      status: "pass",
      matched_variant: null,
      satisfied_constraints: satisfied,
      raw_trace: trace.rawTrace,
    },
    rejectedPredicates: [],
    diagnostic: null,
  };
};

const evaluateMatchedTrace = (
  trace: MatchedTrace,
  specification: ProcessTraceSpecification,
): EvaluatedSide => {
  const invalidCardinality = cardinalityFailure(trace, specification);
  const language = evaluateTraceLanguage(trace, specification);
  const rejectedPredicates = unionRejectedPredicates(
    invalidCardinality?.rejectedPredicates ?? [],
    language.rejectedPredicates,
  );
  if (invalidCardinality !== null)
    return { ...invalidCardinality, rejectedPredicates };
  return { ...language, rejectedPredicates };
};

const evaluateTraceLanguage = (
  trace: MatchedTrace,
  specification: ProcessTraceSpecification,
): EvaluatedSide => {
  const order = mixedTraceOrder(trace, specification);
  if (specification.language.kind === "partial_order")
    return evaluatePartialOrder(
      trace,
      specification,
      specification.language,
      order,
    );
  const ids = trace.rawTrace.map(({ event_id }) => event_id);
  let evaluation: FiniteTraceEvaluation;
  if (order === null)
    evaluation = evaluateFiniteTrace(ids, specification.language);
  else {
    const mixed = evaluateMixedFiniteTrace(ids, specification.language, order);
    if (mixed.status === "unknown")
      return unknownCrossSourceOrder({
        kind: "trace",
        eventIds: order.eventIds,
        locations: order.locations,
        rawTrace: trace.rawTrace,
      });
    evaluation = mixed;
  }
  if (evaluation.status === "fail") {
    const locations = evaluation.locationIndexes.flatMap((index) => {
      const location = trace.rawTrace[index]?.location;
      return location === undefined ? [] : [location];
    });
    return failure(
      {
        kind: "trace",
        message:
          order === null
            ? "Observed events do not match any finite trace variant."
            : "No finite trace variant matches the event counts and order within the observed streams.",
        eventIds: evaluation.eventIds,
        locations,
        rawTrace: trace.rawTrace,
      },
      rejectedFromLocations(trace, specification, locations),
    );
  }
  return {
    result: {
      status: "pass",
      matched_variant: evaluation.variant,
      satisfied_constraints: [`variant:${evaluation.variant}`],
      raw_trace: trace.rawTrace,
    },
    rejectedPredicates: [],
    diagnostic: null,
  };
};

export const evaluateProcessTraceSide = (
  capture: ProcessCapture,
  specification: ProcessTraceSpecification,
): EvaluatedSide => {
  const sources = new Set(specification.events.map(({ source }) => source));
  const relevantScopes = scopesFor(sources);
  const incomplete =
    [...sources].some((source) => processSourceTruncated(capture, source)) ||
    capture.residual_unknowns.some(({ scope }) => relevantScopes.has(scope));
  if (capture.event_journal.length === 0)
    return {
      result: unknownSide(),
      rejectedPredicates: [],
      diagnostic: {
        kind: "journal",
        message: "Capture has no cross-source event journal.",
        event_ids: [],
        locations: [],
      },
    };
  const matched = matchRecords(collectRecords(capture, sources), specification);
  if (incomplete)
    return {
      result: unknownSide(matched.trace.rawTrace),
      rejectedPredicates: [],
      diagnostic: null,
    };
  const evaluated = evaluateMatchedTrace(matched.trace, specification);
  if (matched.failure === null) return evaluated;
  return {
    ...matched.failure,
    rejectedPredicates: unionRejectedPredicates(
      matched.rejectedPredicates,
      evaluated.rejectedPredicates,
    ),
  };
};
