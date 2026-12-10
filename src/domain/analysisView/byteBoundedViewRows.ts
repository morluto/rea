import type { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import type { JsonValue } from "../jsonValue.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import { ok, type Result } from "../result.js";
import {
  ANALYSIS_VIEW_PAGE_BYTES as PAGE_BYTES,
  analysisViewPageTooLarge,
} from "./analysisViewErrors.js";
import {
  viewPageBytesWithDigest,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";
import { pageViewCoverage, selectedViewPage } from "./analysisViewCoverage.js";
import { orderedViewRowIndices, selectViewRows } from "./selectViewRows.js";

/** These row pages reserve only the page status and full-width counters. */
export const PLACEHOLDER_COVERAGE = {
  ...WIDEST_VIEW_PAGE_COVERAGE,
  status: "page",
} as const;

/** A page of rows, the match count, and whether bytes affected delivery. */
export interface ByteBoundedRows<Row> {
  readonly rows: Row[];
  readonly total: number;
  /** Bytes ended this page early or required an oversized singleton. */
  readonly byte_limited: boolean;
}

/** How a byte-bounded page names itself when one row cannot fit. */
export interface ByteBoundedPageOwner {
  readonly parentEvidenceId: string;
  /** The page result without its rows, measured once as the page's fixed cost. */
  readonly envelope: JsonValue;
  readonly facet: string;
}

export const itemsPageOwner = (
  parentEvidenceId: string,
  facet: string,
  context: object,
): ByteBoundedPageOwner => ({
  parentEvidenceId,
  envelope: {
    ...context,
    items: [],
    coverage: PLACEHOLDER_COVERAGE,
  } as JsonValue,
  facet,
});

export const byteBoundedItemsPageOwner = (
  parentEvidenceId: string,
  facet: string,
  context: object,
): ByteBoundedPageOwner =>
  itemsPageOwner(parentEvidenceId, facet, { ...context, byte_limited: false });

type ByteBoundedRowSelection<Source, Row> = {
  readonly matches: ((row: Source, index: number) => boolean) | undefined;
  readonly project: (row: Source, index: number) => Row;
  readonly candidateIndices?:
    | ReadonlySet<number>
    | readonly number[]
    | undefined;
};

/**
 * Select rows from `offset` up to `limit` that fit the analysis-view page
 * bytes beside `owner.envelope`. A row that does not fit ends the page with
 * byte_limited, so the next offset continues after the last returned row; a
 * first row that cannot fit alone is refused, naming the parent. An array of
 * candidate indices must contain valid, unique indices in source order. Without
 * `matches`, only the page's rows are visited, and `project` runs only on
 * rows the page returns.
 */
export const selectByteBoundedViewRows = <Source, Row>(
  rows: readonly Source[],
  view: { readonly offset: number; readonly limit: number },
  { matches, project, candidateIndices }: ByteBoundedRowSelection<Source, Row>,
  owner: ByteBoundedPageOwner,
): Result<ByteBoundedRows<Row>, AnalysisResourceConstraintError> => {
  const tooLarge = () =>
    analysisViewPageTooLarge(
      owner.parentEvidenceId,
      `One ${owner.facet} row exceeds the analysis-view page bytes on its own. Complete parent Evidence remains retained; select complete detail or export the Evidence bundle to read it.`,
      { facet: owner.facet },
    );
  let bytes = viewPageBytesWithDigest(owner.envelope);
  if (bytes > PAGE_BYTES) return tooLarge();
  const selected: Row[] = [];
  let byteLimited = false;
  /** Admit one projected row, or end the page; false refuses the page. */
  const admit = (row: Row): boolean => {
    const size =
      jsonValueByteLength(row as unknown as JsonValue, PAGE_BYTES - bytes) +
      Number(selected.length > 0);
    if (bytes + size > PAGE_BYTES) {
      if (selected.length === 0) return false;
      byteLimited = true;
      return true;
    }
    bytes += size;
    selected.push(row);
    return true;
  };
  const candidates =
    candidateIndices !== undefined && "has" in candidateIndices
      ? orderedViewRowIndices(rows.length, candidateIndices)
      : candidateIndices;
  const count = candidates?.length ?? rows.length;
  let total = count;
  if (matches === undefined) {
    const start = Math.min(view.offset, count);
    const end = Math.min(count, start + view.limit);
    for (let position = start; position < end && !byteLimited; position += 1) {
      const index = candidates?.[position] ?? position;
      if (!admit(project(rows[index]!, index))) return tooLarge();
    }
  } else {
    total = 0;
    for (let position = 0; position < count; position += 1) {
      const index = candidates?.[position] ?? position;
      const row = rows[index]!;
      if (!matches(row, index)) continue;
      if (total >= view.offset && selected.length < view.limit && !byteLimited)
        if (!admit(project(row, index))) return tooLarge();
      total++;
    }
  }
  return ok({ rows: selected, total, byte_limited: byteLimited });
};

/**
 * Keep an oversized retained row deliverable without losing the byte-limit
 * fact used by page contracts that expose it.
 */
export const selectByteBoundedViewRowsWithSingleRowFallback = <Source, Row>(
  rows: readonly Source[],
  view: { readonly offset: number; readonly limit: number },
  selection: ByteBoundedRowSelection<Source, Row>,
  owner: ByteBoundedPageOwner,
): ByteBoundedRows<Row> => {
  const page = selectByteBoundedViewRows(rows, view, selection, owner);
  if (page.ok) return page.value;
  return {
    ...selectViewRows(
      rows,
      { ...view, limit: 1 },
      selection.matches,
      selection.project,
      selection.candidateIndices,
    ),
    byte_limited: true,
  };
};

/**
 * When the first row exceeds the view allowance, leave its delivery to the
 * transport. Preserve the original match total and source indices. Nested
 * pages can supply their exact empty envelope without a top-level items field.
 */
export const selectViewPageWithSingleRowFallback = <Source, Row>(
  rows: readonly Source[],
  view: { readonly offset: number; readonly limit: number },
  selection: ByteBoundedRowSelection<Source, Row>,
  context: { readonly parent_evidence_id: string },
  facet: string,
  options?: Pick<ByteBoundedPageOwner, "envelope">,
) => {
  const selected = selectByteBoundedViewRowsWithSingleRowFallback(
    rows,
    view,
    selection,
    options === undefined
      ? itemsPageOwner(context.parent_evidence_id, facet, context)
      : {
          parentEvidenceId: context.parent_evidence_id,
          facet,
          envelope: options.envelope,
        },
  );
  return selectedViewPage(view.offset, selected);
};

/** Page one named facet with the enclosing result included in its byte budget. */
export const createByteBoundedFacetSelector =
  <Envelope extends { readonly parent_evidence_id: string }>(
    view: { readonly offset: number; readonly limit: number },
    envelope: Envelope,
    label: string,
  ) =>
  <Facet extends string, Source, Row>(
    facet: Facet,
    rows: readonly Source[],
    project: (row: Source) => Row,
  ) => {
    const selected = selectByteBoundedViewRows(
      rows,
      view,
      { matches: undefined, project },
      {
        parentEvidenceId: envelope.parent_evidence_id,
        envelope: {
          ...envelope,
          page: { facet, items: [] },
          coverage: PLACEHOLDER_COVERAGE,
        } as unknown as JsonValue,
        facet: `${label} ${facet}`,
      },
    );
    if (!selected.ok) return selected;
    const { rows: items, total } = selected.value;
    return ok({
      ...envelope,
      page: { facet, items },
      coverage: pageViewCoverage(view.offset, items.length, total),
    });
  };
