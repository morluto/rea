import { countValues } from "../valueCounts.js";
import { xmlAttributeQuoteRanges } from "../xmlDocument.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import {
  isBookkeepingName,
  isUuid,
  isVolatileValue,
} from "./appTaskDraftNoise.js";
import { textOpensXml, type FileNote } from "./appTaskDraftFileNotes.js";

const MAX_GUARD_LINES = 2;
const NEIGHBOURHOOD = 6;
const MAX_GUARD_TEXT = 2000;

const markerOf = (line: string): string | undefined =>
  /^\s*(?<marker>\[[ xX*>]?\]|[-*+•]|\d+[.)])\s/u.exec(line)?.groups?.marker;

const isCommand = (line: string) => /^\s*\\[\p{L}_]+\b/u.test(line);

const isMarkup = (line: string) =>
  isCommand(line) ||
  !/[\p{L}\d]/u.test(
    line.replaceAll(/<[^>]*>/gu, "").replace(/^\s*[^\s:]+:\s*$/u, ""),
  );

const keywordOf = (line: string): string | undefined =>
  /^\s*(?<keyword>[A-Za-z_][\w.-]*)(?:\s*[:=]|\s+")/u.exec(line)?.groups
    ?.keyword;

const kindOf = (lines: readonly string[], index: number) => {
  const line = lines[index] ?? "";
  const marker = markerOf(line);
  const opener = lines[index - 1];
  const keyword = keywordOf(line);
  return marker !== undefined
    ? `marker\u0000${marker}`
    : opener !== undefined && isCommand(opener)
      ? `opens\u0000${opener.trim()}`
      : keyword === undefined
        ? undefined
        : `keyword\u0000${keyword}`;
};

export const lineGuards = (
  file: string,
  before: readonly string[],
  after: readonly string[],
): DesktopTaskCheckInput[] => {
  const [seed, end] = [countValues(before), countValues(after)];
  const at = after.findIndex((line) => !seed.has(line));
  if (at < 0) return [];
  const kind = kindOf(after, at);
  const siblings: number[] = [];
  const near: number[] = [];
  const preferred = kind === undefined ? near : siblings;
  const radius =
    kind === undefined ? NEIGHBOURHOOD : Math.max(at, after.length - 1 - at);
  search: for (let distance = 1; distance <= radius; distance += 1) {
    for (const index of [at - distance, at + distance]) {
      const line = after[index];
      if (
        line === undefined ||
        seed.get(line) !== 1 ||
        end.get(line) !== 1 ||
        line.length > MAX_GUARD_TEXT ||
        !/[\p{L}\d]/u.test(line) ||
        isMarkup(line)
      )
        continue;
      if (kind !== undefined && kindOf(after, index) === kind)
        siblings.push(index);
      else if (distance <= NEIGHBOURHOOD && near.length < MAX_GUARD_LINES)
        near.push(index);
      // generation-cap: suggested line guards
      if (preferred.length === MAX_GUARD_LINES) break search;
    }
  }
  const lines = (siblings.length > 0 ? siblings : near)
    .toSorted((left, right) => left - right)
    .map((index) => after[index]!);
  return lines.length === 0 ? [] : [{ kind: "lines_present", file, lines }];
};

const TOKEN = /[\p{L}\d_-]+/gu;

const volatileAt = (
  line: string,
  xmlQuotes: ReadonlySet<number>,
  enclosingQuote: string | undefined,
): number => {
  let end = 0;
  let quote = enclosingQuote;
  let xmlAttribute = enclosingQuote !== undefined;
  let previous: string | undefined;
  let previousOutside = false;
  for (const { 0: token, index } of line.matchAll(TOKEN)) {
    const gap = line.slice(end, index);
    const key =
      quote === undefined && previousOutside && /^\s*=\s*["']?$/u.test(gap)
        ? previous
        : undefined;
    for (let at = 0; at < gap.length; at += 1) {
      const character = gap[at];
      if (character === "\\" && quote !== undefined && !xmlAttribute) {
        at += 1;
      } else if (character === quote) {
        quote = undefined;
        xmlAttribute = false;
      } else if (
        quote === undefined &&
        (character === '"' ||
          (character === "'" && /[\s=]/u.test(line[end + at - 1] ?? " ")))
      ) {
        quote = character;
        xmlAttribute = xmlQuotes.has(end + at);
      }
    }
    if (
      xmlAttribute &&
      ((isVolatileValue(token, key !== undefined && isBookkeepingName(key)) &&
        !isUuid(token)) ||
        (key !== undefined &&
          /^(?:[^:]+:)?id$/iu.test(key) &&
          /^\p{L}+_\d{6,}$/u.test(token)))
    )
      return index;
    previous = token;
    previousOutside = quote === undefined;
    end = index + token.length;
  }
  return -1;
};

const classifyAddedLines = (
  after: readonly string[],
  added: readonly string[],
) => {
  const isXml = textOpensXml(after);
  const source = isXml ? after.join("\n") : "";
  const parsed = isXml ? xmlAttributeQuoteRanges(source) : undefined;
  const ranges =
    parsed === undefined ? [] : parsed.ok ? parsed.value : parsed.error.ranges;
  const examined = parsed?.ok === false ? parsed.error.examined : source.length;
  const addedSet = new Set(added);
  const volatileOffsets = new Map<string, number>();
  const unexamined = new Set<string>();
  let lineStart = 0;
  let nextRange = 0;
  for (const line of after) {
    const quoteStarts = new Set<number>();
    const lineEnd = lineStart + line.length;
    while (nextRange < ranges.length && ranges[nextRange]!.end < lineStart)
      nextRange += 1;
    let enclosingQuote: string | undefined;
    for (let index = nextRange; index < ranges.length; index += 1) {
      const range = ranges[index]!;
      if (range.start >= lineEnd) break;
      if (range.start < lineStart) enclosingQuote = source[range.start];
      else quoteStarts.add(range.start - lineStart);
    }
    if (addedSet.has(line)) {
      if (parsed?.ok === false && lineEnd > examined) {
        unexamined.add(line);
        lineStart = lineEnd + 1;
        continue;
      }
      const at = volatileAt(line, quoteStarts, enclosingQuote);
      if (at >= 0 && at < (volatileOffsets.get(line) ?? Infinity))
        volatileOffsets.set(line, at);
    }
    lineStart = lineEnd + 1;
  }
  return { volatileOffsets, unexamined };
};

export const addedLineChecks = (
  file: string,
  lines: {
    readonly before: readonly string[];
    readonly after: readonly string[];
  },
  {
    added,
    counted,
  }: { readonly added: readonly string[]; readonly counted: boolean },
): {
  readonly wholeLines: readonly string[];
  readonly checks: DesktopTaskCheckInput[];
  readonly notes: FileNote[];
} => {
  const holding = (all: readonly string[], text: string) =>
    all.filter((line) => line.includes(text)).length;
  const { volatileOffsets, unexamined } = classifyAddedLines(
    lines.after,
    added,
  );
  const whole: string[] = [];
  const prefixes = new Set<string>();
  let unnamed = 0;
  for (const line of added.filter((value) => !unexamined.has(value))) {
    const at = volatileOffsets.get(line) ?? -1;
    if (at < 0) {
      whole.push(line);
      continue;
    }
    if (!counted) continue;
    const prefix = line.slice(0, at).trimStart();
    const equals = holding(lines.after, prefix);
    if (
      prefix.trim().length >= 3 &&
      /\p{L}/u.test(prefix) &&
      equals !== holding(lines.before, prefix)
    )
      prefixes.add(prefix);
    else unnamed += 1;
  }
  return {
    wholeLines: whole,
    checks: [...prefixes].map((contains) => ({
      kind: "line_count",
      file,
      contains,
      equals: holding(lines.after, contains),
    })),
    notes: [
      ...(unexamined.size === 0
        ? []
        : [
            {
              code: "read_as_text" as const,
              file,
              message: `REA could not locate XML attributes in ${String(unexamined.size)} added line(s) of ~/${file}, so no checks are suggested for them; inspect the changed text and add checks manually.`,
            },
          ]),
      ...(unnamed === 0
        ? []
        : [
            {
              code: "volatile_lines" as const,
              file,
              message: `${String(unnamed)} line(s) ~/${file} gained hold a value the app generates, an id or a time, and no text before it tells them apart, so no check of them is suggested: check what the line says with line_count and contains.`,
            },
          ]),
    ],
  };
};
