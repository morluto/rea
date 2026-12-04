import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import type { AnalysisError } from "../analysisErrorBase.js";
import { androidResultSchemas } from "../android/androidAnalysis.js";
import {
  androidAppFunctionsSchema,
  androidAppFunctionsSummarySchema,
  summarizeAndroidAppFunctions,
} from "../android/androidAppFunctions.js";
import {
  androidManifestComponentSchema,
  androidManifestComponentsSchema,
  type AndroidManifestComponent,
} from "../android/androidManifestComponents.js";
import type { JsonValue } from "../jsonValue.js";
import { err, ok, type Result } from "../result.js";
import { selectByteBoundedViewRows } from "./byteBoundedViewRows.js";
import { filterSet, pickSourceOrderedFields } from "./selectViewRows.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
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
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import {
  ANALYSIS_VIEW_PAGE_BYTES as PAGE_BYTES,
  analysisViewPageTooLarge,
  analysisViewInputError,
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import {
  viewPageBytesWithDigest,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";
import {
  analysisTextPage,
  analysisTextPageItemSchema,
} from "./analysisViewText.js";
import { evidenceSubjectTarget } from "../evidence.js";

const packageSchema = androidResultSchemas.inspect_android_package;
const readReport = createAnalysisViewResultReader(packageSchema);

export const androidManifestViewItemSchema = analysisTextPageItemSchema.extend({
  source_status: packageSchema.shape.manifest.shape.status,
  reported_total_bytes: packageSchema.shape.manifest.shape.reported_total_bytes,
});

/** Parent-array ordinal and declaration coverage survive every field selection. */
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
const booleanCountsSchema = z.strictObject({
  true: z.int().nonnegative(),
  false: z.int().nonnegative(),
  unknown: z.int().nonnegative(),
});
export const androidComponentSummarySchema = z.strictObject({
  matching_components: z.int().nonnegative(),
  by_kind: z.strictObject({
    activity: z.int().nonnegative(),
    "activity-alias": z.int().nonnegative(),
    service: z.int().nonnegative(),
    receiver: z.int().nonnegative(),
    provider: z.int().nonnegative(),
  }),
  exported_declarations: booleanCountsSchema,
  exported_defaults: booleanCountsSchema,
  declaration_coverage: z.strictObject({
    complete: z.int().nonnegative(),
    partial: z.int().nonnegative(),
  }),
});

/** Package declarations with component and AppFunctions summaries; detailed rows and manifest text view separately. */
export const androidPackageSummarySchema = packageSchema
  .omit({ app_functions: true })
  .extend({
    manifest: packageSchema.shape.manifest.omit({ text: true }).extend({
      text_code_units: z.int().nonnegative(),
      text_included: z.literal(false),
    }),
    components: androidManifestComponentsSchema
      .omit({ items: true })
      .extend(androidComponentSummarySchema.shape)
      .describe(
        "Component counts; page declarations with view facet components, or count a filtered set with component-summary",
      ),
    app_functions_summary: androidAppFunctionsSchema
      .omit({ services: true, schemas: true })
      .extend(androidAppFunctionsSummarySchema.shape)
      .describe(
        "AppFunctions status, limitations and counts; inspect service bindings and XML schema rows with view facet app-functions",
      ),
  });

/** Count components that satisfy `matches`, by kind, export and coverage. */
const countComponents = (
  rows: readonly AndroidManifestComponent[],
  matches: (row: AndroidManifestComponent) => boolean,
): z.output<typeof androidComponentSummarySchema> => {
  const summary: z.output<typeof androidComponentSummarySchema> = {
    matching_components: 0,
    by_kind: {
      activity: 0,
      "activity-alias": 0,
      service: 0,
      receiver: 0,
      provider: 0,
    },
    exported_declarations: { true: 0, false: 0, unknown: 0 },
    exported_defaults: { true: 0, false: 0, unknown: 0 },
    declaration_coverage: { complete: 0, partial: 0 },
  };
  const state = (value: boolean | null) =>
    value === null ? "unknown" : value ? "true" : "false";
  for (const row of rows) {
    if (!matches(row)) continue;
    summary.matching_components++;
    summary.by_kind[row.kind]++;
    summary.exported_declarations[state(row.exported)]++;
    summary.exported_defaults[state(row.exported_default)]++;
    summary.declaration_coverage[row.declaration_coverage]++;
  }
  return summary;
};

/** Project authenticated retained facts without reopening the APK or engine. */
export const projectAndroidPackageView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof androidViewRequestSchema>
  >(admitted, "summary", "android");
  if (view === undefined)
    return invalidAnalysisView(
      "Android package Evidence supports summary, manifest, component and app-functions views.",
    );
  if (parent.operation !== "inspect_android_package")
    return err(
      analysisViewInputError([
        {
          path: ["source", "operation"],
          reason: "invalid_value",
          message:
            "Android package views require inspect_android_package Evidence.",
        },
      ]),
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  // The engine digest identifies the JAR, never the authenticated APK subject.
  const subject = evidenceSubjectTarget(parent.subject);
  if (subject === undefined)
    return invalidAnalysisViewSubject(
      "Android package views require the recorded APK subject identity.",
    );
  const report = parsed.value;
  const shared = {
    ...viewParentIdentity(parent, "inspect_android_package"),
    artifact: { path: subject.path, sha256: subject.sha256 },
    limitations: [...parent.limitations],
    unknowns: [
      "APK signatures were not verified; package declarations do not establish authenticity or runtime behavior.",
      ...(report.manifest.status === "partial"
        ? [
            "The decoded manifest is partial; exhausting retained text does not establish complete manifest coverage.",
          ]
        : []),
    ],
  };
  if (view.kind === "summary") {
    const {
      manifest: rawManifest,
      components: rawComponents,
      app_functions: rawAppFunctions,
      ...packageDeclarations
    } = report;
    const { text, ...manifest } = rawManifest;
    const { items, ...components } = rawComponents;
    const {
      services: _services,
      schemas: _schemas,
      ...appFunctionsMeta
    } = rawAppFunctions;
    return ok({
      kind: "summary" as const,
      view,
      ...shared,
      summary: {
        ...packageDeclarations,
        manifest: {
          ...manifest,
          text_code_units: text.length,
          text_included: false as const,
        },
        components: {
          ...components,
          ...countComponents(items, () => true),
        },
        app_functions_summary: {
          ...appFunctionsMeta,
          ...summarizeAndroidAppFunctions(rawAppFunctions),
        },
      },
      coverage: completeWithinViewCoverage(1),
    });
  }
  if (view.facet === "manifest") {
    const page = analysisTextPage(
      report.manifest.text,
      view.offset,
      view.limit,
      "Manifest",
    );
    if (!page.ok) return page;
    return ok({
      kind: "android" as const,
      facet: "manifest" as const,
      view,
      ...shared,
      item: {
        ...page.value.item,
        source_status: report.manifest.status,
        reported_total_bytes: report.manifest.reported_total_bytes,
      },
      coverage: page.value.coverage,
    });
  }
  const tooLarge = (subject: string): Result<never, AnalysisError> =>
    analysisViewPageTooLarge(
      parent.evidenceId,
      `The Android ${subject} view exceeds the analysis-view byte budget; select fewer fields or a smaller page. Complete parent Evidence remains retained.`,
      { facet: view.facet },
    );
  if (view.facet === "app-functions") {
    const appFunctions = report.app_functions;
    const summary = summarizeAndroidAppFunctions(appFunctions);
    const result = {
      ...shared,
      kind: "android" as const,
      facet: "app-functions" as const,
      view,
      source_status: appFunctions.status,
      summary,
      app_functions: appFunctions,
      limitations: boundedViewLimitations(parent, appFunctions.limitations),
      unknowns: boundedViewMessages(
        [
          ...shared.unknowns,
          "AppFunction declarations and XML schema assets are static observations and do not establish runtime registration, caller authorization, or execution.",
          ...(appFunctions.status === "complete"
            ? []
            : [
                `AppFunctions source coverage is ${appFunctions.status}; empty or partial results do not establish absence from the APK.`,
              ]),
        ],
        parent.evidenceId,
        "unknowns",
      ),
      coverage: completeWithinViewCoverage(
        summary.service_count + summary.schema_count,
      ),
    };
    return viewPageBytesWithDigest(result as unknown as JsonValue) > PAGE_BYTES
      ? tooLarge("app-functions")
      : ok(result);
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
  // Admit caller selections and provenance before building filter indexes or output rows.
  if (
    viewPageBytesWithDigest({ ...context, view } as unknown as JsonValue) >
    PAGE_BYTES
  )
    return tooLarge("component");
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
    const summary = countComponents(rows, matches);
    const result = {
      ...context,
      kind: "android" as const,
      facet: "component-summary" as const,
      view,
      summary,
      coverage: completeWithinViewCoverage(rows.length),
    };
    return viewPageBytesWithDigest(result as unknown as JsonValue) > PAGE_BYTES
      ? tooLarge("component")
      : ok(result);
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
  if (!selectedRows.ok) return tooLarge("component");

  const { rows: items, total, byte_limited } = selectedRows.value;
  const result = {
    ...envelope,
    items,
    byte_limited,
    coverage: pageViewCoverage(view.offset, items.length, total),
  };
  return viewPageBytesWithDigest(result as unknown as JsonValue) > PAGE_BYTES
    ? tooLarge("component")
    : ok(result);
};
