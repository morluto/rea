import { ellipsisExcerpt } from "../excerpt.js";
import { CHECK_VALUE_CHARS } from "./valueCuts.js";
import { equalJsonValues, type JsonValue } from "../jsonValue.js";
import {
  collapseWhitespace,
  countComparison,
  type CountCheck,
  type DesktopTaskCheck,
  type DesktopTaskCheckInput,
  isPointerCheck,
  type PointerCheck,
} from "./appTask.js";
import type { DesktopStatePath } from "./desktopState.js";
import { sqliteKeyIndexes } from "./stateChanges.js";
import {
  elementText,
  isXmlElement,
  locatePointer,
  selectorTest,
  type Located,
} from "./viewPointer.js";
import {
  viewlessEntryAt,
  zipArrayLeavesOut,
  zipEntryAt,
  zipEntryFormatAt,
  zipLeavesOutAt,
} from "./zipView.js";
import { textViewLines } from "./desktopTextSyntax.js";
import { isRecord } from "../../kernel/isRecord.js";

export interface TaskFileView {
  readonly format: string | null;
  readonly compression?: string;
  readonly view: JsonValue | null;
  readonly error?: string | null;
}

const selectorFormat = (
  entry: TaskFileView | undefined,
  pointer: string,
): string | null | undefined =>
  entry?.format === "zip"
    ? (zipEntryFormatAt(entry.view, pointer) ?? "zip")
    : entry?.format;

export type TaskCheckOutcome = {
  readonly id: string;
  readonly passed: boolean;
  readonly description: string;
  readonly undecided?: true;
};

type Verdict = Omit<TaskCheckOutcome, "id">;
type FileCheck = Exclude<DesktopTaskCheck, { kind: "screen_judge" }>;
type Check<Kind extends DesktopTaskCheck["kind"]> = Extract<
  DesktopTaskCheck,
  { kind: Kind }
>;

const pass = (description: string): Verdict => ({ passed: true, description });
const fail = (description: string): Verdict => ({
  passed: false,
  description,
});
type ShowValue = (value: JsonValue) => string;
const unread = (description: string): Verdict => ({
  ...fail(description),
  undecided: true,
});
const undecided = (file: string): Verdict =>
  unread(`the view of ${file} is truncated, so what it leaves out is unknown`);
const notFound = (description: string, cut: boolean): Verdict =>
  cut ? unread(description) : fail(description);

const NUMERAL = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/u;

export const numberOf = (value: JsonValue): number | undefined => {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!NUMERAL.test(text)) return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
};

export const versionView = (
  version: DesktopStatePath["versions"][number],
): TaskFileView | undefined =>
  !version.present
    ? undefined
    : version.view_error === null
      ? { format: version.format, view: version.view }
      : { format: version.format, view: null, error: version.view_error };

const truncatedView = (format: string | null, view: JsonValue | null) => {
  if (!isRecord(view)) return false;
  if (format === "text" || format === "xml") return view.truncated === true;
  if (format !== "sqlite") return false;
  const tables = isRecord(view.tables) ? Object.values(view.tables) : [];
  return (
    view.tables_truncated === true ||
    tables.some(
      (table) =>
        isRecord(table) &&
        (table.truncated === true || typeof table.error === "string"),
    )
  );
};

const viewOf = (
  check: FileCheck,
  entry: TaskFileView | undefined,
  format: string | undefined,
): { view: JsonValue | null; truncated: boolean } | Verdict => {
  if (entry === undefined) return { view: null, truncated: false };
  if (typeof entry.error === "string")
    return unread(`${check.file} has no view: ${entry.error}`);
  if (entry.format === null || entry.format === "binary")
    return fail(`${check.file} is binary and has no view`);
  if (format !== undefined && entry.format !== format)
    return fail(`${check.file} is read as ${entry.format}, not ${format}`);
  if (entry.format === "text" && isPointerCheck(check))
    return fail(
      `${check.file} is read as text, which does not support pointer checks`,
    );
  return {
    view: entry.view,
    truncated: truncatedView(entry.format, entry.view),
  };
};

