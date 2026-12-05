import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { bamlDocumentSchema } from "../managed/baml.js";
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

/** UTF-16 code-unit cap for summary names so summaries stay within the agent budget. */
const SUMMARY_TEXT_UNITS = 200;

const count = z.int().nonnegative();

/** Document identity and counts; elements, bindings and references stay in the complete parent. */
export const bamlDocumentSummarySchema = bamlDocumentSchema
  .pick({
    artifact: true,
    format: true,
    known_types_source: true,
    class_name: true,
    coverage: true,
  })
  .extend({
    root_type: z.string().nullable(),
    text_truncated: z.boolean(),
    assembly_count: count,
    type_count: count,
    element_count: count,
    named_element_count: count,
    keyed_element_count: count,
    connection_count: count,
    binding_count: count,
    resource_reference_count: count,
    limitation_count: count,
  });

const readReport = createAnalysisViewResultReader(bamlDocumentSchema);

/** Summarize a retained BAML document without reading the file again. */
export const projectBamlDocumentView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "BAML document Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let textTruncated = false;
  const bound = (value: string | null): string | null => {
    if (value === null || value.length <= SUMMARY_TEXT_UNITS) return value;
    textTruncated = true;
    const last = value.charCodeAt(SUMMARY_TEXT_UNITS - 1);
    return value.slice(
      0,
      last >= 0xd800 && last <= 0xdbff
        ? SUMMARY_TEXT_UNITS - 1
        : SUMMARY_TEXT_UNITS,
    );
  };
  const summary = {
    artifact: report.artifact,
    format: report.format,
    known_types_source: report.known_types_source,
    class_name: bound(report.class_name),
    root_type: bound(report.elements[0]?.type ?? null),
    coverage: report.coverage,
    text_truncated: textTruncated,
    assembly_count: report.assemblies.length,
    type_count: report.types.length,
    element_count: report.elements.length,
    named_element_count: report.elements.filter(({ name }) => name !== null)
      .length,
    keyed_element_count: report.elements.filter(({ key }) => key !== null)
      .length,
    connection_count: report.elements.filter(
      ({ connection_id }) => connection_id !== null,
    ).length,
    binding_count: report.bindings.length,
    resource_reference_count: report.resource_references.length,
    limitation_count: report.limitations.length,
  };
  const { artifact, ...fields } = artifactSummaryViewFields(
    view,
    summary,
    summary.element_count,
  );
  return ok({
    ...viewParentIdentity(parent, "inspect_baml"),
    artifact,
    limitations: boundedViewLimitations(
      parent,
      report.limitations,
      textTruncated
        ? [
            `The class or root type name was truncated to fit the summary view; inspect parent Evidence ${parent.evidenceId} for the complete value.`,
          ]
        : [],
    ),
    unknowns: [],
    ...fields,
  });
};
