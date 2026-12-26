export const indexedRow = <Row extends object>(
  row: Row,
  source_index: number,
) => ({
  ...row,
  source_index,
});

export const anomalyRow = (anomaly: string, source_index: number) => ({
  anomaly,
  source_index,
});

export const filterSet = <Value>(values: readonly Value[] | undefined) =>
  values === undefined ? undefined : new Set(values);

export const matchingViewFields = <Row extends object>(
  filters: readonly (readonly [keyof Row, readonly string[] | undefined])[],
): ((row: Row) => boolean) | undefined => {
  const activeFilters = filters.flatMap(([key, values]) =>
    values === undefined ? [] : [[key, new Set(values)] as const],
  );
  if (activeFilters.length === 0) return undefined;
  return (row) => {
    for (const [key, selected] of activeFilters) {
      const value = row[key];
      if (typeof value !== "string" || !selected.has(value)) return false;
    }
    return true;
  };
};

export const orderedViewRowIndices = (
  rowCount: number,
  candidateIndices: ReadonlySet<number>,
): number[] => {
  const ordered: number[] = [];
  for (const index of candidateIndices) {
    if (Number.isInteger(index) && index >= 0 && index < rowCount)
      ordered.push(index);
  }
  for (let index = 1; index < ordered.length; index++) {
    if (ordered[index]! < ordered[index - 1]!)
      return ordered.sort((left, right) => left - right);
  }
  return ordered;
};

export const selectViewRows = <Source, Row>(
  rows: ArrayLike<Source>,
  view: { readonly offset: number; readonly limit: number },
  matches: ((row: Source, index: number) => boolean) | undefined,
  project: (row: Source, index: number) => Row,
  candidateIndices?: ReadonlySet<number> | readonly number[],
): { rows: Row[]; total: number } => {
  const result = selectViewRowsSteps(
    rows,
    view,
    matches,
    project,
    candidateIndices,
  ).next();
  if (!result.done) throw new Error("Synchronous row selection yielded");
  return result.value;
};

export function* selectViewRowsSteps<Source, Row>(
  rows: ArrayLike<Source>,
  view: { readonly offset: number; readonly limit: number },
  matches: ((row: Source, index: number) => boolean) | undefined,
  project: (row: Source, index: number) => Row,
  candidateIndices?: ReadonlySet<number> | readonly number[],
  rowsPerStep = Infinity,
): Generator<void, { rows: Row[]; total: number }> {
  const ordered =
    candidateIndices !== undefined && "has" in candidateIndices
      ? orderedViewRowIndices(rows.length, candidateIndices)
      : candidateIndices;
  const count = ordered?.length ?? rows.length;
  const selected: Row[] = [];
  if (matches === undefined) {
    const start = Math.max(0, view.offset);
    const end = Math.min(count, start + Math.max(0, view.limit));
    for (let position = start; position < end; position += 1) {
      const index = ordered?.[position] ?? position;
      selected.push(project(rows[index]!, index));
    }
    return { rows: selected, total: count };
  }
  let total = 0;
  let nextCheckpoint = rowsPerStep;
  for (let position = 0; position < count; position += 1) {
    if (position === nextCheckpoint) {
      nextCheckpoint += rowsPerStep;
      yield;
    }
    const index = ordered?.[position] ?? position;
    const row = rows[index]!;
    if (!matches(row, index)) continue;
    if (total >= view.offset && selected.length < view.limit)
      selected.push(project(row, index));
    total++;
  }
  return { rows: selected, total };
}

export const pickFields = <Row extends Record<string, unknown>>(
  row: Row,
  fields: Iterable<string>,
): Record<string, unknown> => {
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.hasOwn(row, field)) picked[field] = row[field];
  }
  return picked;
};

export const pickSourceOrderedFields = <T extends object>(
  row: T,
  fields: ReadonlySet<string> | undefined,
): Partial<T> => {
  if (fields === undefined) return { ...row };
  const out: Partial<T> = {};
  for (const key of Object.keys(row) as (keyof T)[])
    if (fields.has(String(key))) out[key] = row[key];
  return out;
};
