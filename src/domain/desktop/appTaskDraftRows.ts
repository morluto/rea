import type { JsonValue } from "../jsonValue.js";
import { isTimestamp, type DesktopTaskCheckInput } from "./appTask.js";
import { countTaskRows } from "./appTaskChecks.js";
import type { DesktopStatePath } from "./desktopState.js";
import { sqliteColumnPermutation, sqliteRowKey } from "./stateChanges.js";
import { isRecord } from "../../kernel/isRecord.js";

type Version = DesktopStatePath["versions"][number];
type Suggestion = DesktopTaskCheckInput;

interface TableView {
  readonly columns: readonly string[];
  readonly key: readonly string[];
  readonly rows: readonly (readonly JsonValue[])[];
}

const tableViews = (version: Version) => {
  const tables = new Map<string, TableView | undefined>();
  const view = version.present ? version.view : null;
  if (!isRecord(view) || !isRecord(view.tables))
    return { tables, complete: false };
  for (const [name, table] of Object.entries(view.tables)) {
    tables.set(name, undefined);
    if (!isRecord(table) || table.truncated !== false) continue;
    const strings = (value: JsonValue | undefined) =>
      Array.isArray(value)
        ? value.filter((item) => typeof item === "string")
        : [];
    tables.set(name, {
      columns: strings(table.columns),
      key: strings(table.primary_key),
      rows: Array.isArray(table.rows) ? table.rows.filter(Array.isArray) : [],
    });
  }
  return { tables, complete: view.tables_truncated === false };
};

const rowWhere = (
  table: TableView,
  row: readonly JsonValue[],
  keep: (column: string) => boolean,
  order?: readonly number[],
): Record<string, JsonValue> =>
  Object.fromEntries(
    table.columns.flatMap((_, position) => {
      const index = order?.[position] ?? position;
      const column = table.columns[index]!;
      const value = row[index] ?? null;
      return keep(column) && !isTimestamp(value) ? [[column, value]] : [];
    }),
  );

/** Preserve the first position of each column, including repeated names. */
const columnPositions = (columns: readonly string[]) => {
  const positions = new Map<string, number>();
  for (const [index, column] of columns.entries())
    if (!positions.has(column)) positions.set(column, index);
  return positions;
};

const indexRows = (table: TableView, order?: readonly number[]) => {
  const keyed = new Map<string, readonly JsonValue[]>();
  const conditions = new Map<
    string,
    { where: Record<string, JsonValue>; count: number }
  >();
  let fullRows = table.key.length === 0;
  const keyOf = sqliteRowKey(table.columns, table.key);
  for (const row of table.rows) {
    const key = keyOf(row);
    if (key !== undefined) {
      keyed.set(key, row);
      continue;
    }
    const where = rowWhere(table, row, () => true, order);
    const width = Object.keys(where).length;
    fullRows &&=
      width === table.columns.length &&
      row.length === width &&
      row.every(
        (value) =>
          value === null ||
          typeof value === "string" ||
          typeof value === "boolean" ||
          Number.isFinite(value),
      );
    if (width === 0) continue;
    const id = JSON.stringify(where);
    conditions.set(id, { where, count: (conditions.get(id)?.count ?? 0) + 1 });
  }
  const conditionColumns =
    order?.map((index) => table.columns[index]!) ?? table.columns;
  return { keyed, conditions, conditionColumns, fullRows, table };
};

const appendCountChange = (
  suggestions: Suggestion[],
  condition: { file: string; table: string; where: Record<string, JsonValue> },
  previous: number,
  count: number,
) => {
  if (previous === count) return;
  const kind =
    count === 0
      ? "row_absent"
      : previous === 0 && count === 1
        ? "row_present"
        : "row_count";
  if (kind === "row_count")
    suggestions.push({ kind, ...condition, equals: count });
  else suggestions.push({ kind, ...condition });
};