const compared = (check: CountCheck, n: number, what: string): Verdict => {
  const { operator, n: expected } = countComparison(check) ?? {
    operator: "equals",
    n: Number.NaN,
  };
  const met =
    operator === "equals"
      ? n === expected
      : operator === "at_least"
        ? n >= expected
        : n <= expected;
  const description = `${String(n)} ${what}, expected ${operator.replace("_", " ")} ${String(expected)}`;
  return met ? pass(description) : fail(description);
};

const firstLineMismatch = (
  lines: readonly string[],
  requested: readonly string[],
  expectedPresent: boolean,
): string | undefined => {
  const mismatch = (line: string) => lines.includes(line) !== expectedPresent;
  if (requested.length <= 16) return requested.find(mismatch);

  // Check the first few requests directly so common early failures stay cheap.
  const probeCount = 4;
  const early = requested.slice(0, probeCount).find(mismatch);
  if (early !== undefined) return early;
  const remaining = requested.slice(probeCount);
  const unmatched = new Set(remaining);
  for (const line of lines) {
    unmatched.delete(line);
    if (unmatched.size === 0) break;
  }
  return remaining.find((line) => unmatched.has(line) === expectedPresent);
};

const lineVerdict = (
  check: Check<"lines_present" | "lines_absent" | "line_count">,
  entry: TaskFileView | undefined,
  shown: ShowValue,
): Verdict => {
  const read = viewOf(check, entry, "text");
  if ("passed" in read) return read;
  const lines = textViewLines(read.view);
  const file = check.file;
  if (check.kind === "lines_present") {
    const missing = firstLineMismatch(lines, check.lines, true);
    return missing === undefined
      ? pass(`${file} has the line(s) ${shown(check.lines)}`)
      : notFound(`${file} has no line ${shown(missing)}`, read.truncated);
  }
  if (read.truncated) return undecided(file);
  if (check.kind === "lines_absent") {
    const found = firstLineMismatch(lines, check.lines, false);
    return found === undefined
      ? pass(`${file} has none of the lines ${shown(check.lines)}`)
      : fail(`${file} still has the line ${shown(found)}`);
  }
  const { exact, contains } = check;
  let n = 0;
  for (const line of lines)
    if (contains === undefined ? line === exact : line.includes(contains))
      n += 1;
  return compared(
    check,
    n,
    contains === undefined
      ? `line(s) of ${file} match ${shown(exact ?? "")}`
      : `line(s) of ${file} contain ${shown(contains)}`,
  );
};

const nearVerdict = (
  at: string,
  found: JsonValue,
  expected: number,
  tolerance: number,
  join: boolean,
  shown: ShowValue,
): Verdict => {
  const read = join ? elementText(found) : found;
  const number = numberOf(read);
  const within = `within ${shown(tolerance)} of ${shown(expected)}`;
  if (number === undefined)
    return fail(`${at} is ${shown(found)}, not a number`);
  return Math.abs(number - expected) <= tolerance
    ? pass(`${at} is ${shown(found)}, ${within}`)
    : fail(`${at} is ${shown(found)}, not ${within}`);
};

const unreadOrPartial = (
  check: PointerCheck,
  format: string | null | undefined,
  read: { readonly view: JsonValue | null; readonly truncated: boolean },
  located: Located,
): Verdict | undefined => {
  const zip = format === "zip";
  const viewless = zip ? viewlessEntryAt(read.view, check.pointer) : undefined;
  if (viewless !== undefined) {
    const description = `${check.file} entry ${viewless.name} ${viewless.reason}`;
    return viewless.unread ? unread(description) : fail(description);
  }
  const partial = (array: string) =>
    zip ? zipArrayLeavesOut(read.view, array) : read.truncated;
  return located.searched.some(partial) ? undecided(check.file) : undefined;
};

