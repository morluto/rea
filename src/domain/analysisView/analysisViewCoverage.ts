import { viewParentIdentity } from "./viewParentIdentity.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { z } from "zod";

export const analysisViewCoverageSchema = z.strictObject({
  status: z.enum(["complete-within-view", "page", "empty"]),
  examined: z.int().nonnegative(),
  total: z.int().nonnegative(),
  next_offset: z.int().nonnegative().nullable(),
  exhausted: z.boolean(),
});

const unknownViewCoverageSchema = z.strictObject({
  status: z.literal("unknown"),
  examined: z.literal(0),
  total: z.null(),
  next_offset: z.null(),
  exhausted: z.null(),
});

export const unknownableViewCoverageSchema = z.union([
  analysisViewCoverageSchema,
  unknownViewCoverageSchema,
]);

const unavailableViewCoverageSchema = z.strictObject({
  status: z.literal("unavailable"),
  examined: z.literal(0),
  total: z.null(),
  next_offset: z.null(),
  exhausted: z.literal(false),
});

export const nullableCollectionViewCoverageSchema = z.discriminatedUnion(
  "status",
  [analysisViewCoverageSchema, unavailableViewCoverageSchema],
);

export type AnalysisViewCoverage = z.output<typeof analysisViewCoverageSchema>;

export const unknownViewCoverage = (): z.output<
  typeof unknownViewCoverageSchema
> => ({
  status: "unknown",
  examined: 0,
  total: null,
  next_offset: null,
  exhausted: null,
});
export const unavailableViewCoverage = (): z.output<
  typeof unavailableViewCoverageSchema
> => ({
  status: "unavailable",
  examined: 0,
  total: null,
  next_offset: null,
  exhausted: false,
});

export const completeWithinViewCoverage = (
  returned: number,
): AnalysisViewCoverage => ({
  status: "complete-within-view",
  examined: returned,
  total: returned,
  next_offset: null,
  exhausted: true,
});

export const pageViewCoverage = (
  offset: number,
  examined: number,
  total: number,
): AnalysisViewCoverage => {
  const exhausted = offset >= total || offset + examined >= total;
  return {
    status: examined === 0 ? "empty" : "page",
    examined,
    total,
    next_offset: exhausted ? null : offset + examined,
    exhausted,
  };
};

export const selectedViewPage = <
  Page extends { readonly rows: readonly unknown[]; readonly total: number },
>(
  offset: number,
  { rows, total }: Page,
): { items: Page["rows"]; coverage: AnalysisViewCoverage } => ({
  items: rows,
  coverage: pageViewCoverage(offset, rows.length, total),
});

export const byteBoundedItemsPage = <
  Context extends { readonly view: { readonly offset: number } },
  Page extends {
    readonly rows: readonly unknown[];
    readonly total: number;
    readonly byte_limited: boolean;
  },
>(
  context: Context,
  page: Page,
) => {
  const { items, coverage } = selectedViewPage(context.view.offset, page);
  return { ...context, items, byte_limited: page.byte_limited, coverage };
};

export const ANALYSIS_VIEW_MESSAGE_BYTE_LIMIT = 256 * 1024;

const messageWireBytes = (value: string): number => (value.length * 18 + 6) * 3;

export const boundedViewMessages = (
  values: readonly string[],
  parentEvidenceId: string,
  field: "limitations" | "unknowns",
  required: readonly string[] = [],
): string[] => {
  const unique = new Set(values);
  for (const value of required) unique.add(value);
  let totalBytes = 0;
  for (const value of unique) {
    totalBytes += messageWireBytes(value);
    if (totalBytes > ANALYSIS_VIEW_MESSAGE_BYTE_LIMIT) break;
  }
  if (totalBytes <= ANALYSIS_VIEW_MESSAGE_BYTE_LIMIT)
    return [...unique].sort(compareUnicodeCodePoints);

  const count = unique.size;
  const notice = (omitted: number): string =>
    `${String(omitted)} additional ${field} omitted from this view; consult source parent Evidence ${parentEvidenceId} for the complete list (the caller-supplied record, or its retaining session).`;
  let remaining =
    ANALYSIS_VIEW_MESSAGE_BYTE_LIMIT - messageWireBytes(notice(count));
  const retained: string[] = [];
  const select = (messages: ReadonlySet<string>) => {
    const candidates: string[] = [];
    for (const value of messages)
      if (messageWireBytes(value) <= remaining) candidates.push(value);
    for (const value of candidates.sort(compareUnicodeCodePoints)) {
      const bytes = messageWireBytes(value);
      if (bytes > remaining) continue;
      retained.push(value);
      remaining -= bytes;
    }
  };
  if (required.length > 0) {
    const priority = new Set(required);
    for (const value of priority) unique.delete(value);
    select(priority);
  }
  select(unique);
  if (required.length > 0) retained.sort(compareUnicodeCodePoints);
  retained.push(notice(count - retained.length));
  return retained;
};

export const boundedViewLimitations = (
  parent: Pick<AnalysisViewParent, "evidenceId" | "limitations">,
  reportLimitations?: readonly string[],
  required?: readonly string[],
): string[] =>
  boundedViewMessages(
    reportLimitations === undefined
      ? parent.limitations
      : [...parent.limitations, ...reportLimitations],
    parent.evidenceId,
    "limitations",
    required,
  );

export const artifactReportContext = <
  Operation extends string,
  Digest extends string | null,
>(
  parent: AnalysisViewParent,
  operation: Operation,
  report: {
    readonly artifact: { readonly path: string; readonly sha256: Digest };
    readonly limitations: readonly string[];
  },
) => ({
  ...viewParentIdentity(parent, operation),
  artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
  limitations: boundedViewLimitations(parent, report.limitations),
});
