import { completeSummaryView } from "./analysisViewBase.js";
import { z } from "zod";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import {
  labviewArtifactSchema,
  labviewSectionSchema,
} from "../labview/labviewArtifact.js";
import { ok } from "../result.js";
import type { JsonValue } from "../jsonValue.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  artifactReportContext,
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

type LabviewReport = z.output<typeof labviewArtifactSchema>;
type LabviewPage = z.output<typeof labviewArtifactViewRequestSchema>;

const ROWS_PER_SECTION_INDEX_CHECKPOINT = 128;
const readLabviewArtifact = createAnalysisViewResultReader(
  labviewArtifactSchema,
);

interface SectionIndex {
  readonly blockOf: Uint32Array;
  readonly sectionOf: Uint32Array;
  readonly byBlock: ReadonlyMap<string, readonly number[]>;
}

const sectionIndexes = new WeakMap<LabviewReport, SectionIndex>();

function* countSections(report: LabviewReport): Generator<void, number> {
  let total = 0;
  for (const [index, block] of report.blocks.entries()) {
    total += block.sections.length;
    if ((index + 1) % ROWS_PER_SECTION_INDEX_CHECKPOINT === 0) yield;
  }
  return total;
}

function* buildSectionIndex(
  report: LabviewReport,
  total: number,
): Generator<void, SectionIndex> {
  const blockOf = new Uint32Array(total);
  const sectionOf = new Uint32Array(total);
  const byBlock = new Map<string, number[]>();
  let at = 0;
  let examined = 0;
  for (const [blockIndex, block] of report.blocks.entries()) {
    let positions = byBlock.get(block.identifier);
    if (positions === undefined) {
      positions = [];
      byBlock.set(block.identifier, positions);
    }
    if (++examined % ROWS_PER_SECTION_INDEX_CHECKPOINT === 0) yield;
    for (let index = 0; index < block.sections.length; index += 1) {
      blockOf[at] = blockIndex;
      sectionOf[at] = index;
      positions.push(at);
      at += 1;
      if (++examined % ROWS_PER_SECTION_INDEX_CHECKPOINT === 0) yield;
    }
  }
  yield;
  const built = { blockOf, sectionOf, byBlock };
  if (isImmutableJsonSnapshot(report)) sectionIndexes.set(report, built);
  return built;
}

function* projectLabviewArtifactViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<SummaryAnalysisView | LabviewPage>(
    admitted,
    "summary",
    "labview-artifact",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "LabVIEW artifact Evidence supports summary and labview-artifact views.",
    );
  const parsed = readLabviewArtifact(parent);
  if (!parsed.ok) return parsed;
  if (
    view.kind === "labview-artifact" &&
    view.block !== undefined &&
    view.collection !== "sections"
  )
    return invalidAnalysisView("block filters only the sections collection.");
  const r = parsed.value;
  const cached = sectionIndexes.get(r);
  const sectionCount = cached?.blockOf.length ?? (yield* countSections(r));
  const facts = {
    artifact: r.artifact,
    container: r.container,
    labview_version: r.labview_version,
    version_coverage: r.version_coverage,
    block_diagram: r.block_diagram,
    front_panel: r.front_panel,
    block_count: r.blocks.length,
    section_count: sectionCount,
  };
  const shared = {
    ...artifactReportContext(parent, "inspect_labview_artifact", r),
    unknowns: [],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, facts, r.blocks.length);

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

  const index = cached ?? (yield* buildSectionIndex(r, sectionCount));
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
}

export function* prepareLabviewSectionProjector(
  parent: AnalysisViewParent,
  view: LabviewPage,
) {
  if (
    parent.operation !== "inspect_labview_artifact" ||
    view.collection !== "sections"
  )
    return undefined;
  const result = yield* projectLabviewArtifactViewSteps(parent, view);
  return () => result;
}

export const projectLabviewArtifactView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectLabviewArtifactViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
