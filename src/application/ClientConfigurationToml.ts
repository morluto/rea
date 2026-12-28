import { parse as parseToml } from "smol-toml";
import { PRODUCT_IDENTITY } from "../identity.js";
import {
  clientConfigurationRecordSchema,
  clientConfigurationValuesEqual,
  isEmptyClientConfigurationText,
} from "./ClientConfigurationValues.js";

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

export const parseClientToml = (text: string): Record<string, unknown> => {
  const parsed = parseToml(text, { integersAsBigInt: true });
  const pending: unknown[] = [parsed];
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    if (typeof value === "bigint") {
      if (value < INT64_MIN || value > INT64_MAX)
        throw new SyntaxError(
          `Invalid TOML document: integer ${String(value)} is outside the signed 64-bit range`,
        );
    } else if (
      typeof value === "object" &&
      value !== null &&
      !(value instanceof Date)
    )
      for (const nested of Object.values(value)) pending.push(nested);
  }
  return parsed;
};

const TOML_HEX4_PATTERN = /^[0-9A-Fa-f]{4}$/u;
const TOML_HEX8_PATTERN = /^[0-9A-Fa-f]{8}$/u;

export type TomlStringMode = "none" | "ml-basic" | "ml-literal";

const TOML_BASIC_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  e: "\u001b",
  '"': '"',
  "\\": "\\",
};

export interface TomlTableHeader {
  readonly path: readonly string[];
  readonly array: boolean;
}

const skipHorizontalSpace = (line: string, index: number): number => {
  let next = index;
  while (line[next] === " " || line[next] === "\t") next += 1;
  return next;
};

const decodeBasicEscape = (
  line: string,
  slash: number,
): { readonly value: string; readonly next: number } | undefined => {
  const escape = line[slash + 1];
  if (escape === undefined) return undefined;
  const simple = TOML_BASIC_ESCAPES[escape];
  if (simple !== undefined) return { value: simple, next: slash + 2 };
  if (escape === "x") {
    const hex = line.slice(slash + 2, slash + 4);
    if (!/^[0-9A-Fa-f]{2}$/u.test(hex)) return undefined;
    return {
      value: String.fromCodePoint(Number.parseInt(hex, 16)),
      next: slash + 4,
    };
  }
  if (escape !== "u" && escape !== "U") return undefined;
  const length = escape === "u" ? 4 : 8;
  const hex = line.slice(slash + 2, slash + 2 + length);
  const pattern = escape === "u" ? TOML_HEX4_PATTERN : TOML_HEX8_PATTERN;
  if (!pattern.test(hex)) return undefined;
  const code = Number.parseInt(hex, 16);
  if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return undefined;
  return { value: String.fromCodePoint(code), next: slash + 2 + length };
};

const parseQuotedKey = (
  line: string,
  start: number,
): { readonly value: string; readonly next: number } | undefined => {
  const quote = line[start];
  if (
    (quote !== '"' && quote !== "'") ||
    line.startsWith(quote === '"' ? '"""' : "'''", start)
  )
    return undefined;
  if (quote === "'") {
    const end = line.indexOf("'", start + 1);
    if (end < 0 || line.slice(start + 1, end).includes("\n")) return undefined;
    return { value: line.slice(start + 1, end), next: end + 1 };
  }
  let value = "";
  let index = start + 1;
  while (index < line.length) {
    const char = line[index];
    if (char === "\n" || char === "\r") return undefined;
    if (char === '"') return { value, next: index + 1 };
    if (char !== "\\") {
      value += char ?? "";
      index += 1;
      continue;
    }
    const decoded = decodeBasicEscape(line, index);
    if (decoded === undefined) return undefined;
    value += decoded.value;
    index = decoded.next;
  }
  return undefined;
};

const parseBareKey = (
  line: string,
  start: number,
): { readonly value: string; readonly next: number } | undefined => {
  let index = start;
  while (/[A-Za-z0-9_-]/u.test(line[index] ?? "")) index += 1;
  if (index === start) return undefined;
  return { value: line.slice(start, index), next: index };
};

