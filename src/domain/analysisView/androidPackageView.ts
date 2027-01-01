import { completeSummaryView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import type { AnalysisError } from "../analysisErrorBase.js";
import { androidResultSchemas } from "../android/androidAnalysis.js";
import {
  androidManifestComponentSchema,
  androidManifestComponentsSchema,
  type AndroidManifestComponent,
} from "../android/androidManifestComponents.js";
import type { JsonValue } from "../jsonValue.js";
import { ok, type Result } from "../result.js";
import { selectByteBoundedViewRows } from "./byteBoundedViewRows.js";
import { filterSet, pickSourceOrderedFields } from "./selectViewRows.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  createAndroidComponentCounter,
  readAndroidPackageSummary,
} from "./androidPackageSummarySource.js";
import { androidViewRequestSchema } from "../android/androidPackageQuery.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  boundedViewLimitations,
  boundedViewMessages,
  completeWithinViewCoverage,
  byteBoundedItemsPage,
} from "./analysisViewCoverage.js";
import {
  ANALYSIS_VIEW_PAGE_BYTES as PAGE_BYTES,
  analysisViewPageTooLarge,
  invalidAnalysisViewOperation,
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import {
  viewPageBytesWithDigest,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";
import {
  analysisTextPageItemSchema,
  byteBoundedAnalysisTextPage,
} from "./analysisViewText.js";
import { evidenceSubjectTarget } from "../evidence.js";

const packageSchema = androidResultSchemas.inspect_android_package;
const readReport = createAnalysisViewResultReader(packageSchema);

export const androidManifestViewItemSchema = analysisTextPageItemSchema.extend({
  source_status: packageSchema.shape.manifest.shape.status,
  reported_total_bytes: packageSchema.shape.manifest.shape.reported_total_bytes,
});

export const androidComponentViewRowSchema = androidManifestComponentSchema
  .omit({ declaration_coverage: true })
  .partial()
  .extend({
    source_index: z.int().nonnegative(),
    declaration_coverage:
      androidManifestComponentSchema.shape.declaration_coverage,
  });
export const androidComponentViewContextSchema = z.strictObject({
  source_status: androidManifestComponentsSchema.shape.status,
  source_components: z.int().nonnegative(),
});
const androidPackageViewContext = (
  parent: AnalysisViewParent,
  manifestStatus: z.output<typeof packageSchema.shape.manifest.shape.status>,
) => {
  const subject = evidenceSubjectTarget(parent.subject);
  if (subject === undefined)
    return invalidAnalysisViewSubject(
      "Android package views require the recorded APK subject identity.",
    );
  return ok({
    ...viewParentIdentity(parent, "inspect_android_package"),
    artifact: { path: subject.path, sha256: subject.sha256 },
    limitations: [...parent.limitations],
    unknowns: [
      "APK signatures were not verified; package declarations do not establish authenticity or runtime behavior.",
      ...(manifestStatus === "partial"
        ? [
            "The decoded manifest is partial; exhausting retained text does not establish complete manifest coverage.",
          ]
        : []),
    ],
  });
};

export function* projectAndroidPackageSummarySteps(
  parent: AnalysisViewParent,
  view: SummaryAnalysisView,
) {
  const parsed = yield* readAndroidPackageSummary(parent);
  if (!parsed.ok) return parsed;
  const context = androidPackageViewContext(
    parent,
    parsed.value.manifest.status,
  );
  return context.ok
    ? completeSummaryView(context.value, view, parsed.value)
    : context;
}

export const projectAndroidPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof androidViewRequestSchema>
  >(admitted, "summary", "android");
  if (view === undefined)
    return invalidAnalysisView(
      "Android package Evidence supports summary, manifest and component views.",
    );
  if (parent.operation !== "inspect_android_package")
    return invalidAnalysisViewOperation(
      "Android package views require inspect_android_package Evidence.",
    );
  if (view.kind === "summary") {
    const steps = projectAndroidPackageSummarySteps(parent, view);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const contextResult = androidPackageViewContext(
    parent,
    report.manifest.status,
  );
  if (!contextResult.ok) return contextResult;
  const shared = contextResult.value;
  if (view.facet === "manifest") {
    const itemMeta = {
      source_status: report.manifest.status,
      reported_total_bytes: report.manifest.reported_total_bytes,
    };
    const base = {
      kind: "android" as const,
      facet: "manifest" as const,
      view,
      ...shared,
    };
    const page = byteBoundedAnalysisTextPage(
      report.manifest.text,
      view,
      {
        ...base,
        item: { text: "", unit: "utf16-code-units" as const, ...itemMeta },
        coverage: WIDEST_VIEW_PAGE_COVERAGE,
      } as JsonValue,
      "Manifest",
    );
    if (!page.ok) return page;
    return ok({
      ...base,
      item: { ...page.value.item, ...itemMeta },
      coverage: page.value.coverage,
    });
  }

  const rows = report.components.items;
  const context = {
    ...shared,
    source_status: report.components.status,
    source_components: rows.length,
    limitations: boundedViewLimitations(parent, report.components.limitations),
    unknowns: boundedViewMessages(
      [
        ...shared.unknowns,
        "Components are static declarations; exported declarations and SDK defaults are distinct.",
        ...(report.components.status === "complete"
          ? []
          : [
              `Component source coverage is ${report.components.status}; an empty filtered result does not establish absence from the complete manifest.`,
            ]),
      ],
      parent.evidenceId,
      "unknowns",
    ),
  };
  const tooLarge = (): Result<never, AnalysisError> =>
    analysisViewPageTooLarge(
      parent.evidenceId,
      "The Android component view exceeds the analysis-view byte budget; select fewer fields or a smaller page. Complete parent Evidence remains retained.",
      { facet: view.facet },
    );
  const exceedsPageBytes = (value: object) =>
    viewPageBytesWithDigest(value as JsonValue) > PAGE_BYTES;
  const finish = <Page extends object>(result: Page) =>
    exceedsPageBytes(result) ? tooLarge() : ok(result);
  if (exceedsPageBytes({ ...context, view })) return tooLarge();
  const kinds = filterSet(view.kinds);
  const names = filterSet(view.names);
  const actions = filterSet(view.actions);
  const filtered =
    kinds !== undefined ||
    names !== undefined ||
    actions !== undefined ||
    view.exported !== undefined;
  const matches = (row: AndroidManifestComponent): boolean =>
    (kinds === undefined || kinds.has(row.kind)) &&
    (names === undefined ||
      names.has(row.name) ||
      names.has(row.declared_name)) &&
    (actions === undefined ||
      row.actions.some((action) => actions.has(action))) &&
    (view.exported === undefined || row.exported === view.exported);

  if (view.facet === "component-summary") {
    const counter = createAndroidComponentCounter();
    for (const row of rows) if (matches(row)) counter.add(row);
    return finish({
      ...context,
      kind: "android" as const,
      facet: "component-summary" as const,
      view,
      summary: counter.counts,
      coverage: completeWithinViewCoverage(rows.length),
    });
  }

  const envelope = {
    ...context,
    kind: "android" as const,
    facet: "components" as const,
    view,
    items: [],
    byte_limited: false,
    coverage: WIDEST_VIEW_PAGE_COVERAGE,
  };
  const fields = filterSet<string>(view.fields);
  const selectedRows = selectByteBoundedViewRows(
    rows,
    view,
    {
      matches: filtered ? matches : undefined,
      project: (row, source_index) => ({
        source_index,
        ...pickSourceOrderedFields(row, fields),
        declaration_coverage: row.declaration_coverage,
      }),
    },
    {
      parentEvidenceId: parent.evidenceId,
      envelope: envelope as unknown as JsonValue,
      facet: view.facet,
    },
  );
  if (!selectedRows.ok) return tooLarge();

  return finish(byteBoundedItemsPage(envelope, selectedRows.value));
};
