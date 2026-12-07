import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
  type ByteBoundedPageOwner,
} from "./byteBoundedViewRows.js";
import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { exactNames, matchesName, pageLimit } from "./uefiViewSelection.js";
import { namedCounts } from "./analysisViewCounts.js";
import { z } from "zod";
import { boundedList } from "../boundedList.js";
import { evidenceSubjectTarget } from "../evidence.js";
import {
  ffsTypeNameSchema,
  guidSchema,
  uefiResultSchemas,
  type UefiExtractResult,
} from "../uefi/uefiFirmwareAnalysis.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import {
  createAnalysisViewResultReader,
  parentArtifactPath,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { indexedRow } from "./selectViewRows.js";

const extraction = uefiResultSchemas.extract_uefi_firmware;
const fileRecord = extraction.shape.files.element;
const gapRecord = extraction.shape.extraction_gaps.element;
const count = z.int().nonnegative();
const sourceIndex = {
  source_index: count.describe(
    "Index in the parent's files, derivations or gaps",
  ),
};
const offset = z.int().nonnegative().default(0);

/** Published files shown inline with a summary before paging is needed. */
export const UEFI_EXTRACTION_PREVIEW_FILES = 8;

/** Retained extraction facts selected by collection, exact filters and stable pages. */
export const uefiExtractionViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    z.strictObject({
      kind: z.literal("uefi-extraction"),
      collection: z.literal("files"),
      media_types: exactNames(
        z.string().min(1),
        "media types, for example application/vnd.microsoft.portable-executable",
      ),
      sources: exactNames(fileRecord.shape.source, "payload sources"),
      ffs_guids: exactNames(guidSchema, "lowercase owning FFS file GUIDs"),
      ffs_ui_names: exactNames(
        z.string().min(1),
        "owning FFS user-interface names",
      ),
      ffs_type_names: exactNames(ffsTypeNameSchema, "owning FFS file types"),
      order: z
        .enum(["source", "size-desc"])
        .default("source")
        .describe(
          "source keeps publication order; size-desc lists the largest files first, ties in publication order",
        ),
      offset,
      limit: pageLimit(16),
    }),
    z.strictObject({
      kind: z.literal("uefi-extraction"),
      collection: z.literal("derivations"),
      offset,
      limit: pageLimit(32),
    }),
    z.strictObject({
      kind: z.literal("uefi-extraction"),
      collection: z.literal("gaps"),
      gap_kinds: exactNames(gapRecord.shape.kind, "gap kinds"),
      offset,
      limit: pageLimit(32),
    }),
  ],
);
type UefiExtractionView = z.output<typeof uefiExtractionViewRequestSchema>;
type FilesView = Extract<UefiExtractionView, { collection: "files" }>;
type GapsView = Extract<UefiExtractionView, { collection: "gaps" }>;

const fileRow = fileRecord.extend(sourceIndex);
export const uefiExtractionViewItemsSchema = z.union([
  z.array(fileRow),
  z.array(extraction.shape.derivations.element.extend(sourceIndex)),
  z.array(gapRecord.extend(sourceIndex)),
]);

const tally = <Name extends z.ZodType>(name: Name) =>
  z.array(z.strictObject({ name, count }));
/** Fixed-size extraction facts shared by summaries and pages. */
export const uefiExtractionPageContextSchema = extraction
  .pick({
    parser: true,
    selection: true,
    output_directory: true,
    coverage: true,
    published_bytes: true,
    diagnostics: true,
  })
  .extend({
    file_count: count,
    derivation_count: count,
    gap_count: count,
  });
export const uefiExtractionSummarySchema =
  uefiExtractionPageContextSchema.extend({
    sources: tally(fileRecord.shape.source),
    media_types: tally(z.string().nullable()),
    gap_kinds: tally(gapRecord.shape.kind),
    files_preview: z
      .strictObject({
        items: z.array(fileRow).max(UEFI_EXTRACTION_PREVIEW_FILES),
        omitted: count,
      })
      .describe(
        `The first ${String(UEFI_EXTRACTION_PREVIEW_FILES)} published files in publication order; page the omitted files with collection files`,
      ),
  });
type PageContext = z.output<typeof uefiExtractionPageContextSchema>;
type Summary = z.output<typeof uefiExtractionSummarySchema>;
type ExtractedFile = UefiExtractResult["files"][number];

const readReport = createAnalysisViewResultReader(extraction);

