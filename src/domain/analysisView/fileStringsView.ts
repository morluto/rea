import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import { fileStringsSchema, type FileStrings } from "../native/fileStrings.js";
import { ok } from "../result.js";
import {
  createReportArrayReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  inheritedViewLimitations,
  completeWithinViewCoverage,
} from "./analysisViewCoverage.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";

export const SUMMARY_STRING_LIMIT = 64;

export const fileStringsViewRequestSchema = z.strictObject({
  kind: z.literal("file-strings"),
  offset: z
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Zero-based index into the strings in offset order; continue with coverage.next_offset.",
    ),
  limit: z.int().positive().default(256),
});

const fileStringsContextSchema = fileStringsSchema
  .omit({ strings: true, limitations: true })
  .extend({ string_count: z.number().int().nonnegative() });

export const fileStringsSummarySchema = fileStringsContextSchema.extend({
  strings: fileStringsSchema.shape.strings.describe(
    `The first ${String(SUMMARY_STRING_LIMIT)} strings in offset order; when string_count is larger, page the rest with view {kind:"file-strings",offset:${String(SUMMARY_STRING_LIMIT)}}.`,
  ),
});

export const fileStringsPageContextSchema = fileStringsContextSchema;

export const fileStringsViewItemsSchema = fileStringsSchema.shape.strings;

const readFileStrings = createReportArrayReader<"strings", FileStrings>({
  schema: fileStringsSchema,
  header: fileStringsSchema.extend({ strings: z.unknown() }),
  field: "strings",
  row: fileStringsSchema.shape.strings.element,
});

export function* projectFileStringsViewSteps(
  parent: AnalysisViewParent,
  view: AdmittedView,
) {
  const report = yield* readFileStrings(parent);
  return report.ok
    ? projectFileStringsReport(parent, report.value, view)
    : report;
}

export function* prepareFileStringsSummaryProjector(
  parent: AnalysisViewParent,
  view: SummaryAnalysisView,
) {
  const summary = yield* projectFileStringsViewSteps(parent, view);
  return () => summary;
}

export const projectFileStringsView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectFileStringsViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

const projectFileStringsReport = (
  parent: AnalysisViewParent,
  report: FileStrings,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof fileStringsViewRequestSchema>
  >(admitted, "summary", "file-strings");
  if (view === undefined)
    return invalidAnalysisView(
      'File strings Evidence supports the summary view and view {kind:"file-strings",offset,limit}.',
    );
  const context = {
    artifact: report.artifact,
    window: report.window,
    min_length: report.min_length,
    encodings: report.encodings,
    encoding_counts: report.encoding_counts,
    string_count: report.strings.length,
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_file_strings"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: [
      ...new Set(inheritedViewLimitations(parent, report.limitations)),
    ].sort(),
    unknowns: [] as string[],
  };
  if (view.kind === "summary")
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      summary: {
        ...context,
        // sample-cap: string_count reports the full total and the retained view pages the rest.
        strings: report.strings.slice(0, SUMMARY_STRING_LIMIT),
      },
      coverage: completeWithinViewCoverage(report.strings.length),
    });
  const envelope = {
    ...shared,
    kind: "file-strings" as const,
    view,
    file_strings: context,
  };
  return ok({
    ...envelope,
    ...selectViewPageWithSingleRowFallback(
      report.strings,
      view,
      { matches: undefined, project: (row) => row },
      envelope,
      "file strings",
    ),
  });
};