const appendRowCounts = (
  { suggestions, limit }: { suggestions: Suggestion[]; limit: number },
  tableLocation: { file: string; table: string },
  oldRows: ReturnType<typeof indexRows>,
  newRows: ReturnType<typeof indexRows>,
) => {
  const conditions = new Map([...newRows.conditions, ...oldRows.conditions]);
  const exact =
    oldRows.fullRows &&
    newRows.fullRows &&
    oldRows.conditionColumns.length === newRows.conditionColumns.length &&
    oldRows.conditionColumns.every(
      (column, index) => column === newRows.conditionColumns[index],
    );
  for (const [id, { where }] of conditions) {
    if (suggestions.length >= limit) return;
    const previous = exact
      ? (oldRows.conditions.get(id)?.count ?? 0)
      : countTaskRows(oldRows.table.columns, oldRows.table.rows, where);
    const count = exact
      ? (newRows.conditions.get(id)?.count ?? 0)
      : countTaskRows(newRows.table.columns, newRows.table.rows, where);
    appendCountChange(
      suggestions,
      { ...tableLocation, where },
      previous,
      count,
    );
  }
};

export const rowSuggestions = (
  file: string,
  baseline: Version,
  final: Version,
  limit: number,
): Suggestion[] => {
  const before = tableViews(baseline);
  const suggestions: Suggestion[] = [];
  for (const [name, table] of tableViews(final).tables) {
    if (suggestions.length >= limit) break;
    if (table === undefined) continue;
    const previousTable = before.tables.get(name);
    if (
      previousTable === undefined &&
      (before.tables.has(name) || !before.complete)
    )
      continue;
    const old = previousTable ?? { ...table, rows: [] };
    const tableLocation = { file, table: name };
    const push = (
      kind: "row_present" | "row_absent",
      where: Record<string, JsonValue>,
      previousRow?: readonly JsonValue[],
    ) => {
      if (Object.keys(where).length === 0) return;
      const previousRows =
        previousRow !== undefined &&
        old.key.every((column) => Object.hasOwn(where, column))
          ? [previousRow]
          : old.rows;
      if (
        kind === "row_present"
          ? countTaskRows(old.columns, previousRows, where) === 0
          : countTaskRows(table.columns, table.rows, where) === 0
      )
        suggestions.push({ kind, ...tableLocation, where });
    };
    const oldRows = indexRows(
      old,
      sqliteColumnPermutation(old.columns, table.columns),
    );
    const newRows = indexRows(table);
    const currentPositions = columnPositions(table.columns);
    const priorPositions = columnPositions(old.columns);
    const currentKeys = new Set(table.key);
    const priorKeys = new Set(old.key);
    const insertedConditions = new Set<string>();
    for (const [id, row] of newRows.keyed) {
      if (suggestions.length >= limit) return suggestions;
      const previous = oldRows.keyed.get(id);
      if (previous === undefined) {
        const where = rowWhere(
          table,
          row,
          (column) => !currentKeys.has(column),
        );
        if (Object.keys(where).length === 0) continue;
        const key = JSON.stringify(where);
        if (insertedConditions.has(key)) continue;
        insertedConditions.add(key);
        appendCountChange(
          suggestions,
          { ...tableLocation, where },
          countTaskRows(old.columns, old.rows, where),
          countTaskRows(table.columns, table.rows, where),
        );
        continue;
      }
      const where = rowWhere(
        table,
        row,
        (column) =>
          currentKeys.has(column) ||
          JSON.stringify(row[currentPositions.get(column)!]) !==
            JSON.stringify(previous[priorPositions.get(column) ?? -1]),
      );
      push("row_present", where, previous);
    }
    for (const [id, row] of oldRows.keyed) {
      if (suggestions.length >= limit) return suggestions;
      if (!newRows.keyed.has(id))
        push(
          "row_absent",
          rowWhere(old, row, (column) => priorKeys.has(column)),
        );
    }
    if (suggestions.length >= limit) return suggestions;
    appendRowCounts({ suggestions, limit }, tableLocation, oldRows, newRows);
    const equals = table.rows.length;
    if (suggestions.length < limit && old.rows.length !== equals)
      suggestions.push({ kind: "row_count", ...tableLocation, equals });
  }
  return suggestions;
};