export const parseTomlTableHeader = (
  line: string,
): TomlTableHeader | undefined => {
  const start = skipHorizontalSpace(line, 0);
  const array = line.startsWith("[[", start);
  if (!array && line[start] !== "[") return undefined;
  const key = parseKeyPath(line, start + (array ? 2 : 1));
  if (key === undefined) return undefined;
  const close = array ? "]]" : "]";
  if (!line.startsWith(close, key.next)) return undefined;
  const end = skipHorizontalSpace(line, key.next + close.length);
  if (end < line.length && line[end] !== "#") return undefined;
  return { path: key.segments, array };
};

export const tomlStringModeAfter = (
  line: string,
  mode: TomlStringMode,
  start = 0,
): TomlStringMode => {
  if (mode === "ml-basic" || mode === "ml-literal") {
    const delimiter = mode === "ml-basic" ? '"""' : "'''";
    const closed = closeMultiline(line, start, delimiter, mode === "ml-basic");
    if (closed === undefined) return mode;
    return tomlStringModeAfter(line, "none", closed);
  }
  let index = start;
  while (index < line.length) {
    if (line[index] === "#") return "none";
    if (line.startsWith('"""', index)) {
      const closed = closeMultiline(line, index + 3, '"""', true);
      if (closed === undefined) return "ml-basic";
      index = closed;
      continue;
    }
    if (line.startsWith("'''", index)) {
      const closed = closeMultiline(line, index + 3, "'''", false);
      if (closed === undefined) return "ml-literal";
      index = closed;
      continue;
    }
    const quote = line[index];
    if (quote === '"' || quote === "'") {
      const quoted = parseQuotedKey(line, index);
      if (quoted === undefined) return "none";
      index = quoted.next;
      continue;
    }
    index += 1;
  }
  return "none";
};

const closeMultiline = (
  line: string,
  start: number,
  delimiter: '"""' | "'''",
  escapes: boolean,
): number | undefined => {
  let index = start;
  while (index < line.length) {
    if (escapes && line[index] === "\\") {
      if (line[index + 1] === undefined) return undefined;
      index += 2;
      continue;
    }
    if (line.startsWith(delimiter, index)) {
      let end = index + delimiter.length;
      const quote = delimiter[0];
      let extra = 0;
      while (extra < 2 && line[end] === quote) {
        extra += 1;
        end += 1;
      }
      return end;
    }
    index += 1;
  }
  return undefined;
};

export const isBlankOrComment = (line: string): boolean => {
  const trimmed = line.trimStart();
  return trimmed === "" || trimmed.startsWith("#");
};

const looksLikeTomlHeader = (line: string): boolean =>
  line.trimStart().startsWith("[");

const isTomlServerTable = (
  path: readonly string[],
  serverKey: string,
): boolean => path[0] === "mcp_servers" && path[1] === serverKey;

const parseKeyPath = (
  text: string,
  start: number,
):
  | { readonly segments: readonly string[]; readonly next: number }
  | undefined => {
  const segments: string[] = [];
  let index = start;
  for (;;) {
    index = skipHorizontalSpace(text, index);
    const current = text[index];
    if (current === undefined || current === "\n" || current === "\r")
      return undefined;
    const key =
      current === '"' || current === "'"
        ? parseQuotedKey(text, index)
        : parseBareKey(text, index);
    if (key === undefined) return undefined;
    segments.push(key.value);
    index = skipHorizontalSpace(text, key.next);
    if (text[index] !== ".") return { segments, next: index };
    index += 1;
  }
};

export const parseAssignment = (
  line: string,
):
  | { readonly segments: readonly string[]; readonly equals: number }
  | undefined => {
  const key = parseKeyPath(line, 0);
  if (key === undefined || line[key.next] !== "=") return undefined;
  return { segments: key.segments, equals: key.next };
};

