import { z } from "zod";
import {
  bundleComparisonResultSchema,
  type BundleComparisonResult,
} from "../bundleComparison.js";
import { isRecord } from "../../kernel/isRecord.js";
import {
  canBorrowParsedJsonSnapshot,
  freezeOwnedJsonSnapshotSteps,
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "../immutableJson.js";
import { err, ok } from "../result.js";
import {
  completeSummaryView,
  viewResultBaseFields,
} from "./analysisViewBase.js";
import {
  boundedViewLimitations,
  byteBoundedItemsPage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  analysisViewResultInputError,
  parseAnalysisViewResult,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

export const bundleComparisonViewRequestSchema = z.strictObject({
  kind: z.literal("bundle-comparison"),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const bundleComparisonPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  artifact: z.null(),
  kind: z.literal("bundle-comparison"),
  parent_operation: z.literal("compare_bundles"),
  view: bundleComparisonViewRequestSchema,
  status: bundleComparisonResultSchema.shape.status,
  items: bundleComparisonResultSchema.shape.changes,
  byte_limited: z.boolean(),
});

type BundleComparisonView =
  | SummaryAnalysisView
  | z.output<typeof bundleComparisonViewRequestSchema>;

const reportHeader = bundleComparisonResultSchema.omit({ changes: true });
const changeRow = bundleComparisonResultSchema.shape.changes.element;
const parsedReports = new WeakMap<object, BundleComparisonResult>();
const ROWS_PER_CHECKPOINT = 128;

function* readBundleComparison(parent: AnalysisViewParent) {
  const source = parent.normalizedResult;
  if (!isRecord(source) || !Array.isArray(source.changes))
    return parseAnalysisViewResult(bundleComparisonResultSchema, parent);
  const rawChanges: readonly unknown[] = source.changes;
  const cacheKey =
    parent.sealedResult === true && isImmutableJsonSnapshot(source)
      ? source
      : undefined;
  const cached =
    cacheKey === undefined ? undefined : parsedReports.get(cacheKey);
  if (cached !== undefined) return ok(cached);
  const header = reportHeader.safeParse(source);
  const issues = header.success ? [] : [...header.error.issues];
  const sourceRows = immutableJsonSnapshotMember(cacheKey, "changes");
  const changes: BundleComparisonResult["changes"] = [];
  for (const [index, row] of rawChanges.entries()) {
    if (index > 0 && index % ROWS_PER_CHECKPOINT === 0) yield;
    const parsed = changeRow.safeParse(row);
    if (parsed.success) {
      const original = immutableJsonSnapshotMember(sourceRows, String(index));
      changes.push(
        canBorrowParsedJsonSnapshot(original, parsed.data)
          ? original
          : parsed.data,
      );
    } else {
      for (const issue of parsed.error.issues)
        issues.push({ ...issue, path: ["changes", index, ...issue.path] });
    }
  }
  if (!header.success || issues.length > 0)
    return err(analysisViewResultInputError(source, new z.ZodError(issues)));
  const report = { ...header.data, changes };
  if (cacheKey !== undefined) {
    yield* freezeOwnedJsonSnapshotSteps(report);
    parsedReports.set(cacheKey, report);
  }
  return ok(report);
}

export function* projectBundleComparisonViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<BundleComparisonView>(
    admitted,
    "summary",
    "bundle-comparison",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "Use summary for counts, bundle-comparison for change rows, or evidence-json for the complete comparison.",
    );
  const result = yield* readBundleComparison(parent);
  if (!result.ok) return result;
  const report = result.value;
  const context = {
    ...viewParentIdentity(parent, "compare_bundles"),
    artifact: null,
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [],
  };
  if (view.kind === "summary")
    return completeSummaryView(context, view, {
      status: report.status,
      counts: report.summary,
      left_bundle_sha256: report.left_bundle_sha256,
      right_bundle_sha256: report.right_bundle_sha256,
      retained_changes: report.changes.length,
    });
  const envelope = {
    ...context,
    kind: view.kind,
    view,
    status: report.status,
  };
  const page = selectByteBoundedViewRows(
    report.changes,
    view,
    { matches: undefined, project: (row) => row },
    byteBoundedItemsPageOwner(parent.evidenceId, "bundle comparison", envelope),
  );
  if (!page.ok) return page;
  return ok(byteBoundedItemsPage(envelope, page.value));
}

export const projectBundleComparisonView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectBundleComparisonViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
