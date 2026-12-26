import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";
import { digestSchema } from "../digests.js";
import {
  nativeUiResultSchema,
  nativeUiScenarioInputSchema,
  type NativeUiObservationResult,
} from "../native/nativeUiObservation.js";
import { ok } from "../result.js";
import {
  completeSummaryView,
  summaryViewResultBase,
  viewResultBaseFields,
} from "./analysisViewBase.js";
import {
  boundedViewLimitations,
  byteBoundedItemsPage,
} from "./analysisViewCoverage.js";
import { analysisViewPageFields } from "./analysisViewPageFields.js";
import { createReportProjector } from "./analysisViewParent.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";

const OPERATION = "capture_native_ui_scenario";
const count = z.int().nonnegative();
const step = nativeUiResultSchema.shape.steps.element.shape;
const action = z.enum(
  nativeUiScenarioInputSchema.shape.steps.element.options.map(
    (option) => option.shape.kind.value,
  ),
);
const snapshotSchema = z.strictObject({
  node_count: count,
  truncated: z.boolean(),
  gap_count: count,
  screenshot_available: z.boolean(),
});
const contextFields = {
  parent_operation: z.literal(OPERATION),
  screenshot_requested: z.boolean().nullable(),
  accessibility_requested: z.boolean().nullable(),
};

export const nativeUiScenarioViewRequestSchema = z.strictObject(
  analysisViewPageFields("native-ui-scenario"),
);

export const nativeUiScenarioSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  ...contextFields,
  summary: z.strictObject({
    steps: z.strictObject({
      total: count,
      completed: count,
      failed: count,
      cancelled: count,
    }),
    first_unsuccessful_step_index: step.index.nullable(),
    first_incomplete_step_index: step.index.nullable(),
    initial: snapshotSchema,
    after_snapshots: z.strictObject({
      available: count,
      truncated: count,
      gap_count: count,
      screenshots: count,
    }),
  }),
});

export const nativeUiScenarioPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  ...contextFields,
  kind: z.literal("native-ui-scenario"),
  view: nativeUiScenarioViewRequestSchema,
  byte_limited: z.boolean(),
  items: z.array(
    z.strictObject({
      index: step.index,
      action: action.nullable(),
      outcome: step.outcome,
      before: snapshotSchema,
      after: snapshotSchema.nullable(),
    }),
  ),
});

type Snapshot = NativeUiObservationResult["initial"];

const snapshotFacts = (snapshot: Snapshot) => ({
  node_count: snapshot.nodes.length,
  truncated: snapshot.truncated,
  gap_count: snapshot.gaps.length,
  screenshot_available: snapshot.screenshot !== null,
});

const stepFacts = (record: NativeUiObservationResult["steps"][number]) => ({
  index: record.index,
  action: action.safeParse(record.kind).data ?? null,
  outcome: record.outcome,
  before: snapshotFacts(record.before),
  after: record.after === null ? null : snapshotFacts(record.after),
});

const summarize = (
  report: NativeUiObservationResult,
  screenshotRequested: boolean | null,
) => {
  const steps = {
    total: report.steps.length,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
  const afterSnapshots = {
    available: 0,
    truncated: 0,
    gap_count: 0,
    screenshots: 0,
  };
  const incomplete = (snapshot: Snapshot) =>
    snapshot.truncated ||
    snapshot.gaps.length > 0 ||
    (screenshotRequested === true && snapshot.screenshot === null);
  let unsuccessful: number | null = null;
  let partial: number | null = null;
  for (const { index, outcome, before, after } of report.steps) {
    steps[outcome]++;
    if (outcome !== "completed") unsuccessful ??= index;
    if (after === null || incomplete(before) || incomplete(after))
      partial ??= index;
    if (after === null) continue;
    afterSnapshots.available++;
    if (after.truncated) afterSnapshots.truncated++;
    afterSnapshots.gap_count += after.gaps.length;
    if (after.screenshot !== null) afterSnapshots.screenshots++;
  }
  return {
    steps,
    first_unsuccessful_step_index: unsuccessful,
    first_incomplete_step_index: partial,
    initial: snapshotFacts(report.initial),
    after_snapshots: afterSnapshots,
  };
};

export const projectNativeUiScenarioView = createReportProjector(
  nativeUiResultSchema.extend({ target_sha256: digestSchema }),
  ["summary", "native-ui-scenario"],
  "Native UI scenario Evidence supports summary and native-ui-scenario views.",
  (
    parent,
    view:
      | SummaryAnalysisView
      | z.output<typeof nativeUiScenarioViewRequestSchema>,
    report,
  ) => {
    const parameters = isRecord(parent.parameters)
      ? parent.parameters
      : undefined;
    const shared = {
      ...viewParentIdentity(parent, OPERATION),
      artifact: {
        path: parent.artifact?.path ?? "",
        sha256: report.target_sha256,
      },
      screenshot_requested:
        typeof parameters?.screenshot === "boolean"
          ? parameters.screenshot
          : null,
      accessibility_requested:
        typeof parameters?.accessibility === "boolean"
          ? parameters.accessibility
          : null,
      limitations: boundedViewLimitations(parent, report.limitations),
      unknowns: [
        "Outcomes describe recorded steps. Missing observations leave application effects unknown, even after a failed or cancelled step.",
      ],
    };
    if (view.kind === "summary")
      return completeSummaryView(
        shared,
        view,
        summarize(report, shared.screenshot_requested),
        report.steps.length,
      );
    const context = { ...shared, kind: view.kind, view };
    const page = selectByteBoundedViewRows(
      report.steps,
      view,
      { matches: undefined, project: stepFacts },
      byteBoundedItemsPageOwner(parent.evidenceId, "native UI step", context),
    );
    return page.ok ? ok(byteBoundedItemsPage(context, page.value)) : page;
  },
);