/** Counts and the size order derived once per retained report. */
interface ExtractionIndex {
  readonly context: PageContext;
  bySize?: readonly number[];
  summary?: Summary;
}
// The reader returns one frozen snapshot per retained parent, so its identity keys reuse.
const indexes = new WeakMap<UefiExtractResult, ExtractionIndex>();
const extractionIndex = (r: UefiExtractResult): ExtractionIndex => {
  const known = indexes.get(r);
  if (known !== undefined) return known;
  const index: ExtractionIndex = {
    context: {
      parser: r.parser,
      selection: r.selection,
      output_directory: r.output_directory,
      coverage: r.coverage,
      published_bytes: r.published_bytes,
      diagnostics: r.diagnostics,
      file_count: r.files.length,
      derivation_count: r.derivations.length,
      gap_count: r.extraction_gaps.length,
    },
  };
  indexes.set(r, index);
  return index;
};

const extractionSummary = (
  r: UefiExtractResult,
  index: ExtractionIndex,
): Summary => {
  if (index.summary !== undefined) return index.summary;
  const preview = boundedList(r.files, UEFI_EXTRACTION_PREVIEW_FILES);
  index.summary = {
    ...index.context,
    sources: namedCounts(r.files.map((file) => file.source)),
    media_types: namedCounts(r.files.map((file) => file.media_type)),
    gap_kinds: namedCounts(r.extraction_gaps.map((gap) => gap.kind)),
    files_preview: {
      items: preview.items.map(indexedRow),
      omitted: preview.omitted,
    },
  };
  return index.summary;
};

/** Undefined when no filter is set, so unfiltered pages slice directly. */
const fileFilter = (view: FilesView) =>
  view.media_types === undefined &&
  view.sources === undefined &&
  view.ffs_guids === undefined &&
  view.ffs_ui_names === undefined &&
  view.ffs_type_names === undefined
    ? undefined
    : (file: ExtractedFile): boolean => {
        // Older Evidence omits the owner; an unrecorded owner matches no owner filter.
        const owner = file.ffs_file ?? null;
        return (
          matchesName(view.media_types, file.media_type) &&
          matchesName(view.sources, file.source) &&
          matchesName(view.ffs_guids, owner?.guid) &&
          matchesName(view.ffs_ui_names, owner?.ui_string) &&
          matchesName(view.ffs_type_names, owner?.type_name)
        );
      };

const gapFilter = (view: GapsView) => {
  const kinds = view.gap_kinds;
  return kinds === undefined
    ? undefined
    : (gap: UefiExtractResult["extraction_gaps"][number]) =>
        kinds.includes(gap.kind);
};

const selectedRows = (
  view: UefiExtractionView,
  r: UefiExtractResult,
  index: ExtractionIndex,
  owner: ByteBoundedPageOwner,
) => {
  switch (view.collection) {
    case "files": {
      const matches = fileFilter(view);
      if (view.order !== "size-desc")
        return selectByteBoundedViewRows(
          r.files,
          view,
          { matches, project: indexedRow },
          owner,
        );
      // Equal sizes keep publication order; the page offset counts only matches.
      const order = (index.bySize ??= r.files
        .map((_, i) => i)
        .sort((a, b) => r.files[b]!.size - r.files[a]!.size || a - b));
      return selectByteBoundedViewRows(
        order,
        view,
        {
          matches:
            matches === undefined
              ? undefined
              : (sourceIndex) => matches(r.files[sourceIndex]!),
          project: (sourceIndex) =>
            indexedRow(r.files[sourceIndex]!, sourceIndex),
        },
        owner,
      );
    }
    case "derivations":
      return selectByteBoundedViewRows(
        r.derivations,
        view,
        { matches: undefined, project: indexedRow },
        owner,
      );
    case "gaps":
      return selectByteBoundedViewRows(
        r.extraction_gaps,
        view,
        { matches: gapFilter(view), project: indexedRow },
        owner,
      );
  }
};

/** Page a retained extraction manifest without repeating the extraction. */
export const projectUefiExtractionView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView | UefiExtractionView>(
    admitted,
    "summary",
    "uefi-extraction",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "UEFI extraction Evidence supports summary and uefi-extraction views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  const index = extractionIndex(r);
  const subject = evidenceSubjectTarget(parent.subject);
  const shared = {
    ...viewParentIdentity(parent, "extract_uefi_firmware"),
    artifact: {
      path: subject?.path ?? parentArtifactPath(parent),
      sha256: subject?.sha256 ?? null,
    },
    limitations: boundedViewLimitations(parent),
    unknowns: [
      "Page exhaustion covers published files and recorded gaps only; extraction gaps and parser limits name what was not published.",
    ],
  };
  if (view.kind === "summary")
    return completeSummaryView(
      shared,
      view,
      extractionSummary(r, index),
      r.files.length,
    );
  const details = { uefi_extraction: index.context };
  const selected = selectedRows(
    view,
    r,
    index,
    byteBoundedItemsPageOwner(
      parent.evidenceId,
      `UEFI extraction ${view.collection}`,
      {
        ...shared,
        kind: view.kind,
        view,
        ...details,
      },
    ),
  );
  return selected.ok
    ? selectedReportView(shared, view, details, selected.value)
    : selected;
};
