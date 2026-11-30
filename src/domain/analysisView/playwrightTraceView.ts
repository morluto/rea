import { appendToMapList } from "../appendToMapList.js";
import {
  analysisTextPage,
  analysisTextPageItemSchema,
} from "./analysisViewText.js";
import { z } from "zod";
import {
  playwrightTraceSchema,
  traceEventSchema,
  traceSourceSchema,
  traceMemberSchema,
  traceStreamSchema,
  traceDiagnosticSchema,
  PLAYWRIGHT_TRACE_OPERATION,
  type PlaywrightTrace,
} from "../playwrightTrace/playwrightTrace.js";
import { playwrightTraceViewRequestSchema } from "../playwrightTrace/playwrightTraceQuery.js";
import { ok } from "../result.js";
import type { JsonValue } from "../jsonValue.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  analysisViewCoverageSchema,
  boundedViewLimitations,
  completeWithinViewCoverage,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import { pickFields, selectViewRows, filterSet } from "./selectViewRows.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";

export const playwrightTraceViewContextSchema = playwrightTraceSchema
  .omit({
    streams: true,
    members: true,
    events: true,
    diagnostics: true,
    limitations: true,
  })
  .extend({
    counts: z.strictObject({
      streams: z.int().nonnegative(),
      members: z.int().nonnegative(),
      diagnostics: z.int().nonnegative(),
    }),
  });
export const playwrightTraceViewItemsSchema = z.union([
  z.array(
    analysisTextPageItemSchema.extend({
      event_id: traceEventSchema.shape.event_id,
      source: traceSourceSchema,
    }),
  ),
  z.array(
    traceEventSchema
      .partial()
      .required({
        event_id: true,
        stream_id: true,
        ordinal: true,
        source: true,
        kind: true,
        credential_redacted: true,
      })
      .extend({
        text_preview: analysisTextPageItemSchema
          .extend({ coverage: analysisViewCoverageSchema })
          .nullable()
          .optional(),
      }),
  ),
  z.array(
    traceMemberSchema.partial().required({
      member_id: true,
      path: true,
      logical_path: true,
      kind: true,
      encrypted: true,
      decoded: true,
      limitations: true,
    }),
  ),
  z.array(
    traceStreamSchema.partial().required({
      stream_id: true,
      member_id: true,
      role: true,
      version: true,
      state: true,
    }),
  ),
  z.array(
    traceDiagnosticSchema.partial().required({
      diagnostic_id: true,
      member_id: true,
      line: true,
      code: true,
    }),
  ),
]);
const readReport = createAnalysisViewResultReader(playwrightTraceSchema);
const allows = (
  selection: ReadonlySet<string> | undefined,
  value: string | null,
) => selection === undefined || (value !== null && selection.has(value));
type View = z.output<typeof playwrightTraceViewRequestSchema>;
const createEventProjector = (
  view: Extract<View, { collection: "events" }>,
) => {
  const selected = view.fields?.filter((field) => field !== "text_preview") ?? [
    "call_id",
    "page_id",
    "time",
    "method",
    "url",
    "status",
    "selector",
    "resource_references",
  ];
  const preview =
    view.fields === undefined || view.fields.includes("text_preview");
  return (row: PlaywrightTrace["events"][number]) => {
    let text_preview:
      | (z.output<typeof analysisTextPageItemSchema> & {
          coverage: z.output<typeof analysisViewCoverageSchema>;
        })
      | null = null;
    if (preview && row.text !== null) {
      const page = analysisTextPage(row.text, 0, 256, "Recorded event text");
      if (!page.ok) throw page.error;
      text_preview = { ...page.value.item, coverage: page.value.coverage };
    }
    return {
      ...pickFields(row, selected),
      ...(preview ? { text_preview } : {}),
      event_id: row.event_id,
      stream_id: row.stream_id,
      ordinal: row.ordinal,
      source: row.source,
      kind: row.kind,
      credential_redacted: row.credential_redacted,
    };
  };
};

type TraceRowIndex = ReadonlyMap<string, readonly number[]>;
const traceIndexes = new WeakMap<
  readonly object[],
  Map<string, TraceRowIndex>
>();

const candidateIndices = <Row extends object>(
  report: PlaywrightTrace,
  rows: readonly Row[],
  key: keyof Row & string,
  filter: ReadonlySet<string>,
): readonly number[] | undefined => {
  if (!isImmutableJsonSnapshot(report)) return undefined;
  if (filter.size === 0) return [];
  let indexes = traceIndexes.get(rows);
  if (indexes === undefined) {
    indexes = new Map();
    traceIndexes.set(rows, indexes);
  }
  let index = indexes.get(key);
  if (index === undefined) {
    const built = new Map<string, number[]>();
    for (let i = 0; i < rows.length; i += 1) {
      const value = rows[i]?.[key];
      if (typeof value !== "string") continue;
      appendToMapList(built, value, i);
    }
    index = built;
    indexes.set(key, index);
  }
  return collectCandidateIndices(index, filter);
};