const NOTHING: Located = { kind: "none", searched: [], byPosition: [] };

const noValue = (
  at: string,
  located: Located & { kind: "none" },
  cut: boolean,
): Verdict =>
  notFound(
    located.reason === undefined
      ? `${at} has no value`
      : `${at}: ${located.reason}`,
    cut,
  );

const valueVerdict = (
  check: Check<"value_equals" | "value_absent">,
  entry: TaskFileView | undefined,
  shown: ShowValue,
): Verdict => {
  const read = viewOf(check, entry, undefined);
  if ("passed" in read) return read;
  const located =
    entry === undefined
      ? NOTHING
      : locatePointer(read.view, check.pointer, entry.format);
  const at = `${check.file} at ${check.pointer}`;
  const unknown = unreadOrPartial(check, entry?.format, read, located);
  if (unknown !== undefined) return unknown;
  if (located.kind === "unresolved") return fail(`${at}: ${located.problem}`);
  const truncated =
    entry?.format === "zip"
      ? zipLeavesOutAt(read.view, check.pointer)
      : read.truncated;
  const whole =
    check.kind === "value_equals" &&
    typeof check.value === "object" &&
    check.value !== null;
  if (whole && truncated) return undecided(check.file);
  if (check.kind === "value_equals") {
    if (located.kind === "none") return noValue(at, located, truncated);
    if (check.tolerance !== undefined && typeof check.value === "number") {
      const join =
        isXmlElement(located.value) &&
        selectorFormat(entry, check.pointer) === "xml";
      if (join && truncated) return undecided(check.file);
      return nearVerdict(
        at,
        located.value,
        check.value,
        check.tolerance,
        join,
        shown,
      );
    }
    return equalJsonValues(located.value, check.value)
      ? pass(`${at} is ${shown(check.value)}`)
      : fail(`${at} is ${shown(located.value)}, not ${shown(check.value)}`);
  }
  if (truncated) return undecided(check.file);
  return located.kind === "none"
    ? pass(`${at} has no value`)
    : fail(`${at} is ${shown(located.value)}`);
};

const isTextAt = (
  view: JsonValue | null,
  pointer: string,
  format: string | null,
): boolean => {
  const segments = pointer.split("/");
  const field = segments.at(-2);
  if (field !== "children" && field !== "attributes") return false;
  const owner = locatePointer(view, segments.slice(0, -2).join("/"), format);
  return owner.kind === "value" && isXmlElement(owner.value);
};

const notXmlEntry = (
  check: Check<"text_equals" | "text_contains">,
  view: JsonValue | null,
): string | undefined => {
  if (check.pointer.split("/")[3] !== "view")
    return `${check.file} at ${check.pointer} does not point into an entry's view`;
  const entry = zipEntryAt(view, check.pointer);
  if (typeof entry !== "object" || entry.format === "xml") return undefined;
  const text = (value: JsonValue | undefined) =>
    typeof value === "string" ? value : "";
  return `${check.file} entry ${text(entry.name)} is read as ${text(entry.format)}, not xml`;
};

const comparedText = (
  check: Check<"text_equals" | "text_contains">,
  at: string,
  found: string,
  shown: ShowValue,
): Verdict => {
  const collapse = check.normalize_whitespace === true;
  const text = collapse ? collapseWhitespace(found) : found;
  const value = collapse ? collapseWhitespace(check.value) : check.value;
  const read =
    check.text_attribute === undefined
      ? ""
      : ` in its ${check.text_attribute} values`;
  const how = `${read}${collapse ? " with whitespace collapsed" : ""}`;
  if (check.kind === "text_equals")
    return text === value
      ? pass(`${at} has the text ${shown(value)}${how}`)
      : fail(`${at} has the text ${shown(text)}${how}, not ${shown(value)}`);
  return text.includes(value)
    ? pass(`${at} has text containing ${shown(value)}${how}`)
    : fail(`${at} has the text ${shown(text)}${how}, without ${shown(value)}`);
};

