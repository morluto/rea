import { getManyValues, isMany, none, type Many } from "stream-chain/defs.js";
import { jsonParser, type Token } from "stream-json/core/parser.js";

import { appendAll } from "../domain/appendAll.js";
import { Budget } from "../domain/budget.js";
import { isTokenizerDepth } from "../domain/linux/kubernetesAuditRecord.js";
import { isHostLimitFailure } from "../domain/parseFailure.js";
import { strictUtf8Decoder } from "../domain/strictUtf8.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  YaraMeta,
  YaraRuleMatch,
  YaraStringMatch,
} from "../domain/yara/yaraMatches.js";
import {
  IDENTIFIER,
  integerMeta,
  metaValue,
  safeInteger,
  type YaraCompileError,
  type YaraCompileErrorKind,
  type YaraDiagnostics,
  type YaraOutputFailure,
  type YaraOutputParser,
  type YaraParsedMatches,
} from "./YaraOutput.js";

/**
 * Matched bytes `yr scan` prints per match; REA passes it as
 * `--print-strings=N`. YARA 4.x prints at most 512 bytes of a match, so both
 * implementations show the same prefix.
 */
export const YARA_X_PRINTED_MATCH_BYTES = 512;

/**
 * Containers in one `yr scan --output-format ndjson` record: the record, its
 * `rules`, a rule, its `meta`, one `[name, value]` pair, and a byte-array
 * value. Patterns sit at the depth of a pair.
 */
const RECORD_DEPTH = 6;

const PATTERN_IDENTIFIER = /^\$[A-Za-z0-9_]*$/u;
const UNSIGNED = /^\d+$/u;
const SIGNED = /^-?\d+$/u;
const TRUNCATION = /^ \.\.\. ([1-9]\d*) more bytes$/u;

/** Rust's `u8::escape_ascii` escapes after a backslash, other than `xNN`. */
const SIMPLE_ESCAPES = new Set(["t", "r", "n", "\\", "'", '"']);
const HEX_ESCAPE = /^x[0-9a-f]{2}/u;

/**
 * The matched length behind one `match` text. yr writes each of the first
 * `limit` matched bytes with Rust's `escape_ascii` and, when the match is
 * longer, appends ` ... N more bytes` (`cli/src/commands/scan.rs`,
 * `patterns_to_json`). Every escape decodes to one byte, so the text decodes
 * to at most `limit` bytes exactly when no suffix was added.
 */
export const yaraXMatchLength = (
  text: string,
  limit: number,
): number | string => {
  let bytes = 0;
  let index = 0;
  while (index < text.length && bytes < limit) {
    const char = text[index]!;
    if (char === "\\") {
      const next = text[index + 1] ?? "";
      if (SIMPLE_ESCAPES.has(next)) index += 2;
      else if (HEX_ESCAPE.test(text.slice(index + 1, index + 4))) index += 4;
      else return `unknown escape \\${next} in match data`;
    } else if (char >= " " && char <= "~" && char !== '"' && char !== "'")
      index += 1;
    else return "match data holds a character escape_ascii escapes";
    bytes += 1;
  }
  if (index === text.length) return bytes;
  const more = TRUNCATION.exec(text.slice(index))?.[1];
  if (more === undefined) return "match data is longer than the printed limit";
  const remaining = safeInteger(more, 10);
  return remaining === undefined || remaining > Number.MAX_SAFE_INTEGER - limit
    ? "match length exceeds the safe range"
    : limit + remaining;
};

/** A JSON number kept as its exact text. */
class JsonNumber {
  constructor(readonly text: string) {}
}

type JsonValue =
  | string
  | boolean
  | null
  | JsonNumber
  | JsonValue[]
  | Map<string, JsonValue>;

/** The fields one rule has received so far. */
interface RuleFields {
  identifier?: string;
  meta?: YaraMeta[];
  tags?: string[];
  strings: boolean;
  readonly listed: YaraStringMatch[];
  count: number;
}

