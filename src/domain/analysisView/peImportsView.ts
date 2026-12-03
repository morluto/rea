import { z } from "zod";
import { byteBoundedList } from "../boundedList.js";
import { peImportsSchema, type PeImports } from "../native/peImports.js";
import { ok } from "../result.js";
import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

/**
 * Serialized bytes the DLL list may use: half the default 32 KiB agent result
 * budget, leaving the rest for the summary's identity, coverage and delivery
 * facts. Up to max_dlls (4096) descriptors would otherwise exceed it.
 */
const DLL_LIST_BYTES = 16 * 1024;

const count = z.int().nonnegative();

const dllRowSchema = z.strictObject({
  name: peImportsSchema.shape.imports.element.shape.name,
  delay_load: z.boolean(),
  function_count: count,
});

/** Image identity, import hash, coverage and one row per DLL; function rows stay in the parent. */
export const peImportsSummarySchema = peImportsSchema
  .pick({
    artifact: true,
    format: true,
    machine: true,
    bits: true,
    architecture: true,
    imphash: true,
    coverage: true,
  })
  .extend({
    dlls: z
      .strictObject({ items: z.array(dllRowSchema), omitted: count })
      .describe(
        `Standard then delay-load DLLs in table order, within ${String(DLL_LIST_BYTES)} serialized bytes; omitted counts the rest, which inspect_analysis_view evidence-json pages with the complete Evidence`,
      ),
    issue_count: count,
    limitation_count: count,
  });

const readReport = createAnalysisViewResultReader(peImportsSchema);

const dllRows = (report: PeImports) => [
  ...report.imports.map(({ name, functions }) => ({
    name,
    delay_load: false,
    function_count: functions.length,
  })),
  ...report.delay_imports.map(({ name, functions }) => ({
    name,
    delay_load: true,
    function_count: functions.length,
  })),
];

/** Summarize retained PE import facts without reopening the image. */
export const projectPeImportsView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView("PE import Evidence supports the summary view.");
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const rows = dllRows(report);
  const summary: z.output<typeof peImportsSummarySchema> = {
    artifact: report.artifact,
    format: report.format,
    machine: report.machine,
    bits: report.bits,
    architecture: report.architecture,
    imphash: report.imphash,
    coverage: report.coverage,
    dlls: byteBoundedList(rows, DLL_LIST_BYTES),
    issue_count: report.issues.length,
    limitation_count: report.limitations.length,
  };
  return ok({
    ...viewParentIdentity(parent, "inspect_pe_imports"),
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns:
      report.coverage.reason === null
        ? []
        : [
            `${report.coverage.reason}; a DLL or function missing from these rows is not proof the image does not import it.`,
          ],
    ...artifactSummaryViewFields(view, summary, rows.length),
  });
};