const collectCandidateIndices = (
  indexMap: ReadonlyMap<string, readonly number[]>,
  filter: ReadonlySet<string>,
): readonly number[] => {
  if (filter.size === 1) {
    const only = filter.values().next().value;
    const list = only === undefined ? undefined : indexMap.get(only);
    return list ?? [];
  }
  const seen = new Set<number>();
  for (const key of filter) {
    const list = indexMap.get(key);
    if (list === undefined) continue;
    for (let i = 0; i < list.length; i += 1) seen.add(list[i]!);
  }
  return [...seen].sort((left, right) => left - right);
};

const selectCandidateRows = <Source, Row>(
  rows: readonly Source[],
  candidateIndices: readonly number[],
  view: { readonly offset: number; readonly limit: number },
  matches: ((row: Source, index: number) => boolean) | undefined,
  project: (row: Source, index: number) => Row,
): { rows: Row[]; total: number } => {
  // Exact index hits already supply the total unless another filter applies.
  return selectViewRows(
    candidateIndices,
    view,
    matches === undefined ? undefined : (index) => matches(rows[index]!, index),
    (index) => project(rows[index]!, index),
  );
};

const selectRows = (
  report: PlaywrightTrace,
  view: Exclude<View, { collection: "event-text" }>,
) => {
  if (view.collection === "events") {
    const ids = filterSet(view.event_ids),
      streams = filterSet(view.stream_ids),
      kinds = filterSet(view.kinds),
      calls = filterSet(view.call_ids);
    const activeFilters = [ids, streams, kinds, calls].filter(
      (selection) => selection !== undefined,
    );
    const matchEvent = (row: PlaywrightTrace["events"][number]): boolean =>
      allows(ids, row.event_id) &&
      allows(streams, row.stream_id) &&
      allows(kinds, row.kind) &&
      allows(calls, row.call_id);
    const projectEvent = createEventProjector(view);
    if (activeFilters.length > 0) {
      const candidates =
        ids !== undefined
          ? candidateIndices(report, report.events, "event_id", ids)
          : calls !== undefined
            ? candidateIndices(report, report.events, "call_id", calls)
            : streams !== undefined
              ? candidateIndices(report, report.events, "stream_id", streams)
              : candidateIndices(report, report.events, "kind", kinds!);
      if (candidates !== undefined) {
        return selectCandidateRows(
          report.events,
          candidates,
          view,
          activeFilters.length > 1 ? matchEvent : undefined,
          projectEvent,
        );
      }
      return selectViewRows(report.events, view, matchEvent, projectEvent);
    }
    return selectViewRows(report.events, view, undefined, projectEvent);
  }
  if (view.collection === "members") {
    const ids = filterSet(view.member_ids),
      paths = filterSet(view.paths);
    const filtered = ids !== undefined || paths !== undefined;
    const matchMember = (row: PlaywrightTrace["members"][number]): boolean =>
      allows(ids, row.member_id) && allows(paths, row.path);
    const memberFields = view.fields ?? [
      "declared_bytes",
      "declared_compressed_bytes",
    ];
    const projectMember = (row: PlaywrightTrace["members"][number]) => ({
      ...pickFields(row, memberFields),
      member_id: row.member_id,
      path: row.path,
      logical_path: row.logical_path,
      kind: row.kind,
      encrypted: row.encrypted,
      decoded: row.decoded,
      limitations: row.limitations,
    });
    if (filtered) {
      const candidates =
        ids !== undefined
          ? candidateIndices(report, report.members, "member_id", ids)
          : candidateIndices(report, report.members, "path", paths!);
      if (candidates !== undefined) {
        return selectCandidateRows(
          report.members,
          candidates,
          view,
          ids !== undefined && paths !== undefined ? matchMember : undefined,
          projectMember,
        );
      }
      return selectViewRows(report.members, view, matchMember, projectMember);
    }
    return selectViewRows(report.members, view, undefined, projectMember);
  }
  if (view.collection === "streams") {
    const ids = filterSet(view.stream_ids);
    const matchStream = (row: PlaywrightTrace["streams"][number]): boolean =>
      allows(ids, row.stream_id);
    const streamFields = view.fields ?? [
      "producer",
      "lines",
      "supported_events",
    ];
    const projectStream = (row: PlaywrightTrace["streams"][number]) => ({
      ...pickFields(row, streamFields),
      stream_id: row.stream_id,
      member_id: row.member_id,
      role: row.role,
      version: row.version,
      state: row.state,
    });
    if (ids !== undefined) {
      const candidates = candidateIndices(
        report,
        report.streams,
        "stream_id",
        ids,
      );
      if (candidates !== undefined)
        return selectCandidateRows(
          report.streams,
          candidates,
          view,
          undefined,
          projectStream,
        );
      return selectViewRows(report.streams, view, matchStream, projectStream);
    }
    return selectViewRows(report.streams, view, undefined, projectStream);
  }
  const codes = filterSet(view.codes);
  const matchDiagnostic = (
    row: PlaywrightTrace["diagnostics"][number],
  ): boolean => allows(codes, row.code);
  const diagnosticFields = view.fields ?? ["message"];
  const projectDiagnostic = (row: PlaywrightTrace["diagnostics"][number]) => ({
    ...pickFields(row, diagnosticFields),
    diagnostic_id: row.diagnostic_id,
    member_id: row.member_id,
    line: row.line,
    code: row.code,
  });
  if (codes !== undefined) {
    const candidates = candidateIndices(
      report,
      report.diagnostics,
      "code",
      codes,
    );
    if (candidates !== undefined)
      return selectCandidateRows(
        report.diagnostics,
        candidates,
        view,
        undefined,
        projectDiagnostic,
      );
    return selectViewRows(
      report.diagnostics,
      view,
      matchDiagnostic,
      projectDiagnostic,
    );
  }
  return selectViewRows(report.diagnostics, view, undefined, projectDiagnostic);
};
const selectEventText = (
  report: PlaywrightTrace,
  view: Extract<View, { collection: "event-text" }>,
) => {
  const candidates = candidateIndices(
    report,
    report.events,
    "event_id",
    new Set([view.event_id]),
  );
  const event =
    candidates !== undefined
      ? candidates.length > 0
        ? report.events[candidates[0]!]
        : undefined
      : report.events.find((row) => row.event_id === view.event_id);
  if (event === undefined || event.text === null)
    return invalidAnalysisView(
      "Choose a retained event with interpreted text; events without a text value remain unknown.",
      "event_id",
    );
  const page = analysisTextPage(
    event.text,
    view.offset,
    view.limit,
    "Recorded event text",
  );
  if (!page.ok) return page;
  return ok({
    items: [
      { ...page.value.item, event_id: event.event_id, source: event.source },
    ],
    coverage: page.value.coverage,
  });
};

