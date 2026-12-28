import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { pythonWheelSchema, type PythonWheel } from "../python/wheel.js";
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

export const pythonWheelSummarySchema = pythonWheelSchema
  .pick({
    artifact: true,
    filename: true,
    dist_info: true,
    wheel: true,
    record_states: true,
    top_level: true,
    coverage: true,
  })
  .extend({
    name: z.string().min(1).nullable(),
    version: z.string().min(1).nullable(),
    requires_python: z.string().min(1).nullable(),
    requires_dist_count: z.int().nonnegative(),
    entry_point_count: z.int().nonnegative(),
    record_rows_without_member_count: z.int().nonnegative().nullable(),
    native_extension_count: z.int().nonnegative(),
    content_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

const readWheel = createReportArrayReader<"contents", PythonWheel>({
  schema: pythonWheelSchema,
  header: pythonWheelSchema.extend({ contents: z.unknown() }),
  field: "contents",
  row: pythonWheelSchema.shape.contents.element,
});

const WHEEL_ROWS_PER_CHECKPOINT = 128;

export function* projectPythonWheelViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView(
      "Python wheel Evidence supports the summary view.",
    );
  const parsed = yield* readWheel(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let nativeExtensionCount = 0;
  let visited = 0;
  for (const { role } of report.contents.values()) {
    if (role === "native-extension") nativeExtensionCount++;
    if (++visited % WHEEL_ROWS_PER_CHECKPOINT === 0) yield;
  }
  if (visited % WHEEL_ROWS_PER_CHECKPOINT !== 0) yield;
  const summary = {
    artifact: report.artifact,
    filename: report.filename,
    dist_info: report.dist_info,
    wheel: report.wheel,
    record_states: report.record_states,
    top_level: report.top_level,
    coverage: report.coverage,
    name: report.metadata?.name ?? null,
    version: report.metadata?.version ?? null,
    requires_python: report.metadata?.requires_python ?? null,
    requires_dist_count: report.metadata?.requires_dist.length ?? 0,
    entry_point_count: report.entry_points.length,
    record_rows_without_member_count:
      report.record === null
        ? null
        : report.record.rows_without_member.length +
          report.record.rows_without_member_omitted,
    native_extension_count: nativeExtensionCount,
    content_count: report.contents.length,
    limitation_count: report.limitations.length,
  };
  return artifactSummaryView(parent, view, {
    operation: "inspect_python_wheel",
    summary,
    examined: summary.content_count,
    reportLimitations: report.limitations,
  });
}

export const projectPythonWheelView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectPythonWheelViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
