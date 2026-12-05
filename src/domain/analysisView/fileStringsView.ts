import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import {
  FILE_STRING_ENCODINGS,
  fileStringsSchema,
  type FileStrings,
} from "../native/fileStrings.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  completeWithinViewCoverage,
  selectedViewPage,
} from "./analysisViewCoverage.js";

/** Strings the summary lists in offset order before the view pages the rest. */
export const SUMMARY_STRING_LIMIT = 64;

/** Index pages of the retained strings, in offset order. */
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

/** Shared facts of the parent scan, without its string rows. */
const fileStringsContextSchema = fileStringsSchema
  .omit({ strings: true, limitations: true })
  .extend({
    string_count: z.number().int().nonnegative(),
    encoding_counts: z
      .array(
        z.strictObject({
          encoding: z.enum(FILE_STRING_ENCODINGS),
          count: z.number().int().nonnegative(),
        }),
      )
      .describe("Strings found per selected encoding"),
  });

export const fileStringsSummarySchema = fileStringsContextSchema.extend({
  strings: fileStringsSchema.shape.strings.describe(
    `The first ${String(SUMMARY_STRING_LIMIT)} strings in offset order; when string_count is larger, page the rest with view {kind:"file-strings",offset:${String(SUMMARY_STRING_LIMIT)}}.`,
  ),
});

export const fileStringsPageContextSchema = fileStringsContextSchema;

export const fileStringsViewItemsSchema = fileStringsSchema.shape.strings;

/**
 * Summarize the string list or page it. The summary answers which encodings
 * hold text and where it starts; the view reads any later range without
 * rerunning the scan.
 */
export const projectFileStringsView = (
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
    string_count: report.strings.length,
    encoding_counts: report.encodings.map((encoding) => ({
      encoding,
      count: report.strings.filter((entry) => entry.encoding === encoding)
        .length,
    })),
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_file_strings"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: [
      ...new Set([...parent.limitations, ...report.limitations]),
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
  return ok({
    ...shared,
    kind: "file-strings" as const,
    view,
    file_strings: context,
    ...selectedViewPage(view.offset, {
      rows: report.strings.slice(view.offset, view.offset + view.limit),
      total: report.strings.length,
    }),
  });
};
