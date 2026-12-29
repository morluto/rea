import { analysisViewPageFields, facetPage } from "./analysisViewPageFields.js";
import { z } from "zod";
import { cachedImmutableJsonIndex } from "../immutableJson.js";
import type { WebNetworkCapture } from "../webNetworkCapture.js";
import {
  qlogCaptureFactsSchema,
  type QlogCaptureFacts,
} from "../qlogCapture.js";
import type { Result } from "../result.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createByteBoundedFacetSelector } from "./byteBoundedViewRows.js";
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

const pageRequestShape = analysisViewPageFields("qlog");
const traceRequestShape = {
  ...pageRequestShape,
  trace_index: z.int().nonnegative(),
};
const streamRequestShape = {
  ...traceRequestShape,
  stream_id: streamSchema.shape.stream_id,
  direction: streamSchema.shape.direction,
};
const requestFacet = <Shape extends z.ZodRawShape, Facet extends string>(
  shape: Shape,
  facet: Facet,
) => z.strictObject({ ...shape, facet: z.literal(facet) });

export const qlogViewRequestSchema = z.discriminatedUnion("facet", [
  requestFacet(pageRequestShape, "traces"),
  requestFacet(traceRequestShape, "streams"),
  requestFacet(traceRequestShape, "loss-declarations"),
  requestFacet(traceRequestShape, "incomplete-records"),
  requestFacet(streamRequestShape, "contributions"),
  requestFacet(streamRequestShape, "ranges"),
  requestFacet(streamRequestShape, "final-sizes"),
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
export const qlogViewPageSchema = z.discriminatedUnion("facet", [
  facetPage("traces", z.array(traceSummarySchema)),
  facetPage("streams", z.array(streamSummarySchema)),
  facetPage("loss-declarations", traceSchema.shape.loss_declarations),
  facetPage("incomplete-records", traceSchema.shape.incomplete_fact_records),
  facetPage("contributions", streamSchema.shape.contributions),
  facetPage("ranges", streamSchema.shape.covered_ranges),
  facetPage("final-sizes", streamSchema.shape.reported_final_sizes),
]);
type QlogViewPage = z.output<typeof qlogViewPageSchema>;
type QlogCapture = Extract<WebNetworkCapture, { format: "qlog" }>;
type Trace = QlogCaptureFacts["traces"][number];
type Stream = Trace["streams"][number];

const indexTraceStreams = (trace: Trace) => {
  const directions = {
    sent: new Map<string, Stream | null>(),
    received: new Map<string, Stream | null>(),
  };
  for (const stream of trace.streams) {
    const index = directions[stream.direction];
    index.set(stream.stream_id, index.has(stream.stream_id) ? null : stream);
  }
  return directions;
};

const indexedStreams = cachedImmutableJsonIndex(
  (_capture: QlogCapture) =>
    new WeakMap<Trace, ReturnType<typeof indexTraceStreams>>(),
);

const selectStream = (
  capture: QlogCapture,
  trace: Trace,
  view: Pick<Stream, "stream_id" | "direction">,
): Stream | undefined => {
  const indexes = indexedStreams(capture);
  if (indexes !== undefined) {
    let index = indexes.get(trace);
    if (index === undefined) {
      index = indexTraceStreams(trace);
      indexes.set(trace, index);
    }
    return index[view.direction].get(view.stream_id) ?? undefined;
  }
  const selected = trace.streams.filter(
    (stream) =>
      stream.stream_id === view.stream_id &&
      stream.direction === view.direction,
  );
  return selected.length === 1 ? selected[0] : undefined;
};

export const summarizeQlogCapture = (qlog: QlogCaptureFacts) => {
  const { traces, ...context } = qlog;
  const summary = {
    ...context,
    trace_count: traces.length,
    retained_stream_count: 0,
    loss_declaration_count: 0,
    incomplete_fact_record_count: 0,
  };
  for (const trace of traces) {
    summary.retained_stream_count += trace.streams.length;
    summary.loss_declaration_count += trace.loss_declarations.length;
    summary.incomplete_fact_record_count +=
      trace.incomplete_fact_records.length;
  }
  return summary;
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

export const projectQlogCapturePage = <
  Shared extends { readonly parent_evidence_id: string },
>(
  capture: QlogCapture,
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
  const { traces, ...context } = capture.qlog;
  const envelope = { ...shared, kind: "qlog" as const, view, context };
  const select = createByteBoundedFacetSelector(view, envelope, "qlog");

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

  const stream = selectStream(capture, trace, view);
  if (stream === undefined)
    return invalidAnalysisView(
      "Select one unambiguous retained stream ID and direction within the trace.",
      "stream_id",
    );

  if (view.facet === "contributions")
    return select(view.facet, stream.contributions, identity);
  if (view.facet === "ranges")
    return select(view.facet, stream.covered_ranges, identity);
  return select(view.facet, stream.reported_final_sizes, identity);
};
