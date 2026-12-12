import { hasUnpairedSurrogate } from "../kernel/hasUnpairedSurrogate.js";
/*
 * The TOON, JSON, YAML and JSON Lines encodings and the Markdown layout are
 * adapted from Incur's Formatter.
 * Copyright (c) 2025-present weth, LLC
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to
 * deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
 * sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */
import { createRequire } from "node:module";
import { edgeSpan } from "../kernel/trimEdges.js";

import { encode as encodeToon } from "@toon-format/toon";

import type { CliOutputFormat } from "./cliOutput.js";
import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { invalidAnalysisInputValue } from "../domain/inputIssueProjection.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { err, ok, type Result } from "../domain/result.js";
import { isRecord } from "../kernel/isRecord.js";

type Yaml = typeof import("yaml");

export interface CliDelimitedOutputOptions {
  readonly fields: readonly string[];
  readonly metadata: Readonly<Record<string, unknown>>;
}

type DelimitedScalar = string | number | boolean | null | undefined;

/** Check selected output, including keys, before using a non-JSON text format. */
export const containsUnpairedSurrogate = (value: unknown): boolean => {
  return containsText(value, hasUnpairedSurrogate);
};

/** Markdown renderers replace NUL as well as UTF-8-invalid code units. */
export const containsUnrepresentableMarkdown = (value: unknown): boolean =>
  containsText(
    value,
    (text) => text.includes("\u0000") || hasUnpairedSurrogate(text),
  );

const containsText = (
  value: unknown,
  predicate: (text: string) => boolean,
): boolean => {
  const pending: Iterator<unknown>[] = [[value][Symbol.iterator]()];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const next = pending.at(-1)!.next();
    if (next.done === true) {
      pending.pop();
      continue;
    }
    const current: unknown = next.value;
    if (typeof current === "string") {
      if (predicate(current)) return true;
      continue;
    }
    if (typeof current !== "object" || current === null || seen.has(current))
      continue;
    seen.add(current);
    pending.push(outputValues(current));
  }
  return false;
};

function* outputValues(value: object): Generator<unknown> {
  if (Array.isArray(value)) {
    yield* value;
    return;
  }
  for (const key of Object.keys(value)) {
    yield key;
    yield (value as Record<string, unknown>)[key];
  }
}

