import { z } from "zod";
import { appleLocalizationResultSchema } from "../apple/appleLocalization.js";
import { ok } from "../result.js";
import {
  summaryViewResultBase,
  viewResultBaseFields,
} from "./analysisViewBase.js";
import {
  completeWithinViewCoverage,
  selectedViewPage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { analysisViewPageFields } from "./analysisViewPageFields.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";

const report = appleLocalizationResultSchema.shape;
const bundle = report.bundles.element;
const count = z.int().nonnegative();

export const appleLocalizationViewRequestSchema = z.strictObject({
  ...analysisViewPageFields("apple-localizations"),
  collection: z.enum([
    "files",
    "bundles",
    "localizations",
    "entries",
    "limitations",
  ]),
});

const bundleRow = bundle.omit({ localizations: true }).extend({
  localization_count: count,
});
const localizationRow = bundle.shape.localizations.element
  .omit({ files: true })
  .extend({
    bundle_path: bundle.shape.path,
    file_count: count,
  });
type InventoryRow =
  | z.output<typeof bundleRow>
  | z.output<typeof localizationRow>
  | z.output<typeof report.files.element>
  | z.output<typeof report.entries.element>
  | string;

const parentOperation = z.literal("inspect_apple_localizations");
const summary = z.strictObject({
  target_kind: report.target_kind,
  coverage: report.coverage,
  bundle_count: count,
  localization_count: count,
  limitation_count: count,
});

export const appleLocalizationSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: parentOperation,
  summary,
});

export const appleLocalizationPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("apple-localizations"),
  parent_operation: parentOperation,
  view: appleLocalizationViewRequestSchema,
  items: z.array(
    z.union([
      report.files.element,
      bundleRow,
      localizationRow,
      report.entries.element,
      z.string(),
    ]),
  ),
  source_coverage: report.coverage,
});

const readReport = createAnalysisViewResultReader(
  appleLocalizationResultSchema,
);

/** Page the source inventory and the producer's selected entry rows without another scan. */
export const projectAppleLocalizationView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof appleLocalizationViewRequestSchema>
  >(admitted, "summary", "apple-localizations");
  if (view === undefined)
    return invalidAnalysisView(
      "Apple localization Evidence supports summary and apple-localizations views.",
    );
  const read = readReport(parent);
  if (!read.ok) return read;
  const result = read.value;
  const shared = {
    parent_evidence_id: parent.evidenceId,
    parent_operation: "inspect_apple_localizations" as const,
    parent_digest: parent.evidenceId.slice(3),
    artifact: {
      path: result.target_path,
      sha256: parent.artifact?.sha256 ?? null,
    },
    limitations:
      result.limitations.length === 0
        ? []
        : [
            "Use the apple-localizations limitations page for source and decoding limitations.",
          ],
    unknowns: [],
  };
  if (view.kind === "summary")
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      summary: {
        target_kind: result.target_kind,
        coverage: result.coverage,
        bundle_count: result.bundles.length,
        localization_count: result.bundles.reduce(
          (total, row) => total + row.localizations.length,
          0,
        ),
        limitation_count: result.limitations.length,
      },
      coverage: completeWithinViewCoverage(1),
    });

  const context = {
    ...shared,
    kind: view.kind,
    view,
    source_coverage: result.coverage,
  };
  const owner = {
    parentEvidenceId: parent.evidenceId,
    envelope: { ...context, coverage: PLACEHOLDER_COVERAGE, items: [] },
    facet: view.collection,
  };
  const select = <Source>(
    rows: readonly Source[],
    project: (row: Source) => InventoryRow,
  ) =>
    selectByteBoundedViewRows(
      rows,
      view,
      { matches: undefined, project },
      owner,
    );
  const collection = view.collection;
  const selected =
    collection === "bundles"
      ? select(result.bundles, ({ localizations, ...row }) => ({
          ...row,
          localization_count: localizations.length,
        }))
      : collection === "localizations"
        ? select(
            result.bundles.flatMap(({ path, localizations }) =>
              localizations.map(({ files, ...row }) => ({
                ...row,
                bundle_path: path,
                file_count: files.length,
              })),
            ),
            (row) => row,
          )
        : select<InventoryRow>(result[collection], (row) => row);
  if (!selected.ok) return selected;
  return ok({ ...context, ...selectedViewPage(view.offset, selected.value) });
};
