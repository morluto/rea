import { canonicalJson } from "../comparisonSemantics.js";
import { escapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { isTimestamp, type DesktopTaskCheckInput } from "./appTask.js";
import { countTaskRows } from "./appTaskChecks.js";
import type { DesktopStatePath } from "./desktopState.js";
import {
  sqliteColumnLayout,
  sqliteComparisonKey,
  sqliteKeyIndexes,
  sqliteRowKey,
} from "./stateChanges.js";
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
  keep: (column: string, value: JsonValue) => boolean,
  order?: readonly number[],
): Record<string, JsonValue> =>
  Object.fromEntries(
    table.columns.flatMap((_, position) => {
      const index = order?.[position] ?? position;
      const column = table.columns[index]!;
      const value = row[index] ?? null;
      return keep(column, value) && !isTimestamp(value)
        ? [[column, value]]
        : [];
    }),
  );

/** Preserve the first position of each column, including repeated names. */
const columnPositions = (columns: readonly string[]) => {
  const positions = new Map<string, number>();
  for (const [index, column] of columns.entries())
    if (!positions.has(column)) positions.set(column, index);
  return positions;
};

const priorColumnValues = (
  table: TableView,
  positions: ReadonlyMap<string, number>,
) => {
  const byColumn = new Map<string, Set<string>>();
  return (column: string, value: JsonValue) => {
    const index = positions.get(column);
    if (index === undefined) return false;
    let values = byColumn.get(column);
    if (values === undefined) {
      values = new Set(table.rows.map((row) => JSON.stringify(row[index])));
      byColumn.set(column, values);
    }
    return values.has(JSON.stringify(value));
  };
};

const indexRows = (
  table: TableView,
  comparisonKey: readonly JsonValue[],
  final?: TableView,
) => {
  const order =
    final && sqliteColumnLayout(table.columns, final.columns).indexes;
  const keyed = new Map<string, readonly JsonValue[]>();
  const conditions = new Map<
    string,
    { where: Record<string, JsonValue>; count: number }
  >();
  let uniform =
    comparisonKey.length === 0 &&
    new Set(table.columns).size === table.columns.length;
  let countedColumns: readonly string[] | undefined;
  const keyOf = sqliteRowKey(table.columns, comparisonKey);
  for (const row of table.rows) {
    const key = keyOf(row);
    if (key !== undefined) {
      keyed.set(key, row);
      continue;
    }
    const where = rowWhere(table, row, () => true, order);
    const columns = Object.keys(where);
    uniform &&=
      row.length === table.columns.length &&
      table.columns.every((_, index) => Object.hasOwn(row, index)) &&
      (countedColumns === undefined ||
        (columns.length === countedColumns.length &&
          countedColumns.every((column, index) => column === columns[index])));
    countedColumns ??= columns;
    if (columns.length === 0) continue;
    const id = canonicalJson(where, "SQLite task row");
    conditions.set(id, { where, count: (conditions.get(id)?.count ?? 0) + 1 });
  }
  return {
    keyed,
    conditions,
    countedColumns: uniform ? (countedColumns ?? table.columns) : undefined,
    table,
  };
};