type Frame =
  | {
      readonly kind: "record";
      key?: string | undefined;
      path?: string;
      rules: boolean;
    }
  | { readonly kind: "rules" }
  | {
      readonly kind: "rule";
      key?: string | undefined;
      readonly fields: RuleFields;
    }
  | { readonly kind: "patterns"; readonly rule: RuleFields }
  | {
      readonly kind: "object";
      key?: string | undefined;
      readonly value: Map<string, JsonValue>;
    }
  | { readonly kind: "array"; readonly value: JsonValue[] };

type Tokenizer = (chunk: string | typeof none) => Many<Token> | typeof none;

class RecordFailure extends Error {}

const fail = (reason: string): never => {
  throw new RecordFailure(reason);
};

const yaraXMeta = (pair: JsonValue): YaraMeta => {
  if (!Array.isArray(pair) || pair.length !== 2)
    fail("meta entry is not a pair");
  const [identifier, value] = pair as [JsonValue, JsonValue];
  if (typeof identifier !== "string" || !IDENTIFIER.test(identifier))
    return fail(`invalid meta identifier ${JSON.stringify(identifier)}`);
  if (typeof value === "string") return { identifier, type: "string", value };
  if (typeof value === "boolean") return { identifier, type: "boolean", value };
  if (value instanceof JsonNumber) {
    if (SIGNED.test(value.text)) return integerMeta(identifier, value.text);
    const float = Number(value.text);
    return Number.isFinite(float)
      ? { identifier, type: "float", value: float }
      : fail(`invalid meta number ${value.text}`);
  }
  // yr writes a string with escapes as its bytes.
  if (
    Array.isArray(value) &&
    value.every(
      (byte) =>
        byte instanceof JsonNumber &&
        UNSIGNED.test(byte.text) &&
        Number(byte.text) <= 0xff,
    )
  )
    return metaValue(
      identifier,
      Buffer.from(value.map((byte) => Number((byte as JsonNumber).text))),
    );
  return fail(`invalid value of meta ${identifier}`);
};

const PATTERN_KEYS = new Set([
  "identifier",
  "offset",
  "match",
  "xor_key",
  "plaintext",
]);

const yaraXPattern = (value: JsonValue): YaraStringMatch => {
  if (!(value instanceof Map)) return fail("pattern match is not an object");
  for (const key of value.keys())
    if (!PATTERN_KEYS.has(key))
      fail(`unknown pattern match field ${JSON.stringify(key)}`);
  const identifier = value.get("identifier");
  const offset = value.get("offset");
  const data = value.get("match");
  if (typeof identifier !== "string" || !PATTERN_IDENTIFIER.test(identifier))
    return fail("pattern match has no valid identifier");
  if (!(offset instanceof JsonNumber) || !UNSIGNED.test(offset.text))
    return fail("pattern match offset is not a non-negative integer");
  const fileOffset = safeInteger(offset.text, 10);
  if (fileOffset === undefined)
    return fail("pattern match offset exceeds the safe range");
  if (typeof data !== "string") return fail("pattern match has no match text");
  const xorKey = value.get("xor_key");
  if (
    xorKey !== undefined &&
    !(
      xorKey instanceof JsonNumber &&
      UNSIGNED.test(xorKey.text) &&
      Number(xorKey.text) <= 0xff
    )
  )
    fail("pattern match xor_key is not a byte");
  const plaintext = value.get("plaintext");
  if (plaintext !== undefined && typeof plaintext !== "string")
    fail("pattern match plaintext is not text");
  const length = yaraXMatchLength(data, YARA_X_PRINTED_MATCH_BYTES);
  if (typeof length === "string") return fail(length);
  return { identifier, file_offset: fileOffset, length, data };
};

/**
 * Incremental reader of `yr scan --output-format ndjson --print-strings=512
 * --print-meta --print-tags` for one scanned file. yr writes one record per
 * matching file as `{"path", "rules": [{"identifier", "meta": [[name, value]],
 * "tags", "strings": [{"identifier", "offset", "match"}]}]}`; a file without
 * matches writes nothing. Pattern matches are read one at a time, so only
 * the first `maxListed` are retained; every match is still validated and
 * counted. The record must name the scanned path exactly, and any field or
 * value outside that form fails the scan.
 */
