import { yamlStringTag } from "../domain/yamlString.js";
import { isWordCharacter } from "../domain/wordCharacter.js";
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

import type { CliOutputFormat } from "./cliOutput.js";
import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { invalidAnalysisInputValue } from "../domain/inputIssueProjection.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { err, ok, type Result } from "../domain/result.js";
import { isRecord } from "../kernel/isRecord.js";

type Yaml = typeof import("yaml");
type Toon = typeof import("@toon-format/toon");

export interface CliDelimitedOutputOptions {
  readonly fields: readonly string[];
  readonly metadata: Readonly<Record<string, unknown>>;
}

type DelimitedScalar = string | number | boolean | null | undefined;

export const containsUnpairedSurrogate = (value: unknown): boolean =>
  containsUnrepresentableText(value, "toon");

const markdownTextIsUnrepresentable = (value: string): boolean =>
  value.includes("\u0000") || hasUnpairedSurrogate(value);

export const containsUnrepresentableMarkdown = (value: unknown): boolean => {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (markdownTextIsUnrepresentable(current)) return true;
      continue;
    }
    if (current === null || typeof current !== "object" || seen.has(current))
      continue;
    seen.add(current);
    if (Array.isArray(current)) {
      if (!isRecordArray(current, "any")) continue;
      const keys = new Set<string>();
      let fields = 0;
      for (const item of current)
        for (const [key] of markdownFields(item)) {
          keys.add(key);
          fields += 1;
        }
      if (
        keys.size === 0 ||
        keys.size * current.length > MAX_TABLE_EXPANSION * fields
      )
        continue;
      for (const key of keys) {
        if (markdownTextIsUnrepresentable(key)) return true;
        for (const item of current) {
          const child = Object.hasOwn(item, key) ? item[key] : undefined;
          if (typeof child === "string" && markdownTextIsUnrepresentable(child))
            return true;
        }
      }
      continue;
    }
    for (const [key, child] of markdownFields(
      current as Record<string, unknown>,
    )) {
      if (markdownTextIsUnrepresentable(key)) return true;
      pending.push(child);
    }
  }
  return false;
};

const containsUnrepresentableText = (
  value: unknown,
  format: "toon" | "md",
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
      if (
        (format === "md" && current.includes("\u0000")) ||
        hasUnpairedSurrogate(current)
      )
        return true;
      continue;
    }
    if (typeof current !== "object" || current === null || seen.has(current))
      continue;
    seen.add(current);
    pending.push(outputValues(current, format));
  }
  return false;
};

