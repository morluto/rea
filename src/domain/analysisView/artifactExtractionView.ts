import { completeSummaryView, subjectContext } from "./analysisViewBase.js";
import { z } from "zod";

import {
  artifactExtractionResultSchema,
  integrityContradictionSchema,
  type ArtifactExtractionResult,
} from "../artifactGraph.js";
import { boundedList, byteBoundedList } from "../boundedList.js";
import { prefixedDigestSchema } from "../digests.js";
import { ok } from "../result.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
  selectByteBoundedViewRowsSteps,
  type ByteBoundedPageOwner,
} from "./byteBoundedViewRows.js";
import {
  createReportArrayReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { byteBoundedItemsPage } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  compileInventoryPathGlob,
  inventoryPathGlobSchema,
} from "./inventoryPathGlob.js";
import { analysisViewPageFields } from "./analysisViewPageFields.js";
import { filterSet, pickFields } from "./selectViewRows.js";

export const EXTRACT_ARTIFACT_OPERATION = "extract_artifact" as const;

type Extracted = ArtifactExtractionResult["artifacts"][number];

const SUMMARY_SAMPLE = 16;
const SUMMARY_SAMPLE_BYTES = 4096;
const EXTRACTION_ROWS_PER_CHECKPOINT = 512;

const count = z.int().nonnegative();

const page = analysisViewPageFields("artifact-extraction");

export const extractedArtifactFieldSchema =
  artifactExtractionResultSchema.shape.artifacts.element.keyof();

export const artifactExtractionViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    z.strictObject({
      ...page,
      collection: z.literal("artifacts"),
      relative_paths: z
        .array(z.string())
        .optional()
        .describe("Exact written paths relative to output_root"),
      path_globs: z
        .array(inventoryPathGlobSchema)
        .optional()
        .describe(
          'Whole-path globs over written relative paths, any of which may match: * and ? stay within one segment and a ** segment spans segments, e.g. ["lib/*/*.so"] or ["assets/**"]; [] matches none.',
        ),
      artifact_ids: z.array(prefixedDigestSchema("art")).optional(),
      occurrence_ids: z
        .array(prefixedDigestSchema("occ"))
        .optional()
        .describe(
          "Source inventory occurrence IDs; rows from Evidence without occurrence_id never match",
        ),
      fields: z
        .array(extractedArtifactFieldSchema)
        .min(1)
        .optional()
        .describe("Row fields to return beside index; omit for every field"),
    }),
    z.strictObject({
      ...page,
      collection: z.enum(["integrity_contradictions", "residual_paths"]),
    }),
  ],
);
type ExtractionView = z.output<typeof artifactExtractionViewRequestSchema>;

const sampled = <Item extends z.ZodType>(item: Item, description: string) =>
  z
    .strictObject({ items: z.array(item), omitted: count })
    .describe(
      `${description} in order, at most ${String(SUMMARY_SAMPLE)} within ${String(SUMMARY_SAMPLE_BYTES)} serialized bytes; omitted counts the rest, which the collection pages`,
    );

const resultShape = artifactExtractionResultSchema.shape;

export const artifactExtractionSummarySchema = z.strictObject({
  effective_limits: resultShape.effective_limits,
  manifest: resultShape.manifest,
  extraction_manifest: resultShape.extraction_manifest
    .omit({ selected_occurrence_ids: true })
    .extend({ selected_occurrences: count }),
  output_root: resultShape.output_root,
  containment_verified: resultShape.containment_verified,
  cleanup: resultShape.cleanup.omit({ residual_paths: true }).extend({
    residual_paths: sampled(
      resultShape.cleanup.shape.residual_paths.element,
      "Paths cleanup could not remove",
    ),
  }),
  coverage: resultShape.coverage,
  counts: z.strictObject({
    artifacts: count,
    created: count,
    bytes_written: count,
    integrity_contradictions: count,
  }),
  provenance: sampled(
    resultShape.provenance.element,
    "Commands that produced the extraction",
  ),
  integrity_contradictions: sampled(
    integrityContradictionSchema,
    "Retained integrity contradictions",
  ),
});

export const extractedArtifactRowSchema = resultShape.artifacts.element
  .partial()
  .extend({ index: count });

const sample = <Item>(items: readonly Item[]) => {
  const listed = boundedList(items, SUMMARY_SAMPLE);
  const kept = byteBoundedList(listed.items, SUMMARY_SAMPLE_BYTES).items;
  return { items: kept, omitted: items.length - kept.length };
};