export class YaraXMatchOutputParser implements YaraOutputParser {
  readonly #listing: Budget;
  readonly #decoder = strictUtf8Decoder("preserve");
  readonly #tokens = jsonParser({
    packKeys: true,
    packStrings: true,
    packNumbers: true,
    streamValues: false,
    jsonStreaming: true,
    maxDepth: RECORD_DEPTH,
  }) as Tokenizer;
  readonly #frames: Frame[] = [];
  readonly #matches: YaraRuleMatch[] = [];
  #records = 0;
  #stringMatches = 0;
  #failure: YaraOutputFailure | undefined;

  constructor(
    readonly scannedPath: string,
    maxListed: number,
  ) {
    this.#listing = new Budget(maxListed);
  }

  push(chunk: Buffer): void {
    if (this.#failure !== undefined) return;
    let text: string;
    try {
      text = this.#decoder.decode(chunk, { stream: true });
    } catch {
      this.#fail("stdout is not valid UTF-8");
      return;
    }
    this.#feed(text);
  }

  finish(): Result<YaraParsedMatches, YaraOutputFailure> {
    if (this.#failure === undefined) {
      try {
        this.#feed(this.#decoder.decode());
      } catch {
        this.#fail("stdout is not valid UTF-8");
      }
    }
    if (this.#frames.length > 0) this.#fail("stdout ended inside a record");
    this.#feed(none);
    if (this.#failure !== undefined) return err(this.#failure);
    return ok({
      matches: this.#matches,
      stringMatches: this.#stringMatches,
      listedStringMatches: this.#listing.used,
    });
  }

  #fail(reason: string): void {
    // yr writes one record per line, so the record number is the line.
    this.#failure ??= { line: this.#records + 1, reason };
  }

  #feed(chunk: string | typeof none): void {
    if (this.#failure !== undefined) return;
    try {
      const produced = this.#tokens(chunk);
      if (isMany(produced))
        for (const token of getManyValues(produced)) this.#token(token);
    } catch (cause: unknown) {
      // A stack overflow or host capacity failure says nothing about yr.
      if (isHostLimitFailure(cause)) throw cause;
      if (cause instanceof RecordFailure) this.#fail(cause.message);
      else if (isTokenizerDepth(cause))
        this.#fail("a record nests deeper than yr writes");
      else this.#fail("stdout is not a sequence of JSON records");
    }
  }

  #token(token: Token): void {
    const top = this.#frames.at(-1);
    switch (token.name) {
      case "startObject":
        if (top === undefined) {
          if (this.#records > 0)
            fail("more than one record for the scanned file");
          this.#frames.push({ kind: "record", rules: false });
        } else if (top.kind === "rules")
          this.#frames.push({
            kind: "rule",
            fields: { strings: false, listed: [], count: 0 },
          });
        else this.#frames.push({ kind: "object", value: new Map() });
        return;
      case "startArray":
        if (top?.kind === "record" && top.key === "rules") {
          if (top.rules) fail("duplicate record field rules");
          top.rules = true;
          top.key = undefined;
          this.#frames.push({ kind: "rules" });
        } else if (top?.kind === "rule" && top.key === "strings") {
          if (top.fields.strings) fail("duplicate rule field strings");
          top.fields.strings = true;
          top.key = undefined;
          this.#frames.push({ kind: "patterns", rule: top.fields });
        } else if (top === undefined) fail("a record is not an object");
        else this.#frames.push({ kind: "array", value: [] });
        return;
      case "keyValue":
        if (top?.kind === "object") {
          if (top.value.has(token.value))
            fail(`duplicate field ${JSON.stringify(token.value)}`);
        }
        if (
          top?.kind === "record" ||
          top?.kind === "rule" ||
          top?.kind === "object"
        )
          top.key = token.value;
        return;
      case "endObject":
      case "endArray": {
        this.#frames.pop();
        if (top?.kind === "record") this.#endRecord(top);
        else if (top?.kind === "rule") this.#endRule(top.fields);
        else if (top?.kind === "object" || top?.kind === "array")
          this.#value(top.value);
        return;
      }
      case "stringValue":
        this.#value(token.value);
        return;
      case "numberValue":
        this.#value(new JsonNumber(token.value));
        return;
      case "trueValue":
      case "falseValue":
        this.#value(token.value);
        return;
      case "nullValue":
        this.#value(null);
        return;
      default:
        return;
    }
  }

  /** A completed value inside the innermost open container. */
  #value(value: JsonValue): void {
    const top = this.#frames.at(-1);
    if (top === undefined) return fail("a record is not an object");
    switch (top.kind) {
      case "record": {
        const key = top.key;
        top.key = undefined;
        if (key !== "path") fail(`unknown record field ${JSON.stringify(key)}`);
        if (top.path !== undefined) fail("duplicate record field path");
        if (typeof value !== "string") fail("record path is not text");
        top.path = value as string;
        return;
      }
      case "rules":
        return fail("a rule is not an object");
      case "rule": {
        const key = top.key;
        top.key = undefined;
        this.#ruleField(top.fields, key, value);
        return;
      }
      case "patterns":
        this.#pattern(top.rule, value);
        return;
      case "object":
        top.value.set(top.key!, value);
        top.key = undefined;
        return;
      case "array":
        top.value.push(value);
        return;
    }
  }

  #ruleField(
    fields: RuleFields,
    key: string | undefined,
    value: JsonValue,
  ): void {
    switch (key) {
      case "identifier":
        if (fields.identifier !== undefined)
          fail("duplicate rule field identifier");
        if (typeof value !== "string" || !IDENTIFIER.test(value))
          fail("rule identifier is not an identifier");
        fields.identifier = value as string;
        return;
      case "meta":
        if (fields.meta !== undefined) fail("duplicate rule field meta");
        if (!Array.isArray(value)) fail("rule meta is not a list");
        fields.meta = (value as JsonValue[]).map(yaraXMeta);
        return;
      case "tags":
        if (fields.tags !== undefined) fail("duplicate rule field tags");
        if (
          !Array.isArray(value) ||
          !value.every((tag) => typeof tag === "string" && IDENTIFIER.test(tag))
        )
          fail("rule tags are not identifiers");
        fields.tags = value as string[];
        return;
      default:
        fail(`unknown rule field ${JSON.stringify(key)}`);
    }
  }

  #pattern(rule: RuleFields, value: JsonValue): void {
    const match = yaraXPattern(value);
    rule.count += 1;
    this.#stringMatches += 1;
    if (this.#listing.tryCharge(1)) rule.listed.push(match);
  }

  #endRule(fields: RuleFields): void {
    const { identifier, meta, tags } = fields;
    if (
      identifier === undefined ||
      meta === undefined ||
      tags === undefined ||
      !fields.strings
    )
      return fail("rule lacks identifier, meta, tags or strings");
    this.#matches.push({
      rule: identifier,
      tags,
      meta,
      string_match_count: fields.count,
      strings: fields.listed,
    });
  }

  #endRecord(record: Extract<Frame, { kind: "record" }>): void {
    if (record.path !== this.scannedPath)
      fail("record does not name the scanned file");
    if (!record.rules) fail("record has no rules");
    this.#records += 1;
  }
}

