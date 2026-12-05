import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { uniffiLibrarySchema } from "../native/uniffiLibrary.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { boundedList } from "../boundedList.js";

/** Namespaces listed in the summary; the rest stay in the complete parent. */
const SUMMARY_NAMESPACES = 32;
/** UTF-16 code-unit cap for summary names so summaries stay within the agent budget. */
const SUMMARY_TEXT_UNITS = 200;

const count = z.int().nonnegative();

/** Per-namespace counts; objects, members and symbols stay in the complete parent. */
export const uniffiLibrarySummarySchema = uniffiLibrarySchema
  .pick({ artifact: true, format: true, architecture: true, coverage: true })
  .extend({
    namespaces: z.array(
      z.strictObject({
        name: z.string(),
        contract_version: z.int().nonnegative().nullable(),
        object_count: count,
        method_count: count,
        constructor_count: count,
        function_count: count,
        callback_interface_count: count,
        metadata_count: count,
      }),
    ),
    namespace_count: count,
    text_truncated: z.boolean(),
    limitation_count: count,
  });

const readReport = createAnalysisViewResultReader(uniffiLibrarySchema);

/** Summarize a retained UniFFI library report without reading the file again. */
export const projectUniffiLibraryView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "UniFFI library Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let textTruncated = false;
  const bound = (value: string): string => {
    if (value.length <= SUMMARY_TEXT_UNITS) return value;
    textTruncated = true;
    const last = value.charCodeAt(SUMMARY_TEXT_UNITS - 1);
    return value.slice(
      0,
      last >= 0xd800 && last <= 0xdbff
        ? SUMMARY_TEXT_UNITS - 1
        : SUMMARY_TEXT_UNITS,
    );
  };
  const listed = boundedList(report.namespaces, SUMMARY_NAMESPACES);
  const summary = {
    artifact: report.artifact,
    format: report.format,
    architecture: report.architecture,
    coverage: report.coverage,
    namespaces: listed.items.map((namespace) => ({
      name: bound(namespace.name),
      contract_version: namespace.contract_version,
      object_count: namespace.objects.length,
      method_count: namespace.objects.reduce(
        (total, { methods }) => total + methods.length,
        0,
      ),
      constructor_count: namespace.objects.reduce(
        (total, { constructors }) => total + constructors.length,
        0,
      ),
      function_count: namespace.functions.length,
      callback_interface_count: namespace.callback_interfaces.length,
      metadata_count: namespace.metadata.length,
    })),
    namespace_count: report.namespaces.length,
    text_truncated: textTruncated,
    limitation_count: report.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.namespace_count,
  );
  const required = [
    ...(listed.omitted > 0
      ? [
          `The summary omits ${String(listed.omitted)} of ${String(report.namespaces.length)} namespaces; inspect parent Evidence ${parent.evidenceId} for the rest.`,
        ]
      : []),
    ...(textTruncated
      ? [
          `A namespace name was truncated to fit the summary view; inspect parent Evidence ${parent.evidenceId} for the complete value.`,
        ]
      : []),
  ];
  return ok({
    ...viewParentIdentity(parent, "inspect_uniffi_library"),
    artifact,
    limitations: boundedViewLimitations(parent, report.limitations, required),
    unknowns: [],
    ...fields,
  });
};