export const skipWsAndComments = (text: string, start: number): number => {
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      index += 1;
      continue;
    }
    if (char === "#") {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    return index;
  }
  return index;
};

export const endOfTomlValue = (text: string, start: number): number => {
  const index = skipWsAndComments(text, start);
  if (index >= text.length) return index;
  if (text.startsWith('"""', index)) {
    const closed = closeMultiline(text, index + 3, '"""', true);
    return closed ?? text.length;
  }
  if (text.startsWith("'''", index)) {
    const closed = closeMultiline(text, index + 3, "'''", false);
    return closed ?? text.length;
  }
  const quote = text[index];
  if (quote === '"' || quote === "'") {
    const quoted = parseQuotedKey(text, index);
    return quoted === undefined ? text.length : quoted.next;
  }
  if (quote === "{" || quote === "[") return endOfContainer(text, index);
  let cursor = index;
  while (cursor < text.length) {
    const char = text[cursor];
    if (
      char === "\n" ||
      char === "#" ||
      char === "," ||
      char === "}" ||
      char === "]"
    )
      break;
    cursor += 1;
  }
  return cursor;
};

export const tomlSourceLayout = (originalText: string) => {
  const source = originalText.replace(/^\uFEFF/u, "");
  const crlf =
    source.includes("\r\n") && !source.replaceAll("\r\n", "").includes("\n");
  const lines = source.split("\n");
  const lineStarts: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    lineStarts.push(cursor);
    cursor += line.length + 1;
  }
  return { source, lines, lineStarts, crlf };
};

export const tomlAssignmentSpan = (
  text: string,
  lineStarts: readonly number[],
  lineIndex: number,
  equals: number,
): {
  readonly lineStart: number;
  readonly valueOffset: number;
  readonly valueEnd: number;
  readonly statementEnd: number;
  readonly endLine: number;
} => {
  const lineStart = lineStarts[lineIndex] ?? 0;
  const valueOffset = lineStart + equals + 1;
  const valueEnd = endOfTomlValue(text, valueOffset);
  let statementEnd = valueEnd;
  while (statementEnd < text.length && text[statementEnd] !== "\n")
    statementEnd += 1;
  const lastOffset = Math.max(statementEnd - 1, lineStart);
  let endLine = lineIndex;
  while (
    endLine + 1 < lineStarts.length &&
    (lineStarts[endLine + 1] ?? 0) <= lastOffset
  )
    endLine += 1;
  return { lineStart, valueOffset, valueEnd, statementEnd, endLine };
};