const textVerdict = (
  check: Check<"text_equals" | "text_contains">,
  entry: TaskFileView | undefined,
  shown: ShowValue,
): Verdict => {
  const read = viewOf(check, entry, undefined);
  if ("passed" in read) return read;
  const at = `${check.file} at ${check.pointer}`;
  if (entry === undefined) return fail(`${at} has no value`);
  const zip = entry.format === "zip";
  if (!zip && entry.format !== "xml")
    return fail(`${check.file} is read as ${String(entry.format)}, not xml`);
  const located = locatePointer(read.view, check.pointer, entry.format);
  const unknown = unreadOrPartial(check, entry.format, read, located);
  if (unknown !== undefined) return unknown;
  const problem = zip ? notXmlEntry(check, read.view) : undefined;
  if (problem !== undefined) return fail(problem);
  if (located.kind === "unresolved") return fail(`${at}: ${located.problem}`);
  const truncated = zip
    ? zipLeavesOutAt(read.view, check.pointer)
    : read.truncated;
  if (located.kind === "none")
    return truncated
      ? unread(
          `the view of ${check.file} is truncated, so what it leaves out is unknown (${check.pointer})`,
        )
      : noValue(at, located, false);
  const found = located.value;
  const attribute = check.text_attribute;
  if (
    typeof found === "string"
      ? attribute !== undefined ||
        !isTextAt(read.view, check.pointer, entry.format)
      : !isXmlElement(found)
  )
    return fail(
      `${at} is ${shown(found)}, not ${attribute === undefined ? "an element, a text node or an attribute value" : "an element"}`,
    );
  if (typeof found !== "string" && truncated) return undecided(check.file);
  return comparedText(check, at, elementText(found, attribute), shown);
};

const memberVerdict = (
  check: Check<"member_count">,
  entry: TaskFileView | undefined,
  shown: ShowValue,
): Verdict => {
  const { matching, pointer } = check;
  const read = viewOf(check, entry, undefined);
  if ("passed" in read) return read;
  const located: Located =
    entry === undefined
      ? NOTHING
      : locatePointer(read.view, pointer, entry.format);
  const at = pointer === "" ? check.file : `${check.file} at ${pointer}`;
  const unknown = unreadOrPartial(check, entry?.format, read, located);
  if (unknown !== undefined) return unknown;
  if (located.kind === "unresolved") return fail(`${at}: ${located.problem}`);
  const cut =
    entry?.format === "zip"
      ? zipArrayLeavesOut(read.view, pointer)
      : read.truncated;
  if (located.kind === "none")
    return cut ? undecided(check.file) : noValue(at, located, false);
  const items = located.value;
  if (!Array.isArray(items))
    return fail(`${at} is ${shown(items)}, not an array`);
  if (cut) return undecided(check.file);
  const meets =
    matching === undefined
      ? () => true
      : (selectorTest(matching, selectorFormat(entry, pointer)) ??
        (() => false));
  return compared(
    check,
    items.filter(meets).length,
    `member(s) of ${at}${matching === undefined ? "" : ` matching ${matching}`}`,
  );
};

const tableOf = (
  check: Check<"row_present" | "row_absent" | "row_count">,
  view: JsonValue | null,
):
  | { columns: JsonValue[]; rows: JsonValue[][]; truncated: boolean }
  | Verdict => {
  const sqlite = isRecord(view) ? view : {};
  const tables = isRecord(sqlite.tables) ? sqlite.tables : {};
  const table = Object.hasOwn(tables, check.table)
    ? tables[check.table]
    : undefined;
  if (table === undefined && sqlite.tables_truncated === true)
    return undecided(check.file);
  const read = isRecord(table) ? table : {};
  if (typeof read.error === "string")
    return unread(
      `${check.file} table ${check.table} could not be read: ${read.error}`,
    );
  return {
    columns: Array.isArray(read.columns) ? read.columns : [],
    rows: Array.isArray(read.rows) ? read.rows.filter(Array.isArray) : [],
    truncated: read.truncated === true,
  };
};

