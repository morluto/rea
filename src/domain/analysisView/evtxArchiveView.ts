import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  evtxArchiveSchema,
  evtxEventSchema,
} from "../evtxArchive/evtxArchive.js";
import { ok } from "../result.js";
import {
  checkRowsSteps,
  checkValueAtPath,
  createCollectionCheckpoint,
} from "../zodCollectionSteps.js";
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

export const evtxArchiveCompleteDeliveryShape = completeDelivery();
export const evtxArchiveSummaryDeliveryShape =
  summaryDelivery(summaryViewSchema);

export const evtxArchiveSummarySchema = evtxArchiveSchema.pick({
  artifact: true,
  file_version: true,
  page: true,
  summary: true,
  source_coverage: true,
});
const unparsed = z.unknown().optional();
const { chunks, events, diagnostics, limitations } = evtxArchiveSchema.shape;
const header = evtxArchiveSchema.extend({
  chunks: unparsed,
  events: unparsed,
  diagnostics: unparsed,
  limitations: unparsed,
});
const eventHeader = evtxEventSchema.extend({ data: unparsed });
const eventData = evtxEventSchema.shape.data.unwrap();

const readEvtxSummary = createReportStepsReader<{
  summary: z.output<typeof evtxArchiveSummarySchema>;
  limitations: string[];
}>(function* (source) {
  const issues: z.core.$ZodIssue[] = [];
  const checkpoint = createCollectionCheckpoint();
  const metadata = checkValueAtPath(header, source, [], issues);
  if (!isRecord(source))
    return { success: false, error: new z.ZodError(issues) };
  yield* checkRowsSteps(
    chunks,
    source.chunks,
    ["chunks"],
    issues,
    undefined,
    checkpoint,
  );
  yield* checkRowsSteps(
    events,
    source.events,
    ["events"],
    issues,
    function* (event, path) {
      checkValueAtPath(eventHeader, event, path, issues);
      if (isRecord(event) && event.data !== undefined)
        yield* checkRowsSteps(
          eventData,
          event.data,
          [...path, "data"],
          issues,
          undefined,
          checkpoint,
        );
    },
    checkpoint,
  );
  yield* checkRowsSteps(
    diagnostics,
    source.diagnostics,
    ["diagnostics"],
    issues,
    undefined,
    checkpoint,
  );
  const messages: string[] = [];
  yield* checkRowsSteps(
    limitations,
    source.limitations,
    ["limitations"],
    issues,
    (value, path) => {
      const message = checkValueAtPath(
        limitations.element,
        value,
        path,
        issues,
      );
      if (message !== undefined) messages.push(message);
    },
    checkpoint,
  );
  if (metadata === undefined || issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  const { artifact, file_version, page, summary, source_coverage } = metadata;
  return {
    success: true,
    data: {
      summary: { artifact, file_version, page, summary, source_coverage },
      limitations: messages,
    },
  };
});

function* projectEvtxArchiveViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "EvtxArchive Evidence supports the summary view; retrieve the parent Evidence for the complete inventory.",
    );
  const report = yield* readEvtxSummary(parent);
  if (!report.ok) return report;
  return ok({
    ...viewParentIdentity(parent, "inspect_evtx_archive"),
    ...artifactSummaryViewFields(view, report.value.summary),
    limitations: yield* boundedViewLimitationsSteps(
      parent,
      report.value.limitations,
    ),
    unknowns: ["Event templates and binary payloads are not decoded."],
  });
}

export const projectEvtxArchiveView = Object.assign(
  (parent: AnalysisViewParent, admitted: AdmittedView) => {
    const steps = projectEvtxArchiveViewSteps(parent, admitted);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  },
  { steps: projectEvtxArchiveViewSteps },
);