export interface PreparedDelimitedOutput {
  readonly encodedHeaders: readonly string[];
  readonly rows: readonly (readonly DelimitedScalar[])[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly delimiter: string;
  readonly lineEnding: string;
  readonly format: "csv" | "tsv";
}

/** Render one CLI result document in the selected output format. */
export const formatCliOutput = (
  value: unknown,
  format: CliOutputFormat,
  delimited?: CliDelimitedOutputOptions,
): string => {
  if (format === "csv" || format === "tsv") {
    const prepared = prepareDelimitedOutput(
      value,
      format,
      delimited ?? {
        fields: [],
        metadata: {},
      },
    );
    return prepared.ok
      ? [...formatDelimitedOutputParts(prepared.value)].join("")
      : formatDocument(projectAnalysisError(prepared.error), "json");
  }
  return format === "md"
    ? formatMarkdown(value)
    : formatDocument(value, format);
};

/** JSON with BigInt values written as decimal strings. */
const stringifyJson = (value: unknown, indent?: number): string =>
  JSON.stringify(
    value,
    (_key, child: unknown) =>
      typeof child === "bigint" ? child.toString() : child,
    indent,
  );

/** YAML loads on first use, so runs that never select it skip its startup. */
let yaml: Yaml | undefined;
const loadYaml = (): Yaml =>
  (yaml ??= createRequire(import.meta.url)("yaml") as Yaml);

const formatDocument = (
  value: unknown,
  format: "toon" | "json" | "yaml" | "jsonl",
): string => {
  if (value === undefined) return "";
  switch (format) {
    case "json":
      return stringifyJson(value, 2);
    case "yaml":
      return loadYaml().stringify(value);
    case "jsonl":
      return Array.isArray(value)
        ? value.map((item) => stringifyJson(item)).join("\n")
        : stringifyJson(value);
    case "toon":
      return isScalar(value) ? String(value) : encodeToon(value);
  }
};

/** Validate a complete row page before the caller writes any output. */
export const prepareDelimitedOutput = (
  rows: unknown,
  format: "csv" | "tsv",
  { fields, metadata }: CliDelimitedOutputOptions,
): Result<PreparedDelimitedOutput, AnalysisInputError> => {
  const operation =
    typeof metadata.command === "string"
      ? metadata.command
      : "render-cli-delimited-output";
  if (!isPlainObjectArray(rows))
    return err(
      delimitedOutputInputError(
        ["--filter-output"],
        Array.isArray(rows)
          ? "CSV/TSV output requires every selected row to be a plain object."
          : "The selected output path does not contain a row array.",
        operation,
      ),
    );
  if (fields.length === 0)
    return err(
      delimitedOutputInputError(
        ["--columns"],
        "CSV/TSV output requires at least one explicitly selected field.",
        operation,
      ),
    );

  const encodedHeaders: string[] = [];
  for (const field of fields) {
    if (hasUnpairedSurrogate(field))
      return err(
        delimitedOutputInputError(
          ["--columns"],
          "CSV/TSV cannot preserve unpaired UTF-16 surrogates in UTF-8 output; use JSON.",
          operation,
        ),
      );
    if (isSpreadsheetFormula(field))
      return err(
        delimitedOutputInputError(
          ["--columns", field],
          "CSV/TSV output refuses spreadsheet formula-leading text; JSON retains the exact value.",
          operation,
        ),
      );
    encodedHeaders.push(encodeDelimitedScalar(field, format));
  }

  const preparedRows: DelimitedScalar[][] = [];
  for (const record of rows) {
    const preparedRow: DelimitedScalar[] = [];
    for (const field of fields) {
      const value = Object.hasOwn(record, field) ? record[field] : undefined;
      if (
        value !== null &&
        value !== undefined &&
        typeof value !== "string" &&
        typeof value !== "boolean" &&
        !(typeof value === "number" && Number.isFinite(value))
      )
        return err(
          delimitedOutputInputError(
            ["--columns", field],
            "CSV/TSV cells must be scalar values; nested objects and arrays are not flattened.",
            operation,
          ),
        );
      if (typeof value === "string" && isSpreadsheetFormula(value))
        return err(
          delimitedOutputInputError(
            ["--columns", field],
            "CSV/TSV output refuses spreadsheet formula-leading text; JSON retains the exact value.",
            operation,
          ),
        );
      if (typeof value === "string" && hasUnpairedSurrogate(value))
        return err(
          delimitedOutputInputError(
            ["--columns", field],
            "CSV/TSV cannot preserve unpaired UTF-16 surrogates in UTF-8 output; use JSON.",
            operation,
          ),
        );
      preparedRow.push(value);
    }
    preparedRows.push(preparedRow);
  }

  return ok({
    encodedHeaders,
    rows: preparedRows,
    metadata,
    delimiter: format === "csv" ? "," : "\t",
    lineEnding: format === "csv" ? "\r\n" : "\n",
    format,
  });
};

export const delimitedOutputInputError = (
  path: readonly (string | number)[],
  message: string,
  operation = "render-cli-delimited-output",
): AnalysisInputError => invalidAnalysisInputValue(operation, path, message);

/** Stream a page after its rows and cells have been validated and snapshotted. */
export function* formatDelimitedOutputParts({
  encodedHeaders,
  rows,
  metadata,
  delimiter,
  lineEnding,
  format,
}: PreparedDelimitedOutput): Generator<string> {
  yield `# rea-delimited-v1 ${JSON.stringify(metadata)}${lineEnding}`;
  yield `${encodedHeaders.join(delimiter)}${lineEnding}`;
  for (const row of rows)
    yield `${row
      .map((value) => encodeDelimitedScalar(value, format))
      .join(delimiter)}${lineEnding}`;
}

const encodeDelimitedScalar = (
  value: DelimitedScalar,
  format: "csv" | "tsv",
): string => {
  if (value === null || value === undefined) return "";
  const text = String(value);
  const needsQuotes =
    format === "csv" ? /[",\r\n]/u.test(text) : /["\t\r\n]/u.test(text);
  return needsQuotes ? `"${text.replace(/"/gu, '""')}"` : text;
};

const isSpreadsheetFormula = (value: string): boolean =>
  /^[\u0000-\u0020]*[=+\-@]/u.test(value) || /^[\t\r]/u.test(value);

const isPlainObjectArray = (
  value: unknown,
): value is readonly Readonly<Record<string, unknown>>[] =>
  Array.isArray(value) &&
  value.every(
    (row: unknown) =>
      isRecord(row) &&
      (Object.getPrototypeOf(row) === Object.prototype ||
        Object.getPrototypeOf(row) === null),
  );

const isScalar = (value: unknown): boolean =>
  value === null || value === undefined || typeof value !== "object";

const isFlatObject = (value: Record<string, unknown>): boolean =>
  Object.values(value).every(isScalar);

const isObjectArray = (value: unknown): value is Record<string, unknown>[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((item) => isRecord(item)) &&
  value.some((item) => Object.keys(item).length > 0);

const isWordCharacter = (character: string | undefined): boolean =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** Underscore runs between word characters cannot open or close emphasis. */
const escapeInlineSyntax = (
  match: string,
  offset: number,
  text: string,
): string =>
  match.startsWith("_") &&
  isWordCharacter(text[offset - 1]) &&
  isWordCharacter(text[offset + match.length])
    ? match
    : match.replace(/./g, "\\$&");

const markdownTableEntities: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  ":": "&#58;",
};

const escapeTableCell = (value: string): string =>
  value
    .replace(
      /\u0000|[\ud800-\udfff]/gu,
      (character) =>
        `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    )
    .replace(/[\\|`*[\]~{}#]|_+/g, escapeInlineSyntax)
    // Encode renderer-extension introducers at the same boundary as HTML
    // characters. Generated entities must not themselves be re-escaped.
    .replace(
      /[&<>:]|;(?=-?[)(])/g,
      (character) => markdownTableEntities[character] ?? "&#59;",
    )
    .replace(/([xXB8]-)\)/g, "$1&#41;")
    .replace(/\r\n|\r|\n/g, "<br>");

const encodeMarkdownWhitespace = (whitespace: string): string =>
  whitespace.replace(/\s/g, (character) => `&#${character.charCodeAt(0)};`);

const isAsciiInlineSpace = (character: string): boolean =>
  character === " " || character === "\t";

const encodeMarkdownEdges = (
  value: string,
  predicate: (character: string) => boolean,
): string => {
  const { start, end } = edgeSpan(value, predicate);
  return start === 0 && end === value.length
    ? value
    : encodeMarkdownWhitespace(value.slice(0, start)) +
        value.slice(start, end) +
        encodeMarkdownWhitespace(value.slice(end));
};

/** Heading and paragraph facts are literal data, including block syntax. */
const escapeMarkdownText = (value: string): string =>
  encodeMarkdownEdges(
    escapeTableCell(value)
      .replace(/^(\s*)([-+=])/, "$1\\$2")
      .replace(/^(\s*\d{1,9})([.)])(?=\s|$)/, "$1\\$2"),
    isAsciiInlineSpace,
  );