/** Counts do not materialize stream/member/event arrays into the initial agent response. */
export const projectPlaywrightTraceView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView | View>(
    admitted,
    "summary",
    "playwright-trace",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "Playwright trace inventories support summary and playwright-trace pages.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const {
    streams,
    members,
    events: _events,
    diagnostics,
    limitations,
    ...metadata
  } = parsed.value;
  const context = {
    ...metadata,
    counts: {
      streams: streams.length,
      members: members.length,
      diagnostics: diagnostics.length,
    },
  };
  const shared = {
    parent_evidence_id: parent.evidenceId,
    parent_operation: PLAYWRIGHT_TRACE_OPERATION,
    parent_digest: parent.evidenceId.slice(3),
    limitations: boundedViewLimitations(parent, limitations),
    unknowns: [
      "Recording completeness and cross-stream ordering remain unknown. Resource contents are not decoded.",
    ],
  };
  if (view.kind === "summary")
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      artifact: {
        path: context.artifact.path,
        sha256: context.artifact.sha256,
      },
      summary: context,
      coverage: completeWithinViewCoverage(1),
    });
  if (view.collection === "event-text") {
    const text = selectEventText(parsed.value, view);
    return text.ok
      ? ok({
          ...shared,
          ...context,
          kind: "playwright-trace" as const,
          view,
          ...text.value,
        })
      : text;
  }
  const selected = selectRows(parsed.value, view);
  const page = {
    ...shared,
    ...context,
    kind: "playwright-trace" as const,
    view,
  };
  type Row = (typeof selected.rows)[number];
  const fitted = selectByteBoundedViewRows<Row, Row>(
    selected.rows,
    { offset: 0, limit: selected.rows.length },
    { matches: undefined, project: (row) => row },
    {
      parentEvidenceId: parent.evidenceId,
      envelope: {
        ...page,
        coverage: PLACEHOLDER_COVERAGE,
        items: [],
      } as JsonValue,
      facet: `Playwright trace ${view.collection}`,
    },
  );
  if (!fitted.ok) return fitted;
  return ok({
    ...page,
    items: selected.rows.slice(0, fitted.value.rows.length),
    coverage: pageViewCoverage(
      view.offset,
      fitted.value.rows.length,
      selected.total,
    ),
  });
};
