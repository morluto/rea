import { RokuReportBudget } from "./RokuReportBudget.js";
import { ROKU_NETWORK_OBJECTS, type RokuPackage } from "./rokuPackage.js";

type SourceFile = RokuPackage["source_files"][number];
type IndexedFunction = SourceFile["functions"][number];

/** Words followed by `(` that are statements or operators, not calls. */
const KEYWORDS = new Set([
  "and",
  "dim",
  "each",
  "else",
  "elseif",
  "end",
  "exit",
  "for",
  "function",
  "goto",
  "if",
  "in",
  "mod",
  "not",
  "or",
  "print",
  "return",
  "step",
  "stop",
  "sub",
  "then",
  "to",
  "while",
]);

const NAMED_START =
  /^\s*(?:(?:public|private|protected|override)\s+)*(function|sub)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/iu;
const ANONYMOUS_START = /(?<![\w.])(?:function|sub)\s*\(/giu;
const END = /(?<![\w.])end\s*(?:function|sub)(?![\w])/giu;
const CALL = /(?<![\w.@$%!#&])([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu;
const OBSERVE = /\.observeField(?:Scoped)?\s*\(/giu;
const REM = /^\s*rem(?:\s|$)/iu;
const REM_AT = /\s*rem(?:\s|$)/iuy;
const CREATE_OBJECT = /(?<![\w.])CreateObject\s*\(/giu;

/**
 * One source line with its comment removed, plus a copy whose string
 * contents are blanked so code patterns never match inside literals. Both
 * keep the original column positions.
 */
const remAt = (line: string, at: number): boolean => {
  REM_AT.lastIndex = at;
  return REM_AT.test(line);
};

const splitCode = (line: string): { code: string; masked: string } => {
  if (REM.test(line)) return { code: "", masked: "" };
  let masked = "";
  let inString = false;
  for (let at = 0; at < line.length; at++) {
    const char = line[at]!;
    if (char === '"') {
      inString = !inString;
      masked += char;
    } else if (!inString && char === "'") {
      return { code: line.slice(0, at), masked };
    } else if (!inString && char === ":" && remAt(line, at + 1)) {
      // `rem` after a statement separator starts a comment too.
      return { code: line.slice(0, at), masked };
    } else masked += inString ? " " : char;
  }
  return { code: line, masked };
};

/**
 * Where each observed call's `(` closes and where its first two top-level commas
 * are, found in one pass over the string-blanked line so a line of many
 * nested or unclosed calls stays linear.
 */
type CallShape = { close: number; commas: number[] };

const callShapes = (
  masked: string,
  relevant: ReadonlySet<number>,
): Map<number, CallShape> => {
  const shapes = new Map<number, CallShape>();
  if (relevant.size === 0) return shapes;
  const open: { at: number; retained: boolean; commas: number[] }[] = [];
  let inString = false;
  for (let at = 0; at < masked.length; at++) {
    const char = masked[at]!;
    if (char === '"') inString = !inString;
    if (inString) continue;
    if (char === "(" || char === "[" || char === "{")
      open.push({ at, retained: char === "(" && relevant.has(at), commas: [] });
    else if (char === ")" || char === "]" || char === "}") {
      const top = open.pop();
      if (top?.retained === true && char === ")")
        shapes.set(top.at, { close: at, commas: top.commas });
    } else if (char === ",") {
      const top = open.at(-1);
      if (top?.retained === true && top.commas.length < 2) top.commas.push(at);
    }
  }
  return shapes;
};

/**
 * A plain string literal that is the whole argument in `code[from, to)`, or
 * null for any other expression. It reads only the literal and the blanks
 * around it, so nested calls are never scanned twice.
 */
const literalArgument = (
  code: string,
  from: number,
  to: number,
): string | null => {
  let at = from;
  while (at < to && /\s/u.test(code[at]!)) at++;
  if (code[at] !== '"') return null;
  let value = "";
  for (at++; at < to; at++) {
    if (code[at] !== '"') value += code[at];
    else if (code[at + 1] === '"' && at + 1 < to) {
      value += '"';
      at++;
    } else break;
  }
  if (at >= to) return null;
  for (at++; at < to; at++) if (!/\s/u.test(code[at]!)) return null;
  return value === "" ? null : value;
};

/**
 * The first two arguments of the call whose `(` is at `open`, as literals.
 * An argument list that does not close on its line is unknown.
 */
const callLiterals = (
  code: string,
  shapes: Map<number, CallShape>,
  open: number,
): [string | null, string | null] => {
  const shape = shapes.get(open);
  if (shape === undefined) return [null, null];
  const [first, second] = shape.commas;
  const firstEnd = first ?? shape.close;
  return [
    literalArgument(code, open + 1, firstEnd),
    first === undefined
      ? null
      : literalArgument(code, first + 1, second ?? shape.close),
  ];
};

const NETWORK_BY_NAME = new Map<string, (typeof ROKU_NETWORK_OBJECTS)[number]>(
  ROKU_NETWORK_OBJECTS.map((name) => [name.toLowerCase(), name]),
);

/**
 * A line-based index of one BrightScript file: named functions and subs with
 * their lines, the distinct names each one calls, observeField registrations
 * and network objects created from string literals. It reads text only and
 * resolves nothing, so calls are candidates, not a call graph.
 */
export const indexBrightScript = (
  path: string,
  text: string,
  bytes: number,
  budget = new RokuReportBudget(),
): SourceFile => {
  const functions: IndexedFunction[] = [];
  const observeField: SourceFile["observe_field"] = [];
  const networkUses: SourceFile["network_uses"] = [];
  const source = budget.retain<SourceFile>({
    path,
    bytes,
    functions,
    observe_field: observeField,
    network_uses: networkUses,
  });
  let current:
    | { fn: IndexedFunction; depth: number; seen: Set<string> }
    | undefined;
  const finishCurrent = (endLine: number | null): void => {
    if (current === undefined) return;
    current.fn.end_line = budget.replace(current.fn.end_line, endLine);
    current = undefined;
  };
  const lines = text.replace(/^﻿/u, "").split(/\r\n|\r|\n/u);
  for (const [index, raw] of lines.entries()) {
    const lineNumber = index + 1;
    const { code, masked } = splitCode(raw);
    if (masked.trim() === "") continue;
    let scanFrom = 0;
    const named = NAMED_START.exec(masked);
    if (named !== null) {
      finishCurrent(null);
      current = {
        fn: {
          name: named[2]!,
          kind: named[1]!.toLowerCase() === "sub" ? "sub" : "function",
          line: lineNumber,
          // Reserve the minimum encoded width until the function is finalized.
          end_line: 0,
          calls: [],
        },
        depth: 1,
        seen: new Set(),
      };
      budget.append(functions, current.fn);
      scanFrom = named[0].length;
    }
    const body = masked.slice(scanFrom);
    if (current !== undefined) {
      current.depth += [...body.matchAll(ANONYMOUS_START)].length;
      for (const match of body.matchAll(CALL)) {
        const name = match[1]!;
        const folded = name.toLowerCase();
        if (KEYWORDS.has(folded) || current.seen.has(folded)) continue;
        current.seen.add(folded);
        budget.append(current.fn.calls, name);
      }
    }
    const observes = [...masked.matchAll(OBSERVE)];
    const creates = [...masked.matchAll(CREATE_OBJECT)];
    const relevant = new Set(
      [...observes, ...creates].map(
        (match) => match.index + match[0].length - 1,
      ),
    );
    const shapes = callShapes(masked, relevant);
    for (const match of observes) {
      const [field, handler] = callLiterals(
        code,
        shapes,
        match.index + match[0].length - 1,
      );
      budget.append(observeField, { line: lineNumber, field, handler });
    }
    for (const match of creates) {
      const [name] = callLiterals(
        code,
        shapes,
        match.index + match[0].length - 1,
      );
      const object = NETWORK_BY_NAME.get(name?.toLowerCase() ?? "");
      if (object !== undefined)
        budget.append(networkUses, { line: lineNumber, object });
    }
    if (current !== undefined) {
      current.depth -= [...body.matchAll(END)].length;
      if (current.depth <= 0) finishCurrent(lineNumber);
    }
  }
  finishCurrent(null);
  return source;
};
