import { androidResultSchemas } from "../android/androidAnalysis.js";
import type { JsonValue } from "../jsonValue.js";
import { completeSummaryView, subjectContext } from "./analysisViewBase.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  ANALYSIS_VIEW_PAGE_BYTES as PAGE_BYTES,
  analysisViewPageTooLarge,
  invalidAnalysisViewOperation,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { viewPageBytesWithDigest } from "./analysisViewPageBudget.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";

/** Exact requested facts; only the parent Evidence's raw protocol calls are omitted. */
export const androidMethodSummarySchema =
  androidResultSchemas.inspect_android_method;
const readMethod = createAnalysisViewResultReader(androidMethodSummarySchema);

/** Reuse authenticated method facts without reopening the APK, mapping or engine. */
export const projectAndroidSymbolSummary = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Android method Evidence supports summary views.",
    );
  if (parent.operation !== "inspect_android_method")
    return invalidAnalysisViewOperation(
      "Android method summaries require method inspection Evidence.",
    );
  // The engine artifact digest is the JAR; it cannot identify the APK.
  const context = subjectContext(
    parent,
    parent.operation,
    "Android symbol summaries require the recorded APK subject identity.",
  );
  if (!context.ok) return context;
  const parsed = readMethod(parent);
  if (!parsed.ok) return parsed;
  const summary = completeSummaryView(
    {
      ...context.value,
      unknowns: [
        "Static class and method analysis does not establish runtime behavior or APK authenticity.",
        ...(parsed.value.source === null
          ? [parsed.value.body_unavailable_reason]
          : []),
        ...(parsed.value.source?.status === "partial"
          ? [
              "The selected method source is partial; retained text does not establish a complete method body.",
            ]
          : []),
      ],
    },
    view,
    parsed.value,
  );
  return summary.ok &&
    viewPageBytesWithDigest(summary.value as JsonValue) > PAGE_BYTES
    ? analysisViewPageTooLarge(
        parent.evidenceId,
        "The complete Android method summary exceeds the analysis-view byte budget. Read complete parent Evidence.",
        { narrowing: "Select complete detail." },
      )
    : summary;
};