export const countTaskRows = (
  columns: readonly JsonValue[],
  rows: readonly (readonly JsonValue[])[],
  where: Readonly<Record<string, JsonValue>>,
): number => {
  const conditions = Object.entries(where);
  const indexes = sqliteKeyIndexes(
    columns,
    conditions.map(([column]) => column),
  );
  let count = 0;
  for (const row of rows)
    if (
      conditions.every(([, value], position) => {
        const index = indexes[position]!;
        return index >= 0 && equalJsonValues(row[index], value);
      })
    )
      count += 1;
  return count;
};

const rowVerdict = (
  check: Check<"row_present" | "row_absent" | "row_count">,
  entry: TaskFileView | undefined,
  shown: ShowValue,
): Verdict => {
  const read = viewOf(check, entry, "sqlite");
  if ("passed" in read) return read;
  const table = tableOf(check, read.view);
  if ("passed" in table) return table;
  const { columns, rows } = table;
  const name = `${check.file} table ${check.table}`;
  const n = countTaskRows(columns, rows, check.where ?? {});
  if (check.kind === "row_present")
    return n > 0
      ? pass(`${name} has a row with ${shown(check.where)}`)
      : notFound(
          `${name} has no row with ${shown(check.where)}`,
          table.truncated,
        );
  if (table.truncated) return undecided(check.file);
  if (check.kind === "row_absent")
    return n === 0
      ? pass(`${name} has no row with ${shown(check.where)}`)
      : fail(`${name} has ${String(n)} row(s) with ${shown(check.where)}`);
  return compared(
    check,
    n,
    `row(s) of ${name}${check.where === undefined ? "" : ` with ${shown(check.where)}`}`,
  );
};

const verdict = (
  check: FileCheck,
  entry: TaskFileView | undefined,
  shown: ShowValue,
): Verdict => {
  switch (check.kind) {
    case "file_present":
    case "file_absent": {
      const present = entry !== undefined;
      return (present === (check.kind === "file_present") ? pass : fail)(
        `${check.file} ${present ? "exists" : "does not exist"}`,
      );
    }
    case "lines_present":
    case "lines_absent":
    case "line_count":
      return lineVerdict(check, entry, shown);
    case "value_equals":
    case "value_absent":
      return valueVerdict(check, entry, shown);
    case "text_equals":
    case "text_contains":
      return textVerdict(check, entry, shown);
    case "row_present":
    case "row_absent":
    case "row_count":
      return rowVerdict(check, entry, shown);
    case "member_count":
      return memberVerdict(check, entry, shown);
  }
};

export const passesWithoutFile = (check: DesktopTaskCheckInput): boolean =>
  check.kind !== "screen_judge" &&
  verdict({ ...check, id: "draft" }, undefined, () => "").passed;

export const evaluateTaskChecks = (
  checks: readonly DesktopTaskCheck[],
  views: ReadonlyMap<string, TaskFileView>,
  readers: ReadonlyMap<string, TaskFileView> = new Map(),
  redact: (value: JsonValue) => JsonValue = (value) => value,
): readonly TaskCheckOutcome[] => {
  const shown: ShowValue = (value) =>
    ellipsisExcerpt(JSON.stringify(redact(value)), CHECK_VALUE_CHARS);
  return checks.map((check) => ({
    id: check.id,
    ...(check.kind === "screen_judge"
      ? unread(
          "a screen judge's question is answered from the computer's screen by the bundle's judge, which REA's evaluator does not run",
        )
      : verdict(
          check,
          "reader" in check && check.reader !== undefined
            ? readers.get(check.reader)
            : views.get(check.file),
          shown,
        )),
  }));
};
