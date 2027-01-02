import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { netTraceSchema } from "../netTrace/netTrace.js";
import { ok } from "../result.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitationsSteps } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createReportStepsReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  completeDelivery,
  ownedView,
  summaryDelivery,
  summaryViewSchema,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

const SUMMARY_PROVIDERS = 20;
const SUMMARY_DIAGNOSTICS = 5;
const ENTRIES_PER_CHECKPOINT = 64;

export const netTraceCompleteDeliveryShape = completeDelivery();
export const netTraceSummaryDeliveryShape = summaryDelivery(summaryViewSchema);

export const netTraceSummarySchema = netTraceSchema
  .pick({
    artifact: true,
    format_version: true,
    recording: true,
    time_range: true,
    providers: true,
    page: true,
    summary: true,
    source_coverage: true,
  })
  .extend({
    loss: netTraceSchema.shape.loss.omit({ threads: true }),
  });

const { providers, event_types, events, loss, diagnostics, limitations } =
  netTraceSchema.shape;
const unparsed = z.unknown().optional();
const header = netTraceSchema.extend({
  providers: unparsed,
  event_types: unparsed,
  events: unparsed,
  loss: loss.extend({ threads: unparsed }),
  diagnostics: unparsed,
  limitations: unparsed,
});

type Issues = z.core.$ZodIssue[];
type Validation = { issues: Issues; visited: number };
type CollectionPreview<Value> = { items: Value[]; omitted: number };

const appendIssues = (
  issues: Issues,
  error: z.ZodError,
  path: readonly PropertyKey[],
): void => {
  for (const issue of error.issues)
    issues.push({ ...issue, path: [...path, ...issue.path] });
};

function* readCollectionPreview<Value>(
  schema: z.ZodArray<z.ZodType<Value>>,
  source: unknown,
  path: readonly PropertyKey[],
  validation: Validation,
  limit = 0,
): Generator<void, CollectionPreview<Value>> {
  const { issues } = validation;
  if (!Array.isArray(source)) {
    const result = schema.safeParse(source);
    if (!result.success) appendIssues(issues, result.error, path);
    return { items: [], omitted: 0 };
  }
  const values: readonly unknown[] = source;
  const items: Value[] = [];
  for (const [index, value] of values.entries()) {
    if (
      validation.visited > 0 &&
      validation.visited % ENTRIES_PER_CHECKPOINT === 0
    )
      yield;
    validation.visited++;
    const parsed = schema.element.safeParse(value);
    if (!parsed.success) appendIssues(issues, parsed.error, [...path, index]);
    else if (index < limit) items.push(parsed.data);
  }
  return { items, omitted: Math.max(0, values.length - limit) };
}

const readNetTraceSummary = createReportStepsReader<{
  summary: z.output<typeof netTraceSummarySchema>;
  providerOmissions: number;
  diagnostics: CollectionPreview<z.output<typeof diagnostics.element>>;
  limitations: string[];
}>(function* (source) {
  const parsed = header.safeParse(source);
  const issues: Issues = parsed.success ? [] : [...parsed.error.issues];
  if (!isRecord(source))
    return { success: false, error: new z.ZodError(issues) };
  const validation = { issues, visited: 0 };
  const providerPreview = yield* readCollectionPreview(
    providers,
    source.providers,
    ["providers"],
    validation,
    SUMMARY_PROVIDERS,
  );
  yield* readCollectionPreview(
    event_types,
    source.event_types,
    ["event_types"],
    validation,
  );
  yield* readCollectionPreview(events, source.events, ["events"], validation);
  if (isRecord(source.loss))
    yield* readCollectionPreview(
      loss.shape.threads,
      source.loss.threads,
      ["loss", "threads"],
      validation,
    );
  const diagnosticPreview = yield* readCollectionPreview(
    diagnostics,
    source.diagnostics,
    ["diagnostics"],
    validation,
    SUMMARY_DIAGNOSTICS,
  );
  const messages = yield* readCollectionPreview(
    limitations,
    source.limitations,
    ["limitations"],
    validation,
    Number.POSITIVE_INFINITY,
  );
  if (!parsed.success || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const {
    artifact,
    format_version,
    recording,
    time_range,
    page,
    summary,
    source_coverage,
  } = parsed.data;
  const { lost_events, threads_with_loss } = parsed.data.loss;
  return {
    success: true,
    data: {
      summary: {
        artifact,
        format_version,
        recording,
        time_range,
        page,
        summary,
        source_coverage,
        providers: providerPreview.items,
        loss: { lost_events, threads_with_loss },
      },
      providerOmissions: providerPreview.omitted,
      diagnostics: diagnosticPreview,
      limitations: messages.items,
    },
  };
});

function* projectNetTraceViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "NetTrace Evidence supports the summary view; retrieve the parent Evidence for the complete inventory.",
    );
  const report = yield* readNetTraceSummary(parent);
  if (!report.ok) return report;
  const { summary, diagnostics, providerOmissions, limitations } = report.value;
  return ok({
    ...viewParentIdentity(parent, "inspect_nettrace"),
    ...artifactSummaryViewFields(view, summary),
    limitations: yield* boundedViewLimitationsSteps(parent, limitations),
    unknowns: [
      summary.source_coverage.payloads === "not-decoded"
        ? "Event payloads are not decoded and stacks are not resolved."
        : "Stacks are not resolved.",
      ...diagnostics.items.map(({ code, message }) => `${code}: ${message}`),
      ...(diagnostics.omitted === 0
        ? []
        : [
            `${diagnostics.omitted} more diagnostics are in the parent Evidence.`,
          ]),
      ...(providerOmissions === 0
        ? []
        : [
            `${providerOmissions} listed providers with fewer events are in the parent Evidence.`,
          ]),
    ],
  });
}

export const projectNetTraceView = Object.assign(
  (parent: AnalysisViewParent, admitted: AdmittedView) => {
    const steps = projectNetTraceViewSteps(parent, admitted);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  },
  { steps: projectNetTraceViewSteps },
);
