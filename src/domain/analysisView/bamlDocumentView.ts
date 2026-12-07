import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { bamlDocumentSchema } from "../managed/baml.js";
import { createSummaryTextBound } from "./analysisViewText.js";
import type { AdmittedView } from "./analysisViewShape.js";
import {
  createSummaryReportReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";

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

const readReport = createSummaryReportReader(
  bamlDocumentSchema,
  "BAML document Evidence supports the summary view.",
);

/** Summarize a retained BAML document without reading the file again. */
export const projectBamlDocumentView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const parsed = readReport(parent, admitted);
  if (!parsed.ok) return parsed;
  const { view, report } = parsed.value;
  const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
  const countPresent = (field: "name" | "key" | "connection_id") =>
    report.elements.filter((row) => row[field] !== null).length;
  const summary = {
    artifact: report.artifact,
    format: report.format,
    known_types_source: report.known_types_source,
    class_name: text.clip(report.class_name),
    root_type: text.clip(report.elements[0]?.type ?? null),
    coverage: report.coverage,
    text_truncated: text.truncated,
    assembly_count: report.assemblies.length,
    type_count: report.types.length,
    element_count: report.elements.length,
    named_element_count: countPresent("name"),
    keyed_element_count: countPresent("key"),
    connection_count: countPresent("connection_id"),
    binding_count: report.bindings.length,
    resource_reference_count: report.resource_references.length,
    limitation_count: report.limitations.length,
  };
  return artifactSummaryView(parent, view, {
    operation: "inspect_baml",
    summary,
    examined: summary.element_count,
    reportLimitations: report.limitations,
    requiredLimitations: text.truncated
      ? [
          `The class or root type name was truncated to fit the summary view; inspect parent Evidence ${parent.evidenceId} for the complete value.`,
        ]
      : [],
  });
};
