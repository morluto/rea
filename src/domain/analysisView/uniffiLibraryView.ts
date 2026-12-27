import { artifactSummaryView } from "./analysisViewBase.js";
import { boundedViewLimitationsSteps } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { createSummaryTextBound, omissionNotice } from "./analysisViewText.js";
import { readUniffiLibrarySummary } from "./uniffiLibrarySummarySource.js";

const SUMMARY_TEXT_UNITS = 200;

export function* projectUniffiLibrarySummarySteps(
  parent: AnalysisViewParent,
  view: SummaryAnalysisView,
) {
  const parsed = yield* readUniffiLibrarySummary(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
  const namespaces = report.namespaces.items.map((namespace) => ({
    ...namespace,
    name: text.clip(namespace.name),
  }));
  const summary = {
    ...report.facts,
    namespaces,
    namespace_count: report.namespaceCount,
    text_truncated: text.truncated,
    limitation_count: report.limitations.length,
  };
  const required = [
    ...omissionNotice(
      report.namespaces,
      "namespaces",
      parent.evidenceId,
      "omits",
    ),
    ...text.truncationNotice(parent.evidenceId, "A namespace name"),
  ];
  const limitations = yield* boundedViewLimitationsSteps(
    parent,
    report.limitations,
    required,
  );
  return artifactSummaryView(parent, view, {
    operation: "inspect_uniffi_library",
    summary,
    examined: summary.namespace_count,
    limitations,
  });
}

export const projectUniffiLibraryView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "UniFFI library Evidence supports the summary view.",
    );
  const steps = projectUniffiLibrarySummarySteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