const projectedRowCounts = (
  table: TableView,
  columns: readonly string[],
  countedColumns: readonly string[],
) => {
  if (
    columns.length === 0 ||
    sqliteColumnLayout(countedColumns, columns).compatible
  )
    return undefined;
  const indexes = sqliteKeyIndexes(table.columns, columns);
  if (indexes.includes(-1)) return undefined;
  const counts = new Map<string, number>();
  for (const row of table.rows) {
    const where = Object.fromEntries(
      columns.map((column, index) => [column, row[indexes[index]!]!]),
    );
    const id = canonicalJson(where, "SQLite task row");
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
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
  const oldColumns = oldRows.countedColumns;
  const newColumns = newRows.countedColumns;
  const exact = oldColumns !== undefined && newColumns !== undefined;
  const beforeProjection = exact
    ? projectedRowCounts(oldRows.table, newColumns, oldColumns)
    : undefined;
  const afterProjection = exact
    ? projectedRowCounts(newRows.table, oldColumns, newColumns)
    : undefined;
  for (const [id, { where }] of conditions) {
    if (suggestions.length >= limit) return;
    const previous = exact
      ? (oldRows.conditions.get(id)?.count ?? beforeProjection?.get(id) ?? 0)
      : countTaskRows(oldRows.table.columns, oldRows.table.rows, where);
    const count = exact
      ? (newRows.conditions.get(id)?.count ?? afterProjection?.get(id) ?? 0)
      : countTaskRows(newRows.table.columns, newRows.table.rows, where);
    appendCountChange(
      suggestions,
      { ...tableLocation, where },
      previous,
      count,
    );
  }
};

const insertedRowCounter = (
  { suggestions, limit }: { suggestions: Suggestion[]; limit: number },
  tableLocation: { file: string; table: string },
  old: TableView,
  table: TableView,
) => {
  const insertedConditions = new Set<string>();
  const countInsert = (where: Record<string, JsonValue>, aggregate = false) => {
    if (suggestions.length >= limit || Object.keys(where).length === 0) return;
    const key = JSON.stringify(where);
    if (insertedConditions.has(key)) return;
    insertedConditions.add(key);
    const previous = countTaskRows(old.columns, old.rows, where);
    const count = countTaskRows(table.columns, table.rows, where);
    if (aggregate && previous === 0 && count === 1) return;
    appendCountChange(
      suggestions,
      { ...tableLocation, where },
      previous,
      count,
    );
  };
  return (where: Record<string, JsonValue>, keys: ReadonlySet<string>) => {
    countInsert(where);
    const fields = Object.entries(where);
    const payload = fields.filter(([column]) => !keys.has(column));
    if (payload.length < fields.length)
      countInsert(Object.fromEntries(payload), true);
  };
};

const clearedTableChecks = (file: string, table: string): Suggestion[] => [
  { kind: "row_count", file, table, equals: 0 },
  {
    kind: "value_equals",
    file,
    pointer: `/tables/${escapeJsonPointerToken(table)}/truncated`,
    value: false,
  },
];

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
    if (table.rows.length === 0) {
      if (old.rows.length === 0) continue;
      const checks = clearedTableChecks(file, name);
      if (suggestions.length + checks.length <= limit)
        suggestions.push(...checks);
      continue;
    }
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
    const comparisonKey = sqliteComparisonKey(old.key, table.key);
    const oldRows = indexRows(old, comparisonKey, table);
    const newRows = indexRows(table, comparisonKey);
    const currentPositions = columnPositions(table.columns);
    const priorPositions = columnPositions(old.columns);
    const currentKeys = new Set(table.key);
    const priorKeys = new Set(old.key);
    const seenBefore = priorColumnValues(old, priorPositions);
    const equals = table.rows.length;
    const countChanged = old.rows.length !== equals;
    const details = { suggestions, limit: countChanged ? limit - 1 : limit };
    const countInsert = insertedRowCounter(details, tableLocation, old, table);
    for (const [id, row] of newRows.keyed) {
      if (suggestions.length >= details.limit) break;
      const previous = oldRows.keyed.get(id);
      if (previous === undefined) {
        const where = rowWhere(
          table,
          row,
          (column, value) =>
            !currentKeys.has(column) ||
            (currentKeys.size > 1 &&
              priorKeys.has(column) &&
              seenBefore(column, value)),
        );
        countInsert(where, currentKeys);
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
      if (suggestions.length >= details.limit) break;
      if (!newRows.keyed.has(id))
        push(
          "row_absent",
          rowWhere(old, row, (column) => priorKeys.has(column)),
        );
    }
    if (suggestions.length < details.limit)
      appendRowCounts(details, tableLocation, oldRows, newRows);
    if (countChanged)
      suggestions.push({ kind: "row_count", ...tableLocation, equals });
  }
  return suggestions;
};
