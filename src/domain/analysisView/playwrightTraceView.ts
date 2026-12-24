import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { appendToMapList } from "../appendToMapList.js";
import {
  analysisTextPage,
  analysisTextPageItemSchema,
  byteBoundedAnalysisTextPage,
} from "./analysisViewText.js";
import { WIDEST_VIEW_PAGE_COVERAGE } from "./analysisViewPageBudget.js";
import type { JsonValue } from "../jsonValue.js";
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
import { createReportProjector } from "./analysisViewParent.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import {
  analysisViewCoverageSchema,
  boundedViewLimitations,
} from "./analysisViewCoverage.js";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import { pickFields, filterSet } from "./selectViewRows.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";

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
const requiredFields = {
  members: {
    member_id: true,
    path: true,
    logical_path: true,
    kind: true,
    encrypted: true,
    decoded: true,
    limitations: true,
  },
  streams: {
    stream_id: true,
    member_id: true,
    role: true,
    version: true,
    state: true,
  },
  diagnostics: {
    diagnostic_id: true,
    member_id: true,
    line: true,
    code: true,
  },
} as const;
const defaultFields = {
  members: ["declared_bytes", "declared_compressed_bytes"],
  streams: ["producer", "lines", "supported_events"],
  diagnostics: ["message"],
} as const;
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
  z.array(traceMemberSchema.partial().required(requiredFields.members)),
  z.array(traceStreamSchema.partial().required(requiredFields.streams)),
  z.array(traceDiagnosticSchema.partial().required(requiredFields.diagnostics)),
]);
type View = z.output<typeof playwrightTraceViewRequestSchema>;
const eventTextPreview = (text: string | null) => {
  if (text === null) return null;
  const page = analysisTextPage(text, 0, 256, "Recorded event text");
  if (!page.ok) throw page.error;
  return { ...page.value.item, coverage: page.value.coverage };
};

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
    const text_preview = preview ? eventTextPreview(row.text) : null;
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

const matchingBuckets = (index: TraceRowIndex, filter: ReadonlySet<string>) => {
  const buckets: (readonly number[])[] = [];
  let count = 0;
  for (const value of filter) {
    const bucket = index.get(value);
    if (bucket === undefined) continue;
    buckets.push(bucket);
    count += bucket.length;
  }
  return { buckets, count };
};

const candidateIndices = <Row extends object>(
  report: PlaywrightTrace,
  rows: readonly Row[],
  filters: readonly (readonly [keyof Row & string, ReadonlySet<string>])[],
): readonly number[] | undefined => {
  const first = filters[0];
  if (first === undefined) return undefined;
  if (filters.some(([, filter]) => filter.size === 0)) return [];
  if (!isImmutableJsonSnapshot(report)) return undefined;
  const [key, filter] = first;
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
  let selected = matchingBuckets(index, filter);
  for (let i = 1; i < filters.length && selected.count > 0; i += 1) {
    const [field, values] = filters[i]!;
    const cached = indexes.get(field);
    if (cached === undefined) continue;
    const alternate = matchingBuckets(cached, values);
    if (alternate.count < selected.count) selected = alternate;
  }
  if (selected.buckets.length <= 1) return selected.buckets[0] ?? [];
  const indices: number[] = [];
  for (const bucket of selected.buckets)
    for (const position of bucket) indices.push(position);
  return indices.sort((left, right) => left - right);
};

const createIndexedRowSelector =
  (
    report: PlaywrightTrace,
    view: Exclude<View, { collection: "event-text" }>,
    page: { readonly parent_evidence_id: string },
  ) =>
  <Key extends string, Source extends Record<Key, string | null>, Row>(
    rows: readonly Source[],
    filterPairs: readonly (readonly [Key, readonly string[] | undefined])[],
    project: (row: Source) => Row,
  ) => {
    const filters: [Key, ReadonlySet<string>][] = [];
    for (const [key, values] of filterPairs) {
      const filter = filterSet(values);
      if (filter !== undefined) filters.push([key, filter]);
    }
    const first = filters[0];
    const candidates = candidateIndices(report, rows, filters);
    const matches = (row: Source) =>
      filters.every(([field, allowed]) => {
        const value = row[field];
        return value !== null && allowed.has(value);
      });
    const needsFilter =
      first !== undefined && (candidates === undefined || filters.length > 1);
    return selectViewPageWithSingleRowFallback(
      rows,
      view,
      {
        matches: needsFilter ? matches : undefined,
        project,
        candidateIndices: candidates,
      },
      page,
      `Playwright trace ${view.collection}`,
    );
  };

