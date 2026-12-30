import { viewParentIdentity } from "./viewParentIdentity.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { sortRowsSteps } from "../canonicalOrdering.js";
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

function* collectMessages(
  values: Iterable<string>,
  checkpoint: (() => boolean) | undefined,
): Generator<void, Set<string>> {
  if (checkpoint === undefined) return new Set(values);
  const unique = new Set<string>();
  for (const value of values) {
    if (checkpoint()) yield;
    unique.add(value);
  }
  return unique;
}

function* boundedViewMessagesSteps(
  values: Iterable<string>,
  parentEvidenceId: string,
  field: "limitations" | "unknowns",
  required: readonly string[],
  checkpoint?: () => boolean,
): Generator<void, string[]> {
  const unique = yield* collectMessages(values, checkpoint);
  const priority = yield* collectMessages(required, checkpoint);
  for (const value of priority) {
    if (checkpoint?.()) yield;
    unique.add(value);
  }
  let totalBytes = 0;
  const fitting: string[] = [];
  for (const value of unique) {
    if (checkpoint?.()) yield;
    totalBytes += messageWireBytes(value);
    if (totalBytes > ANALYSIS_VIEW_MESSAGE_BYTE_LIMIT) break;
    fitting.push(value);
  }
  if (totalBytes <= ANALYSIS_VIEW_MESSAGE_BYTE_LIMIT)
    return yield* sortRowsSteps(fitting, compareUnicodeCodePoints, checkpoint);

  const count = unique.size;
  const notice = (omitted: number): string =>
    `${String(omitted)} additional ${field} omitted from this view; consult source parent Evidence ${parentEvidenceId} for the complete list (the caller-supplied record, or its retaining session).`;
  let remaining =
    ANALYSIS_VIEW_MESSAGE_BYTE_LIMIT - messageWireBytes(notice(count));
  let retained: string[] = [];
  function* select(messages: ReadonlySet<string>): Generator<void, void> {
    const candidates: string[] = [];
    for (const value of messages) {
      if (checkpoint?.()) yield;
      if (messageWireBytes(value) <= remaining) candidates.push(value);
    }
    const sorted = yield* sortRowsSteps(
      candidates,
      compareUnicodeCodePoints,
      checkpoint,
    );
    for (const value of sorted) {
      if (checkpoint?.()) yield;
      const bytes = messageWireBytes(value);
      if (bytes > remaining) continue;
      retained.push(value);
      remaining -= bytes;
    }
  }
  if (priority.size > 0) {
    for (const value of priority) {
      if (checkpoint?.()) yield;
      unique.delete(value);
    }
    yield* select(priority);
  }
  yield* select(unique);
  if (priority.size > 0)
    retained = yield* sortRowsSteps(
      retained,
      compareUnicodeCodePoints,
      checkpoint,
    );
  retained.push(notice(count - retained.length));
  return retained;
}

export const boundedViewMessages = (
  values: readonly string[],
  parentEvidenceId: string,
  field: "limitations" | "unknowns",
  required: readonly string[] = [],
): string[] => {
  const steps = boundedViewMessagesSteps(
    values,
    parentEvidenceId,
    field,
    required,
  );
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export function* boundedViewLimitationsSteps(
  parent: Pick<AnalysisViewParent, "evidenceId" | "limitations">,
  reportLimitations: readonly string[],
  required: readonly string[] = [],
): Generator<void, string[]> {
  function* limitations() {
    yield* parent.limitations;
    yield* reportLimitations;
  }
  let operations = 0;
  return yield* boundedViewMessagesSteps(
    limitations(),
    parent.evidenceId,
    "limitations",
    required,
    () => ++operations % 128 === 0,
  );
}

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
