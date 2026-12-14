import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { pythonWheelSchema } from "../python/wheel.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";

/** Wheel identity, tags and RECORD state counts; member rows stay in the complete parent. */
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

/** Summarize retained wheel facts without reopening the .whl. */
export const projectPythonWheelView = createSummaryReportProjector(
  pythonWheelSchema,
  "Python wheel Evidence supports the summary view.",
  (parent, view, report) => {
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
      native_extension_count: report.contents.filter(
        ({ role }) => role === "native-extension",
      ).length,
      content_count: report.contents.length,
      limitation_count: report.limitations.length,
    };
    return artifactSummaryView(parent, view, {
      operation: "inspect_python_wheel",
      summary,
      examined: summary.content_count,
      reportLimitations: report.limitations,
    });
  },
);
