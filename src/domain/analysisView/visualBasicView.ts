import { z } from "zod";
import { byteBoundedMappedList } from "../boundedList.js";
import {
  visualBasicFieldsSchema,
  visualBasicSchema,
  VB_OBJECT_KINDS,
  type VisualBasicAnsiString,
  type VisualBasicObject,
} from "../native/visualBasic.js";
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

/** Serialized bytes the object list may use, half the default 32 KiB agent budget. */
const OBJECT_LIST_BYTES = 16 * 1024;

const count = z.int().nonnegative();
const nameSchema = z
  .strictObject({ text: z.string().nullable(), hex: z.string().nullable() })
  .nullable();

/**
 * Verdict, runtime, compilation, coverage and per-object counts; structure
 * places, names, controls and P-code ranges stay in the parent, which
 * inspect_analysis_view evidence-json pages.
 */
export const visualBasicSummarySchema = visualBasicFieldsSchema
  .pick({
    artifact: true,
    format: true,
    architecture: true,
    image_base: true,
    verdict: true,
    runtime: true,
    compilation: true,
    coverage: true,
  })
  .extend({
    project_name: nameSchema,
    form_count: count.nullable(),
    objects: z
      .strictObject({
        items: z.array(
          z.strictObject({
            index: count,
            name: nameSchema,
            kind: z.enum(VB_OBJECT_KINDS),
            type_flags: count,
            method_name_count: count,
            method_table_count: count.nullable(),
            p_code_methods: count,
            control_count: count.nullable(),
            event_count: count.nullable(),
          }),
        ),
        omitted: count,
      })
      .describe(
        `Decoded objects in object-table order, within ${String(OBJECT_LIST_BYTES)} serialized bytes; omitted counts the rest, which inspect_analysis_view evidence-json pages with the complete Evidence`,
      ),
    gui_table_count: count,
    issue_count: count,
    limitation_count: count,
  });

const readReport = createAnalysisViewResultReader(visualBasicSchema);

const nameOf = (name: VisualBasicAnsiString | null) =>
  name === null ? null : { text: name.text, hex: name.hex };

const pcodeMethodCount = (object: VisualBasicObject): number => {
  let count = 0;
  for (const method of object.methods) if (method.code === "p-code") count += 1;
  return count;
};

const objectRow = (object: VisualBasicObject) => ({
  index: object.index,
  name: nameOf(object.name),
  kind: object.kind,
  type_flags: object.type_flags,
  method_name_count: object.method_name_count,
  method_table_count: object.method_table_count,
  p_code_methods: pcodeMethodCount(object),
  control_count: object.control_count,
  event_count: object.event_count,
});

/** Summarize retained VB5/VB6 facts without reopening the image. */
export const projectVisualBasicView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Visual Basic Evidence supports the summary view.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const summary: z.output<typeof visualBasicSummarySchema> = {
    artifact: report.artifact,
    format: report.format,
    architecture: report.architecture,
    image_base: report.image_base,
    verdict: report.verdict,
    runtime: report.runtime,
    compilation: report.compilation,
    coverage: report.coverage,
    project_name: nameOf(report.header?.project_name ?? null),
    form_count: report.header?.form_count ?? null,
    objects: byteBoundedMappedList(
      report.objects,
      OBJECT_LIST_BYTES,
      objectRow,
    ),
    gui_table_count: report.gui_table.length,
    issue_count: report.issues.length,
    limitation_count: report.limitations.length,
  };
  return ok({
    ...viewParentIdentity(parent, "inspect_visual_basic"),
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [],
    ...artifactSummaryViewFields(view, summary, report.objects.length),
  });
};