const markdownHeading = (path: readonly string[]): string =>
  `## ${escapeMarkdownText(path.join("."))}\n\n`;

const markdownEdgeWhitespace = /[\t \p{Z}\ufeff]/u;

/** Encode edge spacing that Markdown can represent as character references. */
const encodeMarkdownTableCell = (value: string): string =>
  encodeMarkdownEdges(escapeTableCell(value), (character) =>
    markdownEdgeWhitespace.test(character),
  );

// Keep ordinary tables aligned, but don't spend more than three empty cells
// or padding characters per populated cell or character.
const MAX_TABLE_EXPANSION = 4;

const renderTable = (
  headers: readonly string[],
  rows: readonly string[][],
): string => {
  if (headers.length === 0) return "";
  const escapedHeaders = headers.map(encodeMarkdownTableCell);
  const widths = escapedHeaders.map((header) => header.length);
  const lengths = widths.slice();
  // Both callers give this renderer fresh rows to use as scratch space.
  for (const row of rows) {
    for (let index = 0; index < escapedHeaders.length; index += 1) {
      const cell = encodeMarkdownTableCell(row[index] ?? "");
      row[index] = cell;
      lengths[index]! += cell.length;
      if (cell.length > widths[index]!) widths[index] = cell.length;
    }
  }

  // Markdown needs delimiters, not equal source widths. A single long value
  // should not add its length to every other row or to the separator.
  for (const [index, width] of widths.entries())
    if (width * (rows.length + 1) > MAX_TABLE_EXPANSION * lengths[index]!)
      widths[index] = 1;

  const pad = (value: string, index: number) => value.padEnd(widths[index]!);
  const renderRow = (row: string[]) => `| ${row.map(pad).join(" | ")} |`;
  const separator = `|${widths.map((width) => "-".repeat(width + 2)).join("|")}|`;
  const lines = [renderRow(escapedHeaders), separator];
  for (const row of rows) lines.push(renderRow(row));
  return lines.join("\n");
};

