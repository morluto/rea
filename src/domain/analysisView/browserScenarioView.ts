import { completeSummaryView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { WIDEST_VIEW_PAGE_COVERAGE } from "./analysisViewPageBudget.js";
import type { JsonValue } from "../jsonValue.js";
import type { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import type { z } from "zod";
import {
  retainedBrowserScenarioCaptureSchema,
  type RetainedBrowserScenarioCapture as BrowserScenarioCapture,
} from "../browserScenarioCapture.js";
import type { BrowserScenarioStep as Step } from "../browserScenarioCaptureValues.js";
import { incrementCount } from "../valueCounts.js";
import { sortedCountEntries } from "./analysisViewCounts.js";
import { selectViewRows } from "./selectViewRows.js";
import { ok, type Result } from "../result.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  pageViewCoverage,
  unavailableViewCoverage,
  type AnalysisViewCoverage,
} from "./analysisViewCoverage.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { byteBoundedAnalysisTextPage } from "./analysisViewText.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  ARTIFACT_SECTIONS,
  stepRowSchema,
  browserScenarioSummarySchema,
  stepSectionsSchema,
  summaryStepSchema,
  focusAccessibilitySchema,
  browserScenarioViewItemsSchema,
  type BrowserScenarioViewRequest,
  type ArtifactSection,
} from "./browserScenarioViewSchemas.js";

import {
  browserScenarioTransactionGroups,
  summarizeBrowserScenarioNetwork,
} from "./browserScenarioNetworkView.js";
import type { RetainedViewOperationName } from "./retainedViewOperations.js";

const OPERATION =
  "capture_browser_scenario" as const satisfies RetainedViewOperationName;
const readCapture = createAnalysisViewResultReader(
  retainedBrowserScenarioCaptureSchema,
);

const sameUrl = (
  left: Step["after_url"] | undefined,
  right: Step["before_url"],
): boolean =>
  left !== undefined &&
  left.url === right.url &&
  left.redacted === right.redacted;

const stepSections = (step: Step): z.infer<typeof stepSectionsSchema> => {
  const sections: z.infer<typeof stepSectionsSchema> = {
    captured: [],
    missing: [],
    truncated: [],
  };
  for (const section of ARTIFACT_SECTIONS) {
    const { state } = step.artifacts[section];
    if (state !== "not_requested") sections[state].push(section);
  }
  return sections;
};

const summaryStep = (
  step: Step,
  previous: Step | undefined,
): z.infer<typeof summaryStepSchema> => ({
  step_index: step.step_index,
  step_id: step.step_id,
  action: step.action,
  status: step.status,
  error: step.error,
  elapsed_ms: step.elapsed_ms,
  ...(sameUrl(previous?.after_url, step.before_url)
    ? {}
    : { before_url: step.before_url }),
  after_url: step.after_url,
  events: {
    sequence_start: step.event_sequence_start,
    sequence_end: step.event_sequence_end,
  },
  sections: stepSections(step),
  completeness: step.completeness.status,
});

/** The first unsuccessful step explains a failure; otherwise the final screen does. */
const focusAccessibility = (
  steps: readonly Step[],
): z.infer<typeof focusAccessibilitySchema> => {
  const unsuccessful = steps.findIndex(({ status }) => status !== "completed");
  const focusIndex = unsuccessful === -1 ? steps.length - 1 : unsuccessful;
  const focus = steps[focusIndex];
  if (focus === undefined) throw new Error("Capture has no steps");
  const kind =
    unsuccessful === -1 ? ("last-step" as const) : "first-unsuccessful-step";
  let index = focusIndex;
  while (
    index >= 0 &&
    steps[index]?.artifacts.accessibility?.state !== "captured"
  )
    index -= 1;
  const source = index < 0 ? undefined : steps[index];
  return {
    focus_step_index: focusIndex,
    focus: kind,
    step_index: source === undefined ? null : index,
    accessibility: (source ?? focus).artifacts.accessibility,
  };
};

