import type { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import type { JsonValue } from "../jsonValue.js";
import { ok, type Result } from "../result.js";
import { analysisViewPageTooLarge } from "./analysisViewErrors.js";
import {
  createRowByteBudget,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";
import { selectedViewPage } from "./analysisViewCoverage.js";
import { orderedViewRowIndices, selectViewRows } from "./selectViewRows.js";

export const PLACEHOLDER_COVERAGE = {
  ...WIDEST_VIEW_PAGE_COVERAGE,
  status: "page",
} as const;

export interface ByteBoundedRows<Row> {
  readonly rows: Row[];
  readonly total: number;
  readonly byte_limited: boolean;
}

export interface ByteBoundedPageOwner {
  readonly parentEvidenceId: string;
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

export const selectByteBoundedViewRows = <Source, Row>(
  rows: ArrayLike<Source>,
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
  const budget = createRowByteBudget(owner.envelope, "reject");
  if (!budget.envelopeFits) return tooLarge();
  const selected: Row[] = [];
  let byteLimited = false;
  const admit = (row: Row): boolean => {
    if (!budget.admit(row as unknown as JsonValue)) {
      if (selected.length === 0) return false;
      byteLimited = true;
      return true;
    }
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
    const selected = selectByteBoundedViewRowsWithSingleRowFallback(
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
    const { items, coverage } = selectedViewPage(view.offset, selected);
    return ok({ ...envelope, page: { facet, items }, coverage });
  };
