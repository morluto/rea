import { analysisViewPageFields } from "./analysisViewPageFields.js";
import { z } from "zod";
import {
  qlogCaptureFactsSchema,
  type QlogCaptureFacts,
} from "../qlogCapture.js";
import { ok, type Result } from "../result.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import type { JsonValue } from "../jsonValue.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { pageViewCoverage } from "./analysisViewCoverage.js";

const traceSchema = qlogCaptureFactsSchema.shape.traces.element;
const streamSchema = traceSchema.shape.streams.element;
export const qlogViewContextSchema = qlogCaptureFactsSchema.omit({
  traces: true,
});
export const qlogSummarySchema = qlogViewContextSchema.extend({
  trace_count: z.int().nonnegative(),
  retained_stream_count: z.int().nonnegative(),
  loss_declaration_count: z.int().nonnegative(),
  incomplete_fact_record_count: z.int().nonnegative(),
});

/** Select retained trace facts without copying event inventories or every contribution. */
const pageRequestShape = analysisViewPageFields("qlog");
const traceSelectorShape = { trace_index: z.int().nonnegative() };
const streamSelectorShape = {
  ...traceSelectorShape,
  stream_id: streamSchema.shape.stream_id,
  direction: streamSchema.shape.direction,
};
export const qlogViewRequestSchema = z.discriminatedUnion("facet", [
  z.strictObject({ ...pageRequestShape, facet: z.literal("traces") }),
  z.strictObject({
    ...pageRequestShape,
    ...traceSelectorShape,
    facet: z.literal("streams"),
  }),
  z.strictObject({
    ...pageRequestShape,
    ...traceSelectorShape,
    facet: z.literal("loss-declarations"),
  }),
  z.strictObject({
    ...pageRequestShape,
    ...traceSelectorShape,
    facet: z.literal("incomplete-records"),
  }),
  z.strictObject({
    ...pageRequestShape,
    ...streamSelectorShape,
    facet: z.literal("contributions"),
  }),
  z.strictObject({
    ...pageRequestShape,
    ...streamSelectorShape,
    facet: z.literal("ranges"),
  }),
  z.strictObject({
    ...pageRequestShape,
    ...streamSelectorShape,
    facet: z.literal("final-sizes"),
  }),
]);
export type QlogViewRequest = z.output<typeof qlogViewRequestSchema>;

const traceSummarySchema = traceSchema
  .omit({
    streams: true,
    loss_declarations: true,
    incomplete_fact_records: true,
  })
  .extend({
    stream_count: z.int().nonnegative(),
    loss_declaration_count: z.int().nonnegative(),
    incomplete_fact_record_count: z.int().nonnegative(),
  });
const streamSummarySchema = streamSchema
  .omit({
    contributions: true,
    covered_ranges: true,
    reported_final_sizes: true,
  })
  .extend({
    contribution_count: z.int().nonnegative(),
    covered_range_count: z.int().nonnegative(),
    reported_final_size_count: z.int().nonnegative(),
  });
/** Each page advertises exactly the retained item contract for its facet. */
export const qlogViewPageSchema = z.discriminatedUnion("facet", [
  z.strictObject({
    facet: z.literal("traces"),
    items: z.array(traceSummarySchema),
  }),
  z.strictObject({
    facet: z.literal("streams"),
    items: z.array(streamSummarySchema),
  }),
  z.strictObject({
    facet: z.literal("loss-declarations"),
    items: traceSchema.shape.loss_declarations,
  }),
  z.strictObject({
    facet: z.literal("incomplete-records"),
    items: traceSchema.shape.incomplete_fact_records,
  }),
  z.strictObject({
    facet: z.literal("contributions"),
    items: streamSchema.shape.contributions,
  }),
  z.strictObject({
    facet: z.literal("ranges"),
    items: streamSchema.shape.covered_ranges,
  }),
  z.strictObject({
    facet: z.literal("final-sizes"),
    items: streamSchema.shape.reported_final_sizes,
  }),
]);
type QlogViewPage = z.output<typeof qlogViewPageSchema>;

