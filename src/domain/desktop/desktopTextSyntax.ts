import { isRecord } from "../../kernel/isRecord.js";
import { isStrictUtf8 } from "../strictUtf8.js";

export const DESKTOP_LINE_BREAK = String.raw`\r?\n`;
export const desktopLineBreak = new RegExp(DESKTOP_LINE_BREAK, "gu");

export const PYTHON_ECMASCRIPT_TRIM_CHARACTERS = String.raw`"\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"`;

export const KEYFILE_CONTROL_LINE = String.raw`^(?:[#;][\s\S]*)?$|^\[([^\]]+)\]$`;

export const KEYFILE_ENTRY_LINE = String.raw`^([^=]*)=[ \t]*([\s\S]*)$`;

type KeyfileLine =
  | { readonly kind: "skip" }
  | { readonly kind: "group"; readonly name: string }
  | { readonly kind: "entry"; readonly key: string; readonly value: string }
  | { readonly kind: "other" };

const keyfileControlLine = new RegExp(KEYFILE_CONTROL_LINE, "u");
const keyfileEntryLine = new RegExp(KEYFILE_ENTRY_LINE, "u");

const keyfileLine = (raw: string): KeyfileLine => {
  const control = keyfileControlLine.exec(raw.trim());
  if (control !== null) {
    const name = control[1];
    return name === undefined ? { kind: "skip" } : { kind: "group", name };
  }
  const entry = keyfileEntryLine.exec(raw);
  const key = entry?.[1]?.trim();
  const value = entry?.[2];
  return key === undefined || key === "" || value === undefined
    ? { kind: "other" }
    : { kind: "entry", key, value };
};

export function* keyfileLines(text: string): Generator<KeyfileLine> {
  let start = 0;
  for (const delimiter of text.matchAll(desktopLineBreak)) {
    yield keyfileLine(text.slice(start, delimiter.index));
    start = delimiter.index + delimiter[0].length;
  }
  yield keyfileLine(text.slice(start));
}

export const isKeyfile = (text: string): boolean => {
  let group = false;
  for (const { kind } of keyfileLines(text)) {
    if (kind === "other") return false;
    if (kind === "group") group = true;
  }
  return group;
};

export function* strictLfRows(
  text: string | Buffer,
  collapseHashComments = false,
): Generator<string | undefined> {
  if (typeof text === "string") {
    for (let start = 0; ;) {
      const end = text.indexOf("\n", start);
      yield text.slice(start, end === -1 ? text.length : end);
      if (end === -1) return;
      start = end + 1;
    }
  }
  for (let start = 0; start <= text.length;) {
    const end = text.indexOf(0x0a, start);
    const row = text.subarray(start, end === -1 ? text.length : end);
    if (collapseHashComments && row[0] === 0x23) yield "#";
    else yield isStrictUtf8(row) ? row.toString("utf8") : undefined;
    if (end === -1) break;
    start = end + 1;
  }
}

export const textViewLines = (view: unknown): readonly string[] => {
  if (!isRecord(view) || !Array.isArray(view.lines)) return [];
  const lines = view.lines;
  for (let index = 0; index < lines.length; index++)
    if (typeof lines[index] !== "string")
      return lines.filter((line): line is string => typeof line === "string");
  return lines;
};