export const endOfContainer = (text: string, open: number): number => {
  const closers: string[] = [text[open] === "{" ? "}" : "]"];
  let index = open + 1;
  while (index < text.length && closers.length > 0) {
    if (text.startsWith('"""', index)) {
      const closed = closeMultiline(text, index + 3, '"""', true);
      if (closed === undefined) return text.length;
      index = closed;
      continue;
    }
    if (text.startsWith("'''", index)) {
      const closed = closeMultiline(text, index + 3, "'''", false);
      if (closed === undefined) return text.length;
      index = closed;
      continue;
    }
    const quote = text[index];
    if (quote === '"' || quote === "'") {
      const quoted = parseQuotedKey(text, index);
      if (quoted === undefined) return text.length;
      index = quoted.next;
      continue;
    }
    if (quote === "#") {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    if (quote === "{" || quote === "[") {
      closers.push(quote === "{" ? "}" : "]");
      index += 1;
      continue;
    }
    if (quote === closers[closers.length - 1]) {
      closers.pop();
      index += 1;
      continue;
    }
    index += 1;
  }
  return index;
};

const tomlBasicString = (value: string): string =>
  JSON.stringify(value).replaceAll("\u007f", "\\u007f");

export const tomlInlineKey = (key: string): string =>
  /^[A-Za-z0-9_-]+$/u.test(key) ? key : tomlBasicString(key);

export const tomlInlineValue = (value: unknown): string => {
  if (typeof value === "string") return tomlBasicString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "nan";
    if (value === Infinity) return "inf";
    if (value === -Infinity) return "-inf";
    if (Object.is(value, -0)) return "-0.0";
    return Number.isInteger(value) ? value.toFixed(1) : String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value))
    return `[${value.map((item) => tomlInlineValue(item)).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    const body = Object.entries(value)
      .map(
        ([key, nested]) => `${tomlInlineKey(key)} = ${tomlInlineValue(nested)}`,
      )
      .join(", ");
    return `{ ${body} }`;
  }
  throw new TypeError("Unsupported TOML inline value");
};

export const stringifyToml = (table: object, path = ""): string => {
  const fields: string[] = [];
  const sections: string[] = [];
  for (const [name, value] of Object.entries(table) as [string, unknown][]) {
    const key = tomlInlineKey(name);
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !(value instanceof Date)
    )
      sections.push(stringifyToml(value, path === "" ? key : `${path}.${key}`));
    else fields.push(`${key} = ${tomlInlineValue(value)}`);
  }
  if (path !== "" && (fields.length > 0 || sections.length === 0))
    fields.unshift(`[${path}]`);
  if (fields.length > 0) sections.unshift(`${fields.join("\n")}\n`);
  return sections.join("\n");
};

export interface InlinePair {
  readonly leading: string;
  readonly text: string;
  readonly drop: boolean;
}

export const readTrivia = (
  text: string,
  start: number,
  limit: number,
): { readonly text: string; readonly next: number } => {
  let index = start;
  while (index < limit) {
    const char = text[index];
    if (
      char === " " ||
      char === "\t" ||
      char === "\n" ||
      char === "\r" ||
      char === ","
    ) {
      index += 1;
      continue;
    }
    if (char === "#") {
      while (index < limit && text[index] !== "\n") index += 1;
      continue;
    }
    break;
  }
  return { text: text.slice(start, index), next: index };
};

const commasOutsideComments = (trivia: string): string =>
  trivia
    .split("\n")
    .map((part) => {
      const comment = part.indexOf("#");
      if (comment < 0) return part.replaceAll(",", "");
      return `${part.slice(0, comment).replaceAll(",", "")}${part.slice(comment)}`;
    })
    .join("\n");

const hasSeparatorComma = (trivia: string): boolean =>
  trivia.split("\n").some((part) => {
    const comment = part.indexOf("#");
    const code = comment < 0 ? part : part.slice(0, comment);
    return code.includes(",");
  });

export const rebuildDelimitedEntries = (
  pairs: readonly InlinePair[],
  trailing: string,
  insertion: string | undefined,
  open: "{" | "[",
  close: "}" | "]",
): string => {
  const parts: string[] = [open];
  let emitted = false;
  let separatorPending = false;
  for (const pair of pairs) {
    if (pair.drop) {
      if (!pair.leading.includes("#")) continue;
      // A separator already emitted must not be repeated for the next field.
      const dropped: string =
        !emitted || separatorPending
          ? commasOutsideComments(pair.leading)
          : pair.leading;
      parts.push(dropped);
      separatorPending = separatorPending || hasSeparatorComma(dropped);
      continue;
    }
    const kept = emitted ? pair.leading : commasOutsideComments(pair.leading);
    parts.push(separatorPending ? commasOutsideComments(kept) : kept);
    if (emitted && !separatorPending && !pair.leading.includes(","))
      parts.push(", ");
    separatorPending = false;
    parts.push(pair.text);
    emitted = true;
  }
  if (insertion !== undefined) {
    if (!(emitted && separatorPending)) parts.push(emitted ? ", " : " ");
    parts.push(insertion);
    emitted = true;
  }
  if (!emitted) {
    const retained = `${parts.slice(1).join("")}${commasOutsideComments(trailing)}`;
    return retained.includes("#")
      ? `${open}${retained}${close}`
      : `${open}${close}`;
  }
  const tail = commasOutsideComments(trailing);
  parts.push(tail);
  if (tail === "" && open === "{") parts.push(" ");
  parts.push(close);
  return parts.join("");
};

const tomlStringValue = (text: string): string | undefined => {
  try {
    const value = parseClientToml(`value = ${text}`)["value"];
    return typeof value === "string" ? value : undefined;
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

const editDelimitedServerEntries = (
  text: string,
  open: "{" | "[",
  serverKey: string,
  entry?: unknown,
):
  | { readonly text: string; readonly comments: readonly string[] }
  | undefined => {
  if (!text.startsWith(open)) return undefined;
  const table = open === "{";
  const close = table ? "}" : "]";
  const end = endOfContainer(text, 0);
  if (text[end - 1] !== close || (!table && end !== text.length))
    return undefined;
  const pairs: InlinePair[] = [];
  const comments: string[] = [];
  let index = 1;
  let trailing = "";
  while (index < end - 1) {
    const trivia = readTrivia(text, index, end - 1);
    if (trivia.next >= end - 1) {
      trailing = trivia.text;
      break;
    }
    let valueStart = trivia.next;
    let drop = false;
    if (table) {
      const key = parseKeyPath(text, trivia.next);
      if (key === undefined) return undefined;
      const equals = skipWsAndComments(text, key.next);
      if (text[equals] !== "=") return undefined;
      valueStart = equals + 1;
      drop = key.segments[0] === serverKey;
    }
    const valueEnd = endOfTomlValue(text, valueStart);
    if (valueEnd > end - 1) return undefined;
    const pairText = text.slice(trivia.next, valueEnd);
    if (!table) drop = tomlStringValue(pairText) === serverKey;
    else if (drop)
      for (const comment of tomlCommentLines(pairText)) comments.push(comment);
    pairs.push({ leading: trivia.text, text: pairText, drop });
    index = valueEnd;
  }
  const insertion =
    !table || entry === undefined
      ? undefined
      : `${tomlInlineKey(serverKey)} = ${tomlInlineValue(entry)}`;
  if (insertion === undefined && pairs.every((pair) => !pair.drop))
    return { text, comments };
  return {
    text: rebuildDelimitedEntries(pairs, trailing, insertion, open, close),
    comments,
  };
};

const disabledServerListReplacement = (
  text: string,
  { lineStart, valueEnd, statementEnd }: ReturnType<typeof tomlAssignmentSpan>,
  open: number,
  serverKey: string,
): readonly string[] | undefined => {
  const arrayText = text.slice(open, valueEnd);
  const edited = editDelimitedServerEntries(arrayText, "[", serverKey);
  if (edited === undefined || edited.text === arrayText) return undefined;
  const suffix = text.slice(valueEnd, statementEnd);
  if (edited.text === "[]") {
    const hash = suffix.indexOf("#");
    return hash < 0 ? [] : [suffix.slice(hash)];
  }
  return `${text.slice(lineStart, open)}${edited.text}${suffix}`.split("\n");
};

export const withoutTrailingLineFeeds = (text: string): string => {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end -= 1;
  return text.slice(0, end);
};

export const finishTomlEdit = (
  kept: readonly string[],
  originalText: string,
  crlf: boolean,
  appendedTable?: string,
): string => {
  let body = kept.join("\n");
  if (body.endsWith("\r")) body += "\n";
  if (appendedTable !== undefined) {
    let fragment = withoutTrailingLineFeeds(appendedTable);
    if (crlf) fragment = fragment.replaceAll("\n", "\r\n");
    const nl = crlf ? "\r\n" : "\n";
    const endedWithNewline = body.endsWith("\n");
    const base = withoutTrailingLineFeeds(body);
    const trimmed =
      endedWithNewline && base.endsWith("\r") ? base.slice(0, -1) : base;
    body =
      trimmed.length === 0
        ? `${fragment}${nl}`
        : `${trimmed}${nl}${nl}${fragment}${nl}`;
  }
  if (originalText.endsWith("\n") && !body.endsWith("\n"))
    body += originalText.endsWith("\r\n") ? "\r\n" : "\n";
  return originalText.startsWith("\uFEFF") ? `\uFEFF${body}` : body;
};

export const tomlCommentLines = (text: string): readonly string[] => {
  const comments: string[] = [];
  let index = 0;
  while (index < text.length) {
    if (text.startsWith('"""', index) || text.startsWith("'''", index)) {
      const basic = text[index] === '"';
      index =
        closeMultiline(text, index + 3, basic ? '"""' : "'''", basic) ??
        text.length;
    } else if (text[index] === '"' || text[index] === "'") {
      index = parseQuotedKey(text, index)?.next ?? text.length;
    } else if (text[index] === "#") {
      const end = text.indexOf("\n", index);
      comments.push(text.slice(index, end < 0 ? text.length : end));
      index = end < 0 ? text.length : end + 1;
    } else index += 1;
  }
  return comments;
};

export const GROK_DISABLED_SERVERS_KEY = "disabled_mcp_servers";

const upsertTomlServerSection = (
  originalText: string,
  serverKey: string,
  entry: unknown,
  enableServer = false,
): string => {
  const {
    source: text,
    lines,
    lineStarts,
    crlf,
  } = tomlSourceLayout(originalText);
  const kept: string[] = [];
  const pending: string[] = [];
  let skipping = false;
  let inlineServerTable = false;
  let mode: TomlStringMode = "none";
  let tablePath: readonly string[] = [];
  const discardPending = (): void => {
    pending.length = 0;
  };
  // Document line counts must not become engine-limited argument counts.
  const appendLines = (lines: readonly string[]): void => {
    for (const line of lines) kept.push(line);
  };
  const flushPending = (): void => {
    appendLines(pending);
    pending.length = 0;
  };
  let lineIndex = 0;
  while (lineIndex < lines.length) {
    const physical = lines[lineIndex] ?? "";
    const line = physical.endsWith("\r") ? physical.slice(0, -1) : physical;
    if (mode !== "none") {
      mode = tomlStringModeAfter(line, mode);
      if (skipping) discardPending();
      else kept.push(physical);
      lineIndex += 1;
      continue;
    }
    const header = parseTomlTableHeader(line);
    if (header !== undefined) {
      tablePath = header.path;
      if (isTomlServerTable(header.path, serverKey)) {
        discardPending();
        appendLines(tomlCommentLines(physical));
        skipping = true;
        lineIndex += 1;
        continue;
      }
      skipping = false;
      flushPending();
      kept.push(physical);
      lineIndex += 1;
      continue;
    }
    const assignment = parseAssignment(line);
    if (assignment !== undefined) {
      const span = tomlAssignmentSpan(
        text,
        lineStarts,
        lineIndex,
        assignment.equals,
      );
      const { lineStart, valueOffset, valueEnd, statementEnd, endLine } = span;
      if (skipping) {
        discardPending();
        appendLines(tomlCommentLines(text.slice(lineStart, statementEnd)));
        lineIndex = endLine + 1;
        mode = "none";
        continue;
      }
      const open = skipWsAndComments(text, valueOffset);
      if (
        enableServer &&
        entry !== undefined &&
        tablePath.length === 0 &&
        assignment.segments.length === 1 &&
        assignment.segments[0] === GROK_DISABLED_SERVERS_KEY &&
        text[open] === "["
      ) {
        const replacement = disabledServerListReplacement(
          text,
          span,
          open,
          serverKey,
        );
        flushPending();
        appendLines(replacement ?? lines.slice(lineIndex, endLine + 1));
        lineIndex = endLine + 1;
        mode = "none";
        continue;
      }
      const absolute = [...tablePath, ...assignment.segments];
      const closesServerTable =
        absolute.length === 1 &&
        absolute[0] === "mcp_servers" &&
        text[open] === "{";
      if (closesServerTable || isTomlServerTable(absolute, serverKey)) {
        if (closesServerTable) {
          flushPending();
          const edited = editDelimitedServerEntries(
            text.slice(open, valueEnd),
            "{",
            serverKey,
            entry,
          );
          const prefix = text.slice(lineStart, open);
          const suffix = text.slice(valueEnd, statementEnd);
          const replacement =
            edited === undefined
              ? text.slice(lineStart, statementEnd)
              : `${prefix}${edited.text}${suffix}`;
          appendLines(replacement.split("\n"));
          if (edited !== undefined) appendLines(edited.comments);
          inlineServerTable = true;
        } else {
          discardPending();
          appendLines(tomlCommentLines(text.slice(lineStart, statementEnd)));
        }
      } else {
        flushPending();
        for (let index = lineIndex; index <= endLine; index += 1)
          kept.push(lines[index] ?? "");
      }
      lineIndex = endLine + 1;
      mode = "none";
      continue;
    }
    if (isBlankOrComment(line)) {
      if (line.trimStart().startsWith("#")) {
        flushPending();
        kept.push(physical);
      } else pending.push(physical);
      lineIndex += 1;
      continue;
    }
    mode = tomlStringModeAfter(line, "none");
    if (skipping) {
      if (looksLikeTomlHeader(line)) {
        flushPending();
        skipping = false;
        tablePath = ["\0"];
        kept.push(physical);
      } else discardPending();
    } else {
      flushPending();
      kept.push(physical);
    }
    lineIndex += 1;
  }
  if (!skipping) flushPending();
  return finishTomlEdit(
    kept,
    originalText,
    crlf,
    entry !== undefined && !inlineServerTable
      ? stringifyToml({ mcp_servers: { [serverKey]: entry } })
      : undefined,
  );
};

const tomlServerEntry = (
  document: Record<string, unknown>,
  serverKey: string,
): unknown => {
  const servers = clientConfigurationRecordSchema.safeParse(
    document.mcp_servers,
  );
  if (!servers.success || !Object.hasOwn(servers.data, serverKey))
    return undefined;
  return servers.data[serverKey];
};

export const serializeGrokConfiguration = (
  document: Record<string, unknown>,
  originalText: string | undefined,
  editedPaths?: readonly (readonly string[])[],
): string => {
  const entry = tomlServerEntry(document, PRODUCT_IDENTITY.mcpServerKey);
  if (originalText === undefined) return stringifyToml(document);
  return upsertTomlServerSection(
    originalText,
    PRODUCT_IDENTITY.mcpServerKey,
    entry,
    editedPaths === undefined ||
      editedPaths.some(
        (path) => path.length === 1 && path[0] === GROK_DISABLED_SERVERS_KEY,
      ),
  );
};

const withoutEmptyServerTable = (
  document: Record<string, unknown>,
): Record<string, unknown> => {
  const servers = clientConfigurationRecordSchema.safeParse(
    document.mcp_servers,
  );
  if (!servers.success || Object.keys(servers.data).length > 0) return document;
  const { mcp_servers: empty, ...rest } = document;
  void empty;
  return rest;
};

export const serializeCodexConfiguration = (
  document: Record<string, unknown>,
  originalText: string | undefined,
): string => {
  if (
    originalText === undefined ||
    isEmptyClientConfigurationText(originalText)
  )
    return stringifyToml(document);
  const edited = upsertTomlServerSection(
    originalText,
    PRODUCT_IDENTITY.mcpServerKey,
    tomlServerEntry(document, PRODUCT_IDENTITY.mcpServerKey),
  );
  return tomlTextHolds(edited, document, withoutEmptyServerTable)
    ? edited
    : stringifyToml(document);
};

export const tomlTextHolds = (
  text: string,
  document: Record<string, unknown>,
  normalize: (document: Record<string, unknown>) => Record<string, unknown>,
): boolean => {
  try {
    return clientConfigurationValuesEqual(
      normalize(clientConfigurationRecordSchema.parse(parseClientToml(text))),
      normalize(document),
    );
  } catch (cause: unknown) {
    void cause;
    return false;
  }
};
