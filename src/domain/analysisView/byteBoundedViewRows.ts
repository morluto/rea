import type { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import type { JsonValue } from "../jsonValue.js";
import { ok, type Result } from "../result.js";
import { analysisViewPageTooLarge } from "./analysisViewErrors.js";
import {
  createRowByteBudget,
  type RowByteBudget,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";
import { selectedViewPage } from "./analysisViewCoverage.js";
import {
  orderedViewRowIndices,
  selectViewRowsSteps,
} from "./selectViewRows.js";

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

const completeRowSelection = <T>(steps: Generator<void, T>): T => {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const selectByteBoundedViewRows = <Source, Row>(
  rows: ArrayLike<Source>,
  view: { readonly offset: number; readonly limit: number },
  selection: ByteBoundedRowSelection<Source, Row>,
  owner: ByteBoundedPageOwner,
): Result<ByteBoundedRows<Row>, AnalysisResourceConstraintError> =>
  completeRowSelection(
    selectByteBoundedViewRowsSteps(rows, view, selection, owner),
  );

export function* selectByteBoundedViewRowsSteps<Source, Row>(
  rows: ArrayLike<Source>,
  view: { readonly offset: number; readonly limit: number },
  selection: ByteBoundedRowSelection<Source, Row>,
  owner: ByteBoundedPageOwner,
  rowsPerStep = Infinity,
): Generator<
  void,
  Result<ByteBoundedRows<Row>, AnalysisResourceConstraintError>
> {
  const page = yield* selectRowsWithinBudgetSteps(
    rows,
    view,
    selection,
    createRowByteBudget(owner.envelope, "reject"),
    rowsPerStep,
  );
  if (page !== undefined) return ok(page);
  return analysisViewPageTooLarge(
    owner.parentEvidenceId,
    `One ${owner.facet} row exceeds the analysis-view page bytes on its own. Complete parent Evidence remains retained; select complete detail or export the Evidence bundle to read it.`,
    { facet: owner.facet },
  );
}

function* selectRowsWithinBudgetSteps<Source, Row>(
  rows: ArrayLike<Source>,
  view: { readonly offset: number; readonly limit: number },
  { matches, project, candidateIndices }: ByteBoundedRowSelection<Source, Row>,
  budget: RowByteBudget,
  rowsPerStep = Infinity,
): Generator<void, ByteBoundedRows<Row> | undefined> {
  if (!budget.envelopeFits) return undefined;
  const selected: Row[] = [];
  const admit = (row: Row): boolean => {
    if (budget.admit(row as unknown as JsonValue)) selected.push(row);
    return selected.length > 0;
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
    for (
      let position = start;
      position < end && budget.canAdmitMore();
      position += 1
    ) {
      const index = candidates?.[position] ?? position;
      if (!admit(project(rows[index]!, index))) return undefined;
    }
  } else {
    total = 0;
    let nextCheckpoint = rowsPerStep;
    for (let position = 0; position < count; position += 1) {
      if (position === nextCheckpoint) {
        nextCheckpoint += rowsPerStep;
        yield;
      }
      const index = candidates?.[position] ?? position;
      const row = rows[index]!;
      if (!matches(row, index)) continue;
      if (
        total >= view.offset &&
        selected.length < view.limit &&
        budget.canAdmitMore() &&
        !admit(project(row, index))
      )
        return undefined;
      total++;
    }
  }
  return { rows: selected, total, byte_limited: !budget.canAdmitMore() };
}

export const selectByteBoundedViewRowsWithSingleRowFallback = <Source, Row>(
  rows: readonly Source[],
  view: { readonly offset: number; readonly limit: number },
  selection: ByteBoundedRowSelection<Source, Row>,
  owner: ByteBoundedPageOwner,
): ByteBoundedRows<Row> =>
  completeRowSelection(
    selectByteBoundedViewRowsWithSingleRowFallbackSteps(
      rows,
      view,
      selection,
      owner,
    ),
  );

export function* selectByteBoundedViewRowsWithSingleRowFallbackSteps<
  Source,
  Row,
>(
  rows: readonly Source[],
  view: { readonly offset: number; readonly limit: number },
  selection: ByteBoundedRowSelection<Source, Row>,
  owner: ByteBoundedPageOwner,
  rowsPerStep = Infinity,
): Generator<void, ByteBoundedRows<Row>> {
  const page = yield* selectRowsWithinBudgetSteps(
    rows,
    view,
    selection,
    createRowByteBudget(owner.envelope, "retain"),
    rowsPerStep,
  );
  if (page !== undefined) return page;
  return {
    ...(yield* selectViewRowsSteps(
      rows,
      { ...view, limit: 1 },
      selection.matches,
      selection.project,
      selection.candidateIndices,
      rowsPerStep,
    )),
    byte_limited: true,
  };
}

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