export const summarizeQlogCapture = (qlog: QlogCaptureFacts) => {
  const { traces, ...context } = qlog;
  return {
    ...context,
    trace_count: traces.length,
    retained_stream_count: traces.reduce(
      (sum, trace) => sum + trace.streams.length,
      0,
    ),
    loss_declaration_count: traces.reduce(
      (sum, trace) => sum + trace.loss_declarations.length,
      0,
    ),
    incomplete_fact_record_count: traces.reduce(
      (sum, trace) => sum + trace.incomplete_fact_records.length,
      0,
    ),
  };
};

const summarizeTrace = ({
  streams,
  loss_declarations,
  incomplete_fact_records,
  ...trace
}: QlogCaptureFacts["traces"][number]) => ({
  ...trace,
  stream_count: streams.length,
  loss_declaration_count: loss_declarations.length,
  incomplete_fact_record_count: incomplete_fact_records.length,
});
const summarizeStream = ({
  contributions,
  covered_ranges,
  reported_final_sizes,
  ...stream
}: QlogCaptureFacts["traces"][number]["streams"][number]) => ({
  ...stream,
  contribution_count: contributions.length,
  covered_range_count: covered_ranges.length,
  reported_final_size_count: reported_final_sizes.length,
});

/** Array offsets refer to retained facts, whose scope remains all recorded events. */
export const projectQlogCapturePage = <
  Shared extends { readonly parent_evidence_id: string },
>(
  qlog: QlogCaptureFacts,
  view: QlogViewRequest,
  shared: Shared,
): Result<
  Shared & {
    kind: "qlog";
    view: QlogViewRequest;
    context: z.output<typeof qlogViewContextSchema>;
    page: QlogViewPage;
    coverage: ReturnType<typeof pageViewCoverage>;
  },
  AnalysisError
> => {
  const { traces, ...context } = qlog;
  const envelope = { ...shared, kind: "qlog" as const, view, context };
  const select = <Facet extends string, Source, Row>(
    facet: Facet,
    rows: readonly Source[],
    project: (row: Source) => Row,
  ) => {
    const selected = selectByteBoundedViewRows(
      rows,
      view,
      { matches: undefined, project },
      {
        parentEvidenceId: shared.parent_evidence_id,
        envelope: {
          ...envelope,
          page: { facet, items: [] },
          coverage: PLACEHOLDER_COVERAGE,
        } as unknown as JsonValue,
        facet: `qlog ${facet}`,
      },
    );
    if (!selected.ok) return selected;
    const { rows: items, total } = selected.value;
    return ok({
      ...envelope,
      page: { facet, items },
      coverage: pageViewCoverage(view.offset, items.length, total),
    });
  };

  if (view.facet === "traces")
    return select(view.facet, traces, summarizeTrace);

  const tracesByIndex = traces.filter(
    (trace) => trace.trace_index === view.trace_index,
  );
  if (tracesByIndex.length !== 1)
    return invalidAnalysisView(
      "Select one unambiguous retained trace index.",
      "trace_index",
    );

  const trace = tracesByIndex[0]!;
  const identity = <Row>(row: Row): Row => row;
  if (view.facet === "streams")
    return select(view.facet, trace.streams, summarizeStream);
  if (view.facet === "loss-declarations")
    return select(view.facet, trace.loss_declarations, identity);
  if (view.facet === "incomplete-records")
    return select(view.facet, trace.incomplete_fact_records, identity);

  const streams = trace.streams.filter(
    (stream) =>
      stream.stream_id === view.stream_id &&
      stream.direction === view.direction,
  );
  if (streams.length !== 1)
    return invalidAnalysisView(
      "Select one unambiguous retained stream ID and direction within the trace.",
      "stream_id",
    );

  const stream = streams[0]!;
  if (view.facet === "contributions")
    return select(view.facet, stream.contributions, identity);
  if (view.facet === "ranges")
    return select(view.facet, stream.covered_ranges, identity);
  return select(view.facet, stream.reported_final_sizes, identity);
};
