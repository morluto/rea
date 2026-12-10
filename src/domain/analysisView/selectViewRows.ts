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

/** An omitted filter admits every value; an empty filter admits none. */
export const filterSet = <Value>(values: readonly Value[] | undefined) =>
  values === undefined ? undefined : new Set(values);

/** Match all specified string filters without scanning rows when none apply. */
export const matchingViewFields = <Row extends object>(
  filters: readonly (readonly [keyof Row, readonly string[] | undefined])[],
): ((row: Row) => boolean) | undefined => {
  const activeFilters = filters.flatMap(([key, values]) =>
    values === undefined ? [] : [[key, new Set(values)] as const],
  );
  return activeFilters.length === 0
    ? undefined
    : (row: Row) => {
        for (let i = 0; i < activeFilters.length; i += 1) {
          const [key, selected] = activeFilters[i]!;
          const value = row[key];
          if (typeof value !== "string" || !selected.has(value)) return false;
        }
        return true;
      };
};

/** Arrays hold valid, unique indices in caller order. Sets are normalized to source order. */
export type ViewRowIndices = ReadonlySet<number> | readonly number[];

export const orderedViewRowIndices = (
  rowCount: number,
  candidateIndices: ViewRowIndices | undefined,
): readonly number[] | undefined => {
  if (candidateIndices === undefined || !("has" in candidateIndices))
    return candidateIndices;
  const ordered: number[] = [];
  for (const index of candidateIndices) {
    if (Number.isInteger(index) && index >= 0 && index < rowCount)
      ordered.push(index);
  }
  return ordered.sort((left, right) => left - right);
};

/** Page in source order unless given an ordered array of valid, unique source indices. */
export const selectViewRows = <Source, Row>(
  rows: ArrayLike<Source>,
  view: { readonly offset: number; readonly limit: number },
  matches: ((row: Source, index: number) => boolean) | undefined,
  project: (row: Source, index: number) => Row,
  candidateIndices?: ViewRowIndices,
): { rows: Row[]; total: number } => {
  const ordered = orderedViewRowIndices(rows.length, candidateIndices);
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
  for (let position = 0; position < count; position += 1) {
    const index = ordered?.[position] ?? position;
    const row = rows[index]!;
    if (!matches(row, index)) continue;
    if (total >= view.offset && selected.length < view.limit)
      selected.push(project(row, index));
    total++;
  }
  return { rows: selected, total };
};

/** Copy only own properties named in `fields` without allocating `Object.entries(row)`. */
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

/** Select own row fields in source order. An omitted selection copies the row. */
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