const createRowProjector = <Collection extends keyof typeof requiredFields>(
  collection: Collection,
  selection: readonly string[] | undefined,
) => {
  const fields = [
    ...(selection ?? defaultFields[collection]),
    ...Object.keys(requiredFields[collection]),
  ];
  type Row = PlaywrightTrace[Collection][number];
  type RequiredKey = Extract<
    keyof (typeof requiredFields)[Collection],
    keyof Row
  >;
  return (row: Row) => pickFields(row, fields) as Pick<Row, RequiredKey>;
};

const selectRows = (
  report: PlaywrightTrace,
  view: Exclude<View, { collection: "event-text" }>,
  page: { readonly parent_evidence_id: string },
) => {
  const select = createIndexedRowSelector(report, view, page);
  if (view.collection === "events")
    return select(
      report.events,
      [
        ["event_id", view.event_ids],
        ["call_id", view.call_ids],
        ["stream_id", view.stream_ids],
        ["kind", view.kinds],
      ],
      createEventProjector(view),
    );
  if (view.collection === "members") {
    return select(
      report.members,
      [
        ["member_id", view.member_ids],
        ["path", view.paths],
      ],
      createRowProjector(view.collection, view.fields),
    );
  }
  if (view.collection === "streams") {
    return select(
      report.streams,
      [["stream_id", view.stream_ids]],
      createRowProjector(view.collection, view.fields),
    );
  }
  return select(
    report.diagnostics,
    [["code", view.codes]],
    createRowProjector(view.collection, view.fields),
  );
};
const selectEventText = (
  report: PlaywrightTrace,
  view: Extract<View, { collection: "event-text" }>,
  envelope: Record<string, unknown>,
) => {
  const candidates = candidateIndices(report, report.events, [
    ["event_id", new Set([view.event_id])],
  ]);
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
  const itemMeta = { event_id: event.event_id, source: event.source };
  const page = byteBoundedAnalysisTextPage(
    event.text,
    view,
    {
      ...envelope,
      items: [{ text: "", unit: "utf16-code-units" as const, ...itemMeta }],
      coverage: WIDEST_VIEW_PAGE_COVERAGE,
    } as JsonValue,
    "Recorded event text",
  );
  if (!page.ok) return page;
  return ok({
    items: [{ ...page.value.item, ...itemMeta }],
    coverage: page.value.coverage,
  });
};

export const projectPlaywrightTraceView = createReportProjector(
  playwrightTraceSchema,
  ["summary", "playwright-trace"],
  "Playwright trace inventories support summary and playwright-trace pages.",
  (parent, view: SummaryAnalysisView | View, retainedReport) => {
    const {
      streams,
      members,
      events: _events,
      diagnostics,
      limitations,
      ...metadata
    } = retainedReport;
    const context = {
      ...metadata,
      counts: {
        streams: streams.length,
        members: members.length,
        diagnostics: diagnostics.length,
      },
    };
    const shared = {
      ...viewParentIdentity(parent, PLAYWRIGHT_TRACE_OPERATION),
      limitations: boundedViewLimitations(parent, limitations),
      unknowns: [
        "Recording completeness and cross-stream ordering remain unknown. Resource contents are not decoded.",
      ],
    };
    if (view.kind === "summary")
      return ok({ ...shared, ...artifactSummaryViewFields(view, context) });
    const page = {
      ...shared,
      ...context,
      kind: "playwright-trace" as const,
      view,
    };
    if (view.collection === "event-text") {
      const text = selectEventText(retainedReport, view, page);
      return text.ok ? ok({ ...page, ...text.value }) : text;
    }
    return ok({ ...page, ...selectRows(retainedReport, view, page) });
  },
);