const eventCounts = (
  capture: BrowserScenarioCapture,
): z.infer<typeof browserScenarioSummarySchema>["events"] => {
  const kinds = new Map<
    BrowserScenarioCapture["events"]["items"][number]["kind"],
    number
  >();
  for (const event of capture.events.items) incrementCount(kinds, event.kind);
  const { omissions } = capture.events;
  return {
    retained: capture.events.retained,
    dropped: capture.events.dropped,
    by_kind: sortedCountEntries(kinds).map(([kind, count]) => ({
      kind,
      count,
    })),
    omissions: {
      by_kind: omissions.by_kind,
      network_transactions: omissions.network_transactions.length,
      network_transaction_range: omissions.network_transaction_range,
    },
  };
};

const selected = <Value>(
  filter: readonly Value[] | undefined,
): ((value: Value) => boolean) => {
  if (filter === undefined) return () => true;
  const values = new Set(filter);
  return (value) => values.has(value);
};

const stepRow = (
  { artifacts: recorded, ...step }: Step,
  selection: ReadonlySet<ArtifactSection>,
): z.infer<typeof stepRowSchema> => {
  const artifacts: z.infer<typeof stepRowSchema>["artifacts"] = {};
  const omitted: z.infer<typeof stepRowSchema>["omitted_artifacts"] = [];
  for (const section of ARTIFACT_SECTIONS) {
    const artifact = recorded[section];
    if (selection.has(section))
      Object.assign(artifacts, { [section]: artifact });
    else if (artifact.state !== "not_requested")
      omitted.push({ section, state: artifact.state });
  }
  return { ...step, artifacts, omitted_artifacts: omitted };
};

/** Scan matching rows once and materialize only the requested page. */
const selectedPage = <Collection extends string, Input, Row>(
  source: readonly Input[],
  view: {
    readonly collection: Collection;
    readonly offset: number;
    readonly limit: number;
  },
  matches: (item: Input, index: number) => boolean,
  project: (item: Input, index: number) => Row,
  context: { readonly parent_evidence_id: string },
) => {
  const page = selectByteBoundedViewRows(
    source,
    view,
    { matches, project },
    {
      parentEvidenceId: context.parent_evidence_id,
      facet: `browser scenario ${view.collection}`,
      envelope: {
        ...context,
        items: { collection: view.collection, rows: [] },
        coverage: PLACEHOLDER_COVERAGE,
      } as JsonValue,
    },
  );
  const { rows, total } = page.ok
    ? page.value
    : selectViewRows(source, { ...view, limit: 1 }, matches, project);
  return ok({
    items: { collection: view.collection, rows },
    coverage: pageViewCoverage(view.offset, rows.length, total),
  });
};

/** Text offsets are UTF-16 positions in the exact digest-bound retained artifact. */
const textPage = (
  capture: BrowserScenarioCapture,
  view: Extract<BrowserScenarioViewRequest, { collection: "text" }>,
  context: Record<string, unknown>,
) => {
  const artifact = capture.steps[view.step_index]!.artifacts[view.artifact];
  const value = artifact.state === "captured" ? artifact.value : null;
  const itemsBase = {
    collection: "text" as const,
    step_index: view.step_index,
    artifact: view.artifact,
    state: artifact.state,
    reason: "reason" in artifact ? artifact.reason : null,
    sha256: value?.sha256 ?? null,
    bytes: value?.bytes ?? null,
    observed: artifact.state === "truncated" ? artifact.observed : null,
    retained: artifact.state === "truncated" ? artifact.retained : null,
  };
  const page =
    value === null
      ? ok({ item: { text: null }, coverage: unavailableViewCoverage() })
      : byteBoundedAnalysisTextPage(
          value.text,
          view,
          {
            ...context,
            items: { ...itemsBase, text: "" },
            coverage: WIDEST_VIEW_PAGE_COVERAGE,
          } as JsonValue,
          "Scenario artifact text",
        );
  if (!page.ok) return page;
  return ok({
    items: {
      ...itemsBase,
      text: page.value.item.text,
    },
    coverage: page.value.coverage,
  });
};

/** One stable page of exact recorded facts; no whole-result filtering arrays. */
const pageRecords = (
  capture: BrowserScenarioCapture,
  view: Exclude<BrowserScenarioViewRequest, { collection: "text" }>,
  context: { readonly parent_evidence_id: string },
): Result<
  {
    readonly items: z.infer<typeof browserScenarioViewItemsSchema>;
    readonly coverage: AnalysisViewCoverage;
  },
  AnalysisResourceConstraintError
