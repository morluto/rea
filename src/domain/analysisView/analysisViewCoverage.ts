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

interface ViewMessageSelection {
  readonly count: number;
  readonly messages: string[];
}

interface ViewMessageSource {
  readonly values: Iterable<string>;
  readonly parentEvidenceId: string;
  readonly field: "limitations" | "unknowns";
  readonly required: readonly string[];
}

function* selectViewMessagesSteps(
  { values, parentEvidenceId, field, required }: ViewMessageSource,
  checkpoint?: () => boolean,
): Generator<void, ViewMessageSelection> {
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
  const count = unique.size;
  if (totalBytes <= ANALYSIS_VIEW_MESSAGE_BYTE_LIMIT)
    return {
      count,
      messages: yield* sortRowsSteps(
        fitting,
        compareUnicodeCodePoints,
        checkpoint,
      ),
    };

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
  return { count, messages: retained };
}

const selectViewMessages = (
  source: ViewMessageSource,
): ViewMessageSelection => {
  const steps = selectViewMessagesSteps(source);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const boundedViewMessages = (
  values: readonly string[],
  parentEvidenceId: string,
  field: ViewMessageSource["field"],
  required: readonly string[] = [],
): string[] =>
  selectViewMessages({ values, parentEvidenceId, field, required }).messages;

type LimitationParent = Pick<AnalysisViewParent, "evidenceId" | "limitations">;
type LimitationGroups = readonly (readonly string[])[];

const limitationSource = (
  parent: LimitationParent,
  groups: LimitationGroups,
  required: readonly string[],
): ViewMessageSource => {
  function* values() {
    yield* parent.limitations;
    for (const group of groups) yield* group;
  }
  return {
    values: values(),
    parentEvidenceId: parent.evidenceId,
    field: "limitations",
    required,
  };
};

export function* boundedViewLimitationsSteps(
  parent: LimitationParent,
  reportLimitations: readonly string[],
  required: readonly string[] = [],
): Generator<void, string[]> {
  let operations = 0;
  const selection = yield* selectViewMessagesSteps(
    limitationSource(parent, [reportLimitations], required),
    () => ++operations % 128 === 0,
  );
  return selection.messages;
}

export const selectViewLimitations = (
  parent: LimitationParent,
  groups: LimitationGroups = [],
  required: readonly string[] = [],
): ViewMessageSelection =>
  selectViewMessages(limitationSource(parent, groups, required));

export const boundedViewLimitations = (
  parent: LimitationParent,
  reportLimitations: readonly string[] = [],
  required?: readonly string[],
): string[] =>
  selectViewLimitations(parent, [reportLimitations], required).messages;

export const artifactReportIdentity = <
  Operation extends string,
  Digest extends string | null,
>(
  parent: AnalysisViewParent,
  operation: Operation,
  { path, sha256 }: { readonly path: string; readonly sha256: Digest },
) => ({
  ...viewParentIdentity(parent, operation),
  artifact: { path, sha256 },
});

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
  ...artifactReportIdentity(parent, operation, report.artifact),
  limitations: boundedViewLimitations(parent, report.limitations),
});