function* outputValues(
  value: object,
  format: "toon" | "md",
): Generator<unknown> {
  if (Array.isArray(value)) {
    yield* value;
    return;
  }
  const record = value as Record<string, unknown>;
  if (format === "md") {
    for (const entry of markdownFields(record)) yield* entry;
    return;
  }
  for (const key of Object.keys(record)) {
    yield key;
    yield record[key];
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

export const terminateCliOutput = (
  text: string,
  format: CliOutputFormat,
): string => (format === "yaml" ? text : `${text}\n`);

const stringifyJson = (value: unknown, indent?: number): string =>
  JSON.stringify(
    value,
    (_key, child: unknown) =>
      typeof child === "bigint" ? child.toString() : child,
    indent,
  );

let yaml: Yaml | undefined;
const loadYaml = (): Yaml =>
  (yaml ??= createRequire(import.meta.url)("yaml") as Yaml);

let toon: Toon | undefined;
export const loadToonEncoder = (): Toon =>
  (toon ??= createRequire(import.meta.url)("@toon-format/toon") as Toon);

const formatYaml = (value: unknown): string => {
  const { Document, isMap, isScalar, Scalar } = loadYaml();
  const document = new Document(value, {
    customTags: (tags) => tags.map(yamlStringTag),
    aliasDuplicateObjects: false,
    compat: "yaml-1.1",
  });
  const root = document.contents;
  const first = isMap(root) ? root.items[0]?.key : root;
  if (
    isScalar(first) &&
    typeof first.value === "string" &&
    (first.value.startsWith("\ufeff") || first.value.includes("\n"))
  )
    first.type = Scalar.QUOTE_DOUBLE;
  return document.toString({
    blockQuote: "literal",
    doubleQuotedAsJSON: true,
    ...(isScalar(root) ? { lineWidth: 0 } : {}),
  });
};

const formatDocument = (
  value: unknown,
  format: "toon" | "json" | "yaml" | "jsonl",
): string => {
  if (value === undefined) return "";
  switch (format) {
    case "json":
      return stringifyJson(value, 2);
    case "yaml":
      return formatYaml(value);
    case "jsonl":
      return Array.isArray(value)
        ? value.map((item) => stringifyJson(item)).join("\n")
        : stringifyJson(value);
    case "toon":
      return typeof value !== "string" &&
        typeof value !== "bigint" &&
        isScalar(value)
        ? String(value)
        : loadToonEncoder().encode(value);
  }
};

const DELIMITED_SURROGATE_MESSAGE =
  "CSV/TSV cannot preserve unpaired UTF-16 surrogates in UTF-8 output; use JSON.";
const DELIMITED_FORMULA_MESSAGE =
  "CSV/TSV output refuses spreadsheet formula-leading text; JSON retains the exact value.";

export const prepareDelimitedOutput = (
  rows: unknown,
  format: "csv" | "tsv",
  { fields, metadata }: CliDelimitedOutputOptions,
): Result<PreparedDelimitedOutput, AnalysisInputError> => {
  const operation =
    typeof metadata.command === "string" ? metadata.command : undefined;
  const invalid = (path: readonly string[], message: string) =>
    err(delimitedOutputInputError(path, message, operation));
  if (!isRecordArray(rows, "plain"))
    return invalid(
      ["--filter-output"],
      Array.isArray(rows)
        ? "CSV/TSV output requires every selected row to be a plain object."
        : "The selected output path does not contain a row array.",
    );
  if (fields.length === 0)
    return invalid(
      ["--columns"],
      "CSV/TSV output requires at least one explicitly selected field.",
    );

  const encodedHeaders: string[] = [];
  for (const field of fields) {
    if (hasUnpairedSurrogate(field))
      return invalid(["--columns"], DELIMITED_SURROGATE_MESSAGE);
    if (isSpreadsheetFormula(field))
      return invalid(["--columns", field], DELIMITED_FORMULA_MESSAGE);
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
        return invalid(
          ["--columns", field],
          "CSV/TSV cells must be scalar values; nested objects and arrays are not flattened.",
        );
      if (typeof value === "string" && isSpreadsheetFormula(value))
        return invalid(["--columns", field], DELIMITED_FORMULA_MESSAGE);
      if (typeof value === "string" && hasUnpairedSurrogate(value))
        return invalid(["--columns", field], DELIMITED_SURROGATE_MESSAGE);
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
  for (const row of rows) {
    const record = row
      .map((value) => encodeDelimitedScalar(value, format))
      .join(delimiter);
    yield `${record === "" ? '""' : record}${lineEnding}`;
  }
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

const isRecordArray = (
  value: unknown,
  kind: "plain" | "any",
): value is Record<string, unknown>[] => {
  if (!Array.isArray(value)) return false;
  for (const row of value) {
    if (!isRecord(row)) return false;
    if (kind === "plain") {
      const prototype: unknown = Object.getPrototypeOf(row);
      if (prototype !== Object.prototype && prototype !== null) return false;
    }
  }
  return true;
};

const isScalar = (value: unknown): boolean =>
  value === null || value === undefined || typeof value !== "object";

const isFlatObject = (value: Record<string, unknown>): boolean =>
  Object.values(value).every(isScalar);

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
  ";": "&#59;",
  ")": "&#41;",
  "\r": "<br>",
  "\n": "<br>",
  "\r\n": "<br>",
};

const escapeTableCell = (value: string): string =>
  value
    .replace(
      /\u0000|[\ud800-\udfff]/gu,
      (character) =>
        `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    )
    .replace(/[\\|`*[\]~{}#]|_+/g, escapeInlineSyntax)
    .replace(
      /[&<>:]|;(?=-?[)(])|(?<=[xXB8]-)\)|\r\n?|\n/g,
      (match) => markdownTableEntities[match]!,
    );

const encodeMarkdownWhitespace = (whitespace: string): string =>
  whitespace.replace(/\s/g, (character) => `&#${character.charCodeAt(0)};`);

const encodeMarkdownEdges = (value: string): string => {
  const { start, end } = edgeSpan(value, (character) =>
    markdownEdgeWhitespace.test(character),
  );
  return start === 0 && end === value.length
    ? value
    : encodeMarkdownWhitespace(value.slice(0, start)) +
        value.slice(start, end) +
        encodeMarkdownWhitespace(value.slice(end));
};

const escapeMarkdownText = (value: string): string =>
  encodeMarkdownEdges(
    escapeTableCell(value)
      .replace(/^(\s*)([-+=])/, "$1\\$2")
      .replace(/^(\s*\d{1,9})([.)])(?=\s|$)/, "$1\\$2"),
  );

const markdownHeadingKey = (key: string): string =>
  key === "" || key.includes(".") || key.startsWith('"')
    ? JSON.stringify(key)
    : key;

const markdownHeading = (path: readonly string[]): string =>
  `## ${escapeMarkdownText(path.join("."))}\n\n`;

const markdownEdgeWhitespace = /\s/u;

export const encodeMarkdownTableCell = (value: string): string =>
  encodeMarkdownEdges(escapeTableCell(value));

const MAX_TABLE_EXPANSION = 4;

const renderTable = (
  headers: readonly string[],
  rows: readonly string[][],
): string => {
  if (headers.length === 0) return "";
  const escapedHeaders = headers.map(encodeMarkdownTableCell);
  const widths = escapedHeaders.map((header) => header.length);
  const lengths = widths.slice();
  for (const row of rows) {
    for (let index = 0; index < escapedHeaders.length; index += 1) {
      const cell = encodeMarkdownTableCell(row[index] ?? "");
      row[index] = cell;
      lengths[index]! += cell.length;
      if (cell.length > widths[index]!) widths[index] = cell.length;
    }
  }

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

const markdownCell = (value: unknown): string =>
  value !== null && typeof value === "object"
    ? stringifyJson(value)
    : value === undefined
      ? ""
      : String(value);

function* markdownFields(
  value: Record<string, unknown>,
): Generator<[string, unknown]> {
  for (const name of Object.keys(value)) {
    const child = value[name];
    if (child !== undefined) yield [name, child];
  }
}

const formatKeyValueTable = (value: Record<string, unknown>): string =>
  renderTable(
    ["Key", "Value"],
    Array.from(markdownFields(value), ([key, child]) => [
      key,
      markdownCell(child),
    ]),
  );

const formatObjectTable = (
  items: readonly Record<string, unknown>[],
): string => {
  const keys = new Set<string>();
  let fields = 0;
  for (const item of items) {
    for (const [name] of markdownFields(item)) {
      fields++;
      keys.add(name);
    }
  }
  if (keys.size * items.length > MAX_TABLE_EXPANSION * fields)
    return renderTable(
      ["Record"],
      items.map((item) => [stringifyJson(item)]),
    );
  const headers = [...keys];
  if (headers.length === 0) return escapeMarkdownText(markdownCell(items));
  return renderTable(
    headers,
    items.map((item) =>
      headers.map((key) =>
        markdownCell(Object.hasOwn(item, key) ? item[key] : undefined),
      ),
    ),
  );
};

const formatMarkdown = (value: unknown): string => {
  if (value === undefined) return "";
  const sections: string[] = [];
  const path: string[] = [];
  const ancestors = new Set<object>();
  const frames: {
    object: Record<string, unknown>;
    entries: Iterator<[string, unknown]>;
  }[] = [];

  const visit = (current: unknown): void => {
    let text: string;
    if (isScalar(current)) text = escapeMarkdownText(String(current));
    else if (Array.isArray(current))
      text = isRecordArray(current, "any")
        ? formatObjectTable(current)
        : escapeMarkdownText(markdownCell(current));
    else {
      const object = current as Record<string, unknown>;
      if (!isFlatObject(object)) {
        if (ancestors.has(object))
          throw new TypeError("Cannot render a circular Markdown section");
        ancestors.add(object);
        frames.push({ object, entries: markdownFields(object) });
        return;
      }
      text = formatKeyValueTable(object);
    }
    sections.push(path.length === 0 ? text : `${markdownHeading(path)}${text}`);
  };

  visit(value);
  while (frames.length > 0) {
    const frame = frames.at(-1)!;
    const next = frame.entries.next();
    if (next.done === true) {
      ancestors.delete(frame.object);
      frames.pop();
      continue;
    }
    const [key, child] = next.value;
    path.length = frames.length - 1;
    path.push(markdownHeadingKey(key));
    visit(child);
  }
  return sections.join("\n\n");
};