> => {
  const stepSelected = selected(view.step_indices);
  if (view.collection === "steps") {
    const artifacts = new Set(view.artifacts);
    return selectedPage(
      capture.steps,
      view,
      ({ step_index }) => stepSelected(step_index),
      (step) => stepRow(step, artifacts),
      context,
    );
  }
  const kindSelected = selected(view.event_kinds);
  const transactionSelected = selected(view.transaction_ids);
  if (view.collection === "transactions") {
    return selectedPage(
      browserScenarioTransactionGroups(capture),
      view,
      (group) =>
        transactionSelected(group.transaction_id) &&
        (view.step_indices === undefined ||
          group.source_item_indices.some((index) =>
            stepSelected(capture.events.items[index]!.step_index),
          )),
      (group) => {
        const events: {
          item_index: number;
          event: BrowserScenarioCapture["events"]["items"][number];
        }[] = [];
        const omitted: {
          item_index: number;
          kind: BrowserScenarioCapture["events"]["items"][number]["kind"];
        }[] = [];
        for (const item_index of group.source_item_indices) {
          const event = capture.events.items[item_index]!;
          if (kindSelected(event.kind)) events.push({ item_index, event });
          else omitted.push({ item_index, kind: event.kind });
        }
        return {
          transaction_id: group.transaction_id,
          source_item_indices: [...group.source_item_indices],
          events,
          omitted_events: omitted,
        };
      },
      context,
    );
  }
  return selectedPage(
    capture.events.items,
    view,
    (event) =>
      stepSelected(event.step_index) &&
      kindSelected(event.kind) &&
      (view.transaction_ids === undefined ||
        ("transaction_id" in event &&
          transactionSelected(event.transaction_id))),
    (event, item_index) => ({ item_index, event }),
    context,
  );
};

/** Project retained scenario Evidence without relaunching the browser or replaying actions. */
export const projectBrowserScenarioView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView | BrowserScenarioViewRequest>(
    admitted,
    "summary",
    "browser-scenario",
  );
  if (view === undefined)
    return invalidAnalysisView(
      'Parent Evidence operation "capture_browser_scenario" supports summary and browser-scenario views, plus compatible environment views.',
    );
  const parsed = readCapture(parent);
  if (!parsed.ok) return parsed;
  const capture = parsed.value;
  const shared = {
    ...viewParentIdentity(parent, OPERATION),
    artifact: null,
    limitations: [...parent.limitations],
    unknowns: [
      "Step states record one controlled replay; they do not establish the application's current state.",
      "Event step references record receipt attribution; they do not prove an action caused a transaction.",
      ...(capture.events.dropped > 0
        ? [
            `${String(capture.events.dropped)} events were dropped by capture budgets; counts and pages cover retained events only.`,
          ]
        : []),
    ],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, {
      browser: capture.browser,
      scenario: capture.scenario,
      duration_ms: capture.duration_ms,
      completeness: capture.completeness,
      steps: capture.steps.map((step, index) =>
        summaryStep(step, capture.steps[index - 1]),
      ),
      final_accessibility: focusAccessibility(capture.steps),
      events: eventCounts(capture),
      network: summarizeBrowserScenarioNetwork(capture),
      limitation_count: shared.limitations.length,
    });
  if (
    view.collection === "text" &&
    capture.steps[view.step_index] === undefined
  )
    return invalidAnalysisView(
      "The selected step is not present in the retained capture.",
      "step_index",
    );
  const context = {
    kind: "browser-scenario" as const,
    view,
    ...shared,
    source_completeness: capture.completeness,
    source_events: {
      retained: capture.events.retained,
      dropped: capture.events.dropped,
    },
    source_network_omissions: {
      transactions: capture.events.omissions.network_transactions.length,
      transaction_range: capture.events.omissions.network_transaction_range,
    },
  };
  const page =
    view.collection === "text"
      ? textPage(capture, view, context)
      : pageRecords(capture, view, context);
  if (!page.ok) return page;
  return ok({ ...context, ...page.value });
};
