import { z } from "zod";
import { byteBoundedMappedList } from "../boundedList.js";
import {
  visualBasicFieldsSchema,
  visualBasicHeaderSchema,
  VB_OBJECT_KINDS,
  type VisualBasicAnsiString,
  type VisualBasicObject,
} from "../native/visualBasic.js";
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
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

const OBJECT_LIST_BYTES = 16 * 1024;

const count = z.int().nonnegative();
const nameSchema = z
  .strictObject({ text: z.string().nullable(), hex: z.string().nullable() })
  .nullable();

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

const {
  objects,
  gui_table,
  issues: reportIssues,
} = visualBasicFieldsSchema.shape;
const objectFields = objects.element.shape;
const objectHeader = objects.element.extend({
  method_names: z.unknown(),
  methods: z.unknown(),
  controls: z.unknown(),
});

const readVisualBasicSummary = createReportStepsReader<{
  summary: z.output<typeof visualBasicSummarySchema>;
  examined: number;
  limitations: string[];
}>(function* (source) {
  const header = visualBasicHeaderSchema.safeParse(source);
  if (!header.success) return header;
  const report = header.data;
  const issues: z.core.$ZodIssue[] = [];
  const checkpoint = createCollectionCheckpoint();
  yield* checkRowsSteps(
    objects,
    report.objects,
    ["objects"],
    issues,
    function* (value, path) {
      const object = checkValueAtPath(objectHeader, value, path, issues);
      if (object === undefined) return;
      for (const key of ["method_names", "methods", "controls"] as const)
        yield* checkRowsSteps(
          objectFields[key],
          object[key],
          [...path, key],
          issues,
          undefined,
          checkpoint,
        );
    },
    checkpoint,
  );
  yield* checkRowsSteps(
    gui_table,
    report.gui_table,
    ["gui_table"],
    issues,
    undefined,
    checkpoint,
  );
  yield* checkRowsSteps(
    reportIssues,
    report.issues,
    ["issues"],
    issues,
    undefined,
    checkpoint,
  );
  if (issues.length > 0)
    return { success: false, error: new z.ZodError(issues) };
  return {
    success: true,
    data: {
      summary: {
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
          report.objects as readonly VisualBasicObject[],
          OBJECT_LIST_BYTES,
          objectRow,
        ),
        gui_table_count: report.gui_table.length,
        issue_count: report.issues.length,
        limitation_count: report.limitations.length,
      },
      examined: report.objects.length,
      limitations: report.limitations,
    },
  };
});

export function* projectVisualBasicViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Visual Basic Evidence supports the summary view.",
    );
  const parsed = yield* readVisualBasicSummary(parent);
  if (!parsed.ok) return parsed;
  const { summary, examined, limitations } = parsed.value;
  return ok({
    ...viewParentIdentity(parent, "inspect_visual_basic"),
    limitations: yield* boundedViewLimitationsSteps(parent, limitations),
    unknowns: [],
    ...artifactSummaryViewFields(view, summary, examined),
  });
}

export const projectVisualBasicView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectVisualBasicViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