/** Keep nested JSON facts inside their owning table cell. */
const markdownCell = (value: unknown): string =>
  value !== null && typeof value === "object"
    ? JSON.stringify(value)
    : value === undefined
      ? ""
      : String(value);

const formatKeyValueTable = (value: Record<string, unknown>): string =>
  renderTable(
    ["Key", "Value"],
    Object.entries(value).map(([key, child]) => [key, markdownCell(child)]),
  );

const formatObjectTable = (
  items: readonly Record<string, unknown>[],
): string => {
  const keys = new Set<string>();
  let fields = 0;
  for (const item of items) {
    const names = Object.keys(item);
    fields += names.length;
    for (const name of names) keys.add(name);
  }
  // Decide before allocating a row for every combination of record and key.
  if (keys.size * items.length > MAX_TABLE_EXPANSION * fields)
    return renderTable(
      ["Record"],
      items.map((item) => [markdownCell(item)]),
    );
  const headers = [...keys];
  if (headers.length === 0) return markdownCell(items);
  return renderTable(
    headers,
    items.map((item) =>
      headers.map((key) =>
        markdownCell(Object.hasOwn(item, key) ? item[key] : undefined),
      ),
    ),
  );
};

const formatMarkdown = (
  value: unknown,
  path: readonly string[] = [],
): string => {
  const section = (text: string): string =>
    path.length === 0 ? text : `${markdownHeading(path)}${text}`;
  if (value === undefined && path.length === 0) return "";
  if (isScalar(value)) return section(escapeMarkdownText(String(value)));
  if (Array.isArray(value)) {
    if (isObjectArray(value)) return section(formatObjectTable(value));
    const cell = markdownCell(value);
    return path.length === 0
      ? formatMarkdown(cell)
      : section(escapeMarkdownText(cell));
  }
  const object = value as Record<string, unknown>;
  if (isFlatObject(object)) return section(formatKeyValueTable(object));
  return Object.entries(object)
    .map(([key, child]) => formatMarkdown(child, [...path, key]))
    .join("\n\n");
};
