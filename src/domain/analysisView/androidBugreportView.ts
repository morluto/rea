import { artifactSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { androidBugreportSchema } from "../android/bugreport.js";
import { boundedList } from "../boundedList.js";
import { createSummaryReportProjector } from "./analysisViewParent.js";

/** Sections listed in a summary's slowest_sections. */
export const ANDROID_BUGREPORT_SUMMARY_SLOWEST_SECTIONS = 10;

/** Device header, counts and slowest sections; index rows stay in the complete parent. */
export const androidBugreportSummarySchema = androidBugreportSchema
  .pick({
    artifact: true,
    format_version: true,
    main_report: true,
    header: true,
    coverage: true,
  })
  .extend({
    section_count: z.int().nonnegative(),
    service_count: z.int().nonnegative(),
    unmatched_duration_count: z.int().nonnegative(),
    slowest_sections: z.array(
      z.strictObject({
        title: z.string().min(1),
        line: z.int().positive(),
        duration_seconds: z.number().nonnegative(),
      }),
    ),
    timed_sections_omitted: z.int().nonnegative(),
    tombstone_count: z.int().nonnegative(),
    anr_trace_count: z.int().nonnegative(),
    content_count: z.int().nonnegative(),
    limitation_count: z.int().nonnegative(),
  });

/** Summarize retained bugreport facts without reopening the archive. */
export const projectAndroidBugreportView = createSummaryReportProjector(
  androidBugreportSchema,
  "Android bugreport Evidence supports the summary view.",
  (parent, view, report) => {
    const roleCount = (role: (typeof report.contents)[number]["role"]) =>
      report.contents.filter((member) => member.role === role).length;
    const slowest = boundedList(
      report.sections
        .flatMap(({ title, line, duration_seconds }) =>
          duration_seconds === null ? [] : [{ title, line, duration_seconds }],
        )
        // Longest first; report order breaks ties.
        .sort(
          (left, right) =>
            right.duration_seconds - left.duration_seconds ||
            left.line - right.line,
        ),
      ANDROID_BUGREPORT_SUMMARY_SLOWEST_SECTIONS,
    );
    const summary = {
      artifact: report.artifact,
      format_version: report.format_version,
      main_report: report.main_report,
      header: report.header,
      coverage: report.coverage,
      section_count: report.sections.length,
      service_count: report.services.length,
      unmatched_duration_count: report.unmatched_durations.length,
      slowest_sections: [...slowest.items],
      timed_sections_omitted: slowest.omitted,
      tombstone_count: roleCount("tombstone"),
      anr_trace_count: roleCount("anr-trace"),
      content_count: report.contents.length,
      limitation_count: report.limitations.length,
    };
    return artifactSummaryView(parent, view, {
      operation: "inspect_android_bugreport",
      summary,
      examined: summary.content_count,
      reportLimitations: report.limitations,
    });
  },
);
