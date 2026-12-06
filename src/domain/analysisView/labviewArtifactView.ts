import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import {
  labviewArtifactSchema,
  labviewSectionSchema,
} from "../labview/labviewArtifact.js";
import { ok } from "../result.js";
import type { JsonValue } from "../jsonValue.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
  selectedViewPage,
} from "./analysisViewCoverage.js";
import { selectViewRows } from "./selectViewRows.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";

export const labviewArtifactViewRequestSchema = z.strictObject({
  kind: z.literal("labview-artifact"),
  collection: z.enum(["blocks", "sections"]),
  block: z
    .string()
    .length(4)
    .optional()
    .describe(
      "Exact four-character block identifier filter; supported only for the sections collection",
    ),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(1024).default(64),
});

const sourceIndex = { source_index: z.int().nonnegative() };
const count = z.int().nonnegative();

export const labviewArtifactViewItemsSchema = z.union([
  z.array(
    z.strictObject({
      identifier: z.string().length(4),
      section_count: count,
      ...sourceIndex,
    }),
  ),
  z.array(
    labviewSectionSchema.extend({
      block: z.string().length(4),
      block_index: count,
      ...sourceIndex,
    }),
  ),
]);

const context = {
  ...labviewArtifactSchema.pick({
    artifact: true,
    container: true,
    labview_version: true,
    version_coverage: true,
    block_diagram: true,
    front_panel: true,
  }).shape,
  block_count: count,
  section_count: count,
};

export const labviewArtifactSummarySchema = z.strictObject(context);
export const labviewArtifactPageContextSchema = z.strictObject(context);

const readReport = createAnalysisViewResultReader(labviewArtifactSchema);

type LabviewReport = z.output<typeof labviewArtifactSchema>;

/**
 * Where each section sits, built once per immutable report: section `i`
 * (in block order) is `blocks[blockOf[i]].sections[sectionOf[i]]`, and
 * `byBlock` lists the section positions each block identifier owns.
 */
interface SectionIndex {
  readonly blockOf: Uint32Array;
  readonly sectionOf: Uint32Array;
  readonly byBlock: ReadonlyMap<string, readonly number[]>;
}

const sectionIndexes = new WeakMap<LabviewReport, SectionIndex>();

const sectionIndex = (report: LabviewReport): SectionIndex => {
  const known = sectionIndexes.get(report);
  if (known !== undefined) return known;
  let total = 0;
  for (const block of report.blocks) total += block.sections.length;
  const blockOf = new Uint32Array(total);
  const sectionOf = new Uint32Array(total);
  const byBlock = new Map<string, number[]>();
  let at = 0;
  report.blocks.forEach((block, blockIndex) => {
    let positions = byBlock.get(block.identifier);
    if (positions === undefined) {
      positions = [];
      byBlock.set(block.identifier, positions);
    }
    for (let index = 0; index < block.sections.length; index += 1) {
      blockOf[at] = blockIndex;
      sectionOf[at] = index;
      positions.push(at);
      at += 1;
    }
  });
  const built = { blockOf, sectionOf, byBlock };
  // The reader returns one frozen report per sealed parent, so the index is
  // reused across pages of the same Evidence.
  if (Object.isFrozen(report)) sectionIndexes.set(report, built);
  return built;
};

/**
 * Bounded projections of one retained LabVIEW inspection: a summary of the
 * container and heap facts, and paged block and section inventories. The
 * complete block inventory stays in the parent Evidence.
 */
export const projectLabviewArtifactView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof labviewArtifactViewRequestSchema>
  >(admitted, "summary", "labview-artifact");
  if (view === undefined)
    return invalidAnalysisView(
      "LabVIEW artifact Evidence supports summary and labview-artifact views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  const index = sectionIndex(r);
  const facts = {
    artifact: r.artifact,
    container: r.container,
    labview_version: r.labview_version,
    version_coverage: r.version_coverage,
    block_diagram: r.block_diagram,
    front_panel: r.front_panel,
    block_count: r.blocks.length,
    section_count: index.blockOf.length,
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_labview_artifact"),
    artifact: { path: r.artifact.path, sha256: r.artifact.sha256 },
    limitations: boundedViewLimitations(parent, r.limitations),
    unknowns: [],
  };
  if (view.kind === "summary")
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      summary: facts,
      coverage: completeWithinViewCoverage(r.blocks.length),
    });

  if (view.block !== undefined && view.collection !== "sections")
    return invalidAnalysisView("block filters only the sections collection.");

  const page = {
    ...shared,
    kind: "labview-artifact" as const,
    view,
    labview: facts,
  };
  if (view.collection === "blocks")
    return ok({
      ...page,
      ...selectedViewPage(
        view.offset,
        selectViewRows(
          r.blocks,
          view,
          undefined,
          ({ identifier, sections }, source_index) => ({
            identifier,
            section_count: sections.length,
            source_index,
          }),
        ),
      ),
    });

  const positions =
    view.block === undefined
      ? undefined
      : (index.byBlock.get(view.block) ?? []);
  const selected = selectByteBoundedViewRows(
    positions ?? index.blockOf,
    view,
    {
      matches: undefined,
      project: (value, position) => {
        const source_index = positions === undefined ? position : value;
        const block_index = index.blockOf[source_index]!;
        const block = r.blocks[block_index]!;
        return {
          ...block.sections[index.sectionOf[source_index]!]!,
          block: block.identifier,
          block_index,
          source_index,
        };
      },
    },
    {
      parentEvidenceId: page.parent_evidence_id,
      envelope: {
        ...page,
        items: [],
        coverage: PLACEHOLDER_COVERAGE,
      } as JsonValue,
      facet: "LabVIEW section",
    },
  );
  if (!selected.ok) return selected;
  return ok({ ...page, ...selectedViewPage(view.offset, selected.value) });
};
