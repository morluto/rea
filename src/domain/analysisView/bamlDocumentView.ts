import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { bamlDocumentSchema, type BamlDocument } from "../managed/baml.js";
import { createSummaryTextBound } from "./analysisViewText.js";
import {
  createReportArrayReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

const SUMMARY_TEXT_UNITS = 200;
const BAML_ELEMENTS_PER_CHECKPOINT = 128;

const count = z.int().nonnegative();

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
    event_handler_count: count.exactOptional(),
    resource_reference_count: count,
    limitation_count: count,
  });

const readBamlDocument = createReportArrayReader<"elements", BamlDocument>({
  schema: bamlDocumentSchema,
  header: bamlDocumentSchema.extend({ elements: z.unknown() }),
  field: "elements",
  row: bamlDocumentSchema.shape.elements.element,
});

export function* projectBamlDocumentViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "BAML document Evidence supports the summary view.",
    );
  const parsed = yield* readBamlDocument(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let examined = 0;
  let namedElements = 0;
  let keyedElements = 0;
  let connections = 0;
  for (const element of report.elements) {
    if (element.name !== null) namedElements++;
    if (element.key !== null) keyedElements++;
    if (element.connection_id !== null) connections++;
    if (++examined % BAML_ELEMENTS_PER_CHECKPOINT === 0) yield;
  }
  yield;
  const text = createSummaryTextBound(SUMMARY_TEXT_UNITS);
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
    named_element_count: namedElements,
    keyed_element_count: keyedElements,
    connection_count: connections,
    binding_count: report.bindings.length,
    ...(report.event_handlers === undefined
      ? {}
      : { event_handler_count: report.event_handlers.length }),
    resource_reference_count: report.resource_references.length,
    limitation_count: report.limitations.length,
  };
  return artifactSummaryView(parent, view, {
    operation: "inspect_baml",
    summary,
    examined: summary.element_count,
    reportLimitations: report.limitations,
    requiredLimitations: text.truncationNotice(
      parent.evidenceId,
      "The class or root type name",
    ),
  });
}

export const projectBamlDocumentView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectBamlDocumentViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