function* summarizeExtractionSteps(
  extraction: ArtifactExtractionResult,
): Generator<void, z.output<typeof artifactExtractionSummarySchema>> {
  let created = 0;
  let bytesWritten = 0;
  for (const [index, artifact] of extraction.artifacts.entries()) {
    if (index > 0 && index % EXTRACTION_ROWS_PER_CHECKPOINT === 0) yield;
    if (artifact.created) created += 1;
    bytesWritten += artifact.bytes_written;
  }
  yield;
  const { selected_occurrence_ids, ...manifest } =
    extraction.extraction_manifest;
  const { residual_paths, ...cleanup } = extraction.cleanup;
  return {
    ...(extraction.effective_limits === undefined
      ? {}
      : { effective_limits: extraction.effective_limits }),
    manifest: extraction.manifest,
    extraction_manifest: {
      ...manifest,
      selected_occurrences: selected_occurrence_ids.length,
    },
    output_root: extraction.output_root,
    containment_verified: extraction.containment_verified,
    cleanup: { ...cleanup, residual_paths: sample(residual_paths) },
    coverage: extraction.coverage,
    counts: {
      artifacts: extraction.artifacts.length,
      created,
      bytes_written: bytesWritten,
      integrity_contradictions: extraction.integrity_contradictions.length,
    },
    provenance: sample(extraction.provenance),
    integrity_contradictions: sample(extraction.integrity_contradictions),
  };
}

const artifactMatcher = (
  view: Extract<ExtractionView, { collection: "artifacts" }>,
) => {
  const selectors = [
    view.relative_paths,
    view.path_globs,
    view.artifact_ids,
    view.occurrence_ids,
  ];
  if (selectors.every((selector) => selector === undefined)) return undefined;
  const paths = filterSet(view.relative_paths);
  const ids = filterSet(view.artifact_ids);
  const occurrences = filterSet(view.occurrence_ids);
  const globs = view.path_globs?.map(compileInventoryPathGlob);
  return (row: Extracted) =>
    (paths === undefined || paths.has(row.relative_path)) &&
    (ids === undefined || ids.has(row.artifact_id)) &&
    (occurrences === undefined ||
      (row.occurrence_id !== undefined &&
        occurrences.has(row.occurrence_id))) &&
    (globs === undefined || globs.some((glob) => glob(row.relative_path)));
};

function* collectionPage(
  extraction: ArtifactExtractionResult,
  view: ExtractionView,
  owner: ByteBoundedPageOwner,
) {
  if (view.collection === "artifacts") {
    const fields = filterSet(view.fields);
    const matches = artifactMatcher(view);
    const page = yield* selectByteBoundedViewRowsSteps(
      extraction.artifacts,
      view,
      {
        matches,
        project: (row, index): z.output<typeof extractedArtifactRowSchema> => ({
          index,
          ...(fields === undefined ? row : pickFields(row, fields)),
        }),
      },
      owner,
      EXTRACTION_ROWS_PER_CHECKPOINT,
    );
    if (matches !== undefined) yield;
    return page;
  }
  const rows =
    view.collection === "residual_paths"
      ? extraction.cleanup.residual_paths
      : extraction.integrity_contradictions;
  return selectByteBoundedViewRows(
    rows,
    view,
    { matches: undefined, project: (row: (typeof rows)[number]) => row },
    owner,
  );
}

const readExtraction = createReportArrayReader<
  "artifacts",
  ArtifactExtractionResult
>({
  schema: artifactExtractionResultSchema,
  header: artifactExtractionResultSchema.extend({ artifacts: z.unknown() }),
  field: "artifacts",
  row: resultShape.artifacts.element,
});

export function* projectArtifactExtractionViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView | ExtractionView>(
    admitted,
    "summary",
    "artifact-extraction",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "Select an artifact-extraction or summary view.",
      "kind",
    );
  const parsed = yield* readExtraction(parent);
  if (!parsed.ok) return parsed;
  const extraction = parsed.value;
  const artifactContext = subjectContext(
    parent,
    EXTRACT_ARTIFACT_OPERATION,
    "Artifact extraction views require the recorded artifact subject identity.",
  );
  if (!artifactContext.ok) return artifactContext;
  const shared = {
    ...artifactContext.value,
    unknowns: [
      "Written files reflect the extraction when it ran; later changes under output_root are not observed.",
    ],
  };
  if (view.kind === "summary")
    return completeSummaryView(
      shared,
      view,
      yield* summarizeExtractionSteps(extraction),
    );
  const context = {
    ...shared,
    kind: "artifact-extraction" as const,
    view,
    output_root: extraction.output_root,
  };
  const owner = byteBoundedItemsPageOwner(
    parent.evidenceId,
    view.collection,
    context,
  );
  const page = yield* collectionPage(extraction, view, owner);
  if (!page.ok) return page;
  return ok(byteBoundedItemsPage(context, page.value));
}

export const projectArtifactExtractionView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectArtifactExtractionViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
