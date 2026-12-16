import type { JsonValue } from "../jsonValue.js";
import { isTimestamp, type DesktopTaskCheckInput } from "./appTask.js";
import { countTaskRows } from "./appTaskChecks.js";
import type { DesktopStatePath } from "./desktopState.js";
import { sqliteRowKey } from "./stateChanges.js";
import { isRecord } from "../../kernel/isRecord.js";

type Version = DesktopStatePath["versions"][number];
type Suggestion = DesktopTaskCheckInput;

interface TableView {
  readonly columns: readonly string[];
  readonly key: readonly string[];
  readonly rows: readonly (readonly JsonValue[])[];
}

/** Keep unread tables distinct from absence in a complete table inventory. */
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

/** Column values of a row, without volatile values or the columns left out. */
const rowWhere = (
  table: TableView,
  row: readonly JsonValue[],
  keep: (column: string) => boolean,
): Record<string, JsonValue> =>
  Object.fromEntries(
    table.columns.flatMap((column, index) => {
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

/** Index keyed rows and expressible predicates for the remaining rows. */
const indexRows = (table: TableView) => {
  const keyed = new Map<string, readonly JsonValue[]>();
  const conditions = new Map<string, Record<string, JsonValue>>();
  const keyOf = sqliteRowKey(table.columns, table.key);
  for (const row of table.rows) {
    const key = keyOf(row);
    if (key !== undefined) {
      keyed.set(key, row);
      continue;
    }
    const where = rowWhere(table, row, () => true);
    if (Object.keys(where).length > 0)
      conditions.set(JSON.stringify(where), where);
  }
  return { keyed, conditions };
};

/** Rows a database's tables gained, changed and lost, and new row counts, without volatile values. */
export const rowSuggestions = (
  file: string,
  baseline: Version,
  final: Version,
): Suggestion[] => {
  const before = tableViews(baseline);
  const suggestions: Suggestion[] = [];
  for (const [name, table] of tableViews(final).tables) {
    if (table === undefined) continue;
    const previousTable = before.tables.get(name);
    if (
      previousTable === undefined &&
      (before.tables.has(name) || !before.complete)
    )
      continue;
    const old = previousTable ?? { ...table, rows: [] };
    const tableLocation = { file, table: name };
    // Judge the predicate after volatile values are omitted, using the same
    // matching semantics as the evaluator rather than raw row positions.
    const push = (
      kind: "row_present" | "row_absent",
      where: Record<string, JsonValue>,
      previousRow?: readonly JsonValue[],
    ) => {
      if (Object.keys(where).length === 0) return;
      // A paired row is sufficient only while the predicate retains its
      // complete key. Omitted timestamp keys can let siblings match too.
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
    const oldRows = indexRows(old);
    const newRows = indexRows(table);
    const currentPositions = columnPositions(table.columns);
    const priorPositions = columnPositions(old.columns);
    const currentKeys = new Set(table.key);
    const priorKeys = new Set(old.key);
    for (const [id, row] of newRows.keyed) {
      const previous = oldRows.keyed.get(id);
      const includeColumn =
        previous === undefined
          ? (column: string) => !currentKeys.has(column)
          : (column: string) =>
              currentKeys.has(column) ||
              JSON.stringify(row[currentPositions.get(column)!]) !==
                JSON.stringify(previous[priorPositions.get(column) ?? -1]);
      push("row_present", rowWhere(table, row, includeColumn), previous);
    }
    for (const [id, row] of oldRows.keyed)
      if (!newRows.keyed.has(id))
        push(
          "row_absent",
          rowWhere(old, row, (column) => priorKeys.has(column)),
        );
    const conditions = new Map([...newRows.conditions, ...oldRows.conditions]);
    for (const where of conditions.values()) {
      const previous = countTaskRows(old.columns, old.rows, where);
      const count = countTaskRows(table.columns, table.rows, where);
      if (previous === count) continue;
      const kind =
        count === 0
          ? "row_absent"
          : previous === 0
            ? "row_present"
            : "row_count";
      if (kind === "row_count")
        suggestions.push({ kind, ...tableLocation, where, equals: count });
      else suggestions.push({ kind, ...tableLocation, where });
    }
    const equals = table.rows.length;
    if (old.rows.length !== equals)
      suggestions.push({ kind: "row_count", ...tableLocation, equals });
  }
  return suggestions;
};