// yr (`cli/src/main.rs`, `cli/src/commands/mod.rs`, `cli/src/commands/scan.rs`)
// writes compiler diagnostics as rustc-style blocks: a header line
// `LEVEL[CODE]: TITLE` followed by indented ` --> FILE:LINE:COLUMN` and
// source snippet lines. It then ends a failed compile with
// `error: N error(s) found`, a rule file it cannot open with
// `error: can't open `FILE`: REASON`, and a file it cannot scan with
// `error: scanning "FILE": REASON`, where FILE is Rust's debug quoting. A
// scan error does not change yr's exit status, so `reportedErrors` must be
// checked even when yr exits 0.
const HEADER = /^(error|warning)(?:\[([A-Za-z0-9_]+)\])?: (.*)$/u;
const CONTINUATION = /^(?:\s|\d+\s*\||\.\.\.)/u;
const LOCATION = /^\s*--> (.+):(\d+):(\d+)$/u;
const PRIMARY_LABEL = /^\s*\|[\s|_]*\^+ ?(.*)$/u;
const SUMMARY = /^\d+ error\(s\) found$/u;
const OPEN_FAILURE = /^(?:can't open|can not read) `(.+)`: (.+)$/u;

/** Classify one YARA-X compile error by its title (`lib/src/compiler/errors.rs`). */
export const yaraXCompileErrorKind = (title: string): YaraCompileErrorKind =>
  title.startsWith("syntax error")
    ? "syntax"
    : /^unknown (?:identifier|module|pattern|field or method) `/u.test(title)
      ? "undefined"
      : /^duplicate (?:rule|tag|pattern) `/u.test(title)
        ? "duplicate"
        : "other";

/** Rust's `{:?}` quoting of a path that is valid UTF-8. */
const rustDebugQuoted = (path: string): string =>
  `"${[...path]
    .map((char) => {
      switch (char) {
        case "\\":
          return "\\\\";
        case '"':
          return '\\"';
        case "\t":
          return "\\t";
        case "\r":
          return "\\r";
        case "\n":
          return "\\n";
        case "\0":
          return "\\0";
        default: {
          const code = char.codePointAt(0)!;
          return code < 0x20 || code === 0x7f
            ? `\\u{${code.toString(16)}}`
            : char;
        }
      }
    })
    .join("")}"`;

/** yr's stderr, with every error it reported kept whole. */
export interface YaraXDiagnostics extends YaraDiagnostics {
  /** Every error-level block; a scan that reports any did not complete. */
  readonly reportedErrors: readonly string[];
}

/**
 * Read yr stderr by diagnostic block. Compile errors name the rule file yr
 * read, without the namespace prefix it was given.
 */
export const parseYaraXDiagnostics = (
  stderr: string,
  scannedPath: string,
): YaraXDiagnostics => {
  const scanError = `scanning ${rustDebugQuoted(scannedPath)}: `;
  const warnings: string[] = [];
  const compileErrors: YaraCompileError[] = [];
  const scanErrors: YaraDiagnostics["scanErrors"][number][] = [];
  const unrecognized: string[] = [];
  const reportedErrors: string[] = [];
  const blocks: string[][] = [];
  for (const raw of stderr.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") continue;
    const current = blocks.at(-1);
    if (HEADER.test(line)) blocks.push([line]);
    else if (current !== undefined && CONTINUATION.test(line))
      current.push(line);
    else unrecognized.push(line);
  }
  for (const block of blocks) {
    const text = block.join("\n");
    const [, level, code, title] = HEADER.exec(block[0]!)!;
    if (level === "warning") {
      warnings.push(text);
      continue;
    }
    reportedErrors.push(text);
    if (code !== undefined) {
      const location = block
        .map((line) => LOCATION.exec(line))
        .find((match) => match !== null);
      const label = block
        .slice(1)
        .map((line) => PRIMARY_LABEL.exec(line)?.[1])
        .find((match) => match !== undefined && match !== "");
      compileErrors.push({
        kind: yaraXCompileErrorKind(title!),
        source: location?.[1] ?? null,
        line: location === undefined ? null : Number(location[2]),
        rule: null,
        message: label === undefined ? title! : `${title!}: ${label}`,
      });
      continue;
    }
    if (block.length === 1 && SUMMARY.test(title!)) continue;
    const opened = block.length === 1 ? OPEN_FAILURE.exec(title!) : null;
    if (opened !== null) {
      compileErrors.push({
        kind: "unreadable_file",
        source: opened[1]!,
        line: null,
        rule: null,
        message: opened[2]!,
      });
      continue;
    }
    if (
      block.length === 1 &&
      title!.startsWith(scanError) &&
      title!.length > scanError.length
    ) {
      scanErrors.push({
        path: scannedPath,
        reason: title!.slice(scanError.length),
      });
      continue;
    }
    appendAll(unrecognized, block);
  }
  return { warnings, compileErrors, scanErrors, unrecognized, reportedErrors };
};
