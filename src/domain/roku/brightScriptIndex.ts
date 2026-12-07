import {
  ROKU_CALLS_PER_FUNCTION_CAP,
  ROKU_NETWORK_OBJECTS,
  type RokuPackage,
} from "./rokuPackage.js";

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
 * Characters read for one call's arguments. Only short string literals are
 * used from them, and the window keeps a line of many unclosed calls linear.
 */
const ARGUMENT_WINDOW = 512;

/** Top-level comma-separated arguments of the call whose `(` is at `open`. */
const callArguments = (code: string, open: number): string[] => {
  const args: string[] = [];
  let depth = 0;
  let inString = false;
  let start = open + 1;
  const end = Math.min(code.length, open + 1 + ARGUMENT_WINDOW);
  for (let at = open + 1; at < end; at++) {
    const char = code[at]!;
    if (char === '"') inString = !inString;
    if (inString) continue;
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) {
        args.push(code.slice(start, at).trim());
        return args;
      }
      depth--;
    } else if (char === "," && depth === 0) {
      args.push(code.slice(start, at).trim());
      start = at + 1;
    }
  }
  // An argument list that does not close on its line, within the window,
  // is unknown.
  return [];
};

/** The text of a plain string literal argument, or null for any expression. */
const literal = (argument: string | undefined): string | null => {
  const match = /^"((?:[^"]|"")*)"$/u.exec(argument ?? "");
  const value = match?.[1]?.replaceAll('""', '"');
  return value === undefined || value === "" ? null : value;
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
): SourceFile => {
  const functions: IndexedFunction[] = [];
  const observeField: SourceFile["observe_field"] = [];
  const networkUses: SourceFile["network_uses"] = [];
  let current:
    | { fn: IndexedFunction; depth: number; seen: Set<string> }
    | undefined;
  const lines = text.replace(/^﻿/u, "").split(/\r\n|\r|\n/u);
  for (const [index, raw] of lines.entries()) {
    const lineNumber = index + 1;
    const { code, masked } = splitCode(raw);
    if (masked.trim() === "") continue;
    let scanFrom = 0;
    const named = NAMED_START.exec(masked);
    if (named !== null) {
      current = {
        fn: {
          name: named[2]!,
          kind: named[1]!.toLowerCase() === "sub" ? "sub" : "function",
          line: lineNumber,
          end_line: null,
          calls: [],
          calls_omitted: 0,
        },
        depth: 1,
        seen: new Set(),
      };
      functions.push(current.fn);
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
        if (current.fn.calls.length < ROKU_CALLS_PER_FUNCTION_CAP)
          current.fn.calls.push(name);
        else current.fn.calls_omitted++;
      }
    }
    for (const match of masked.matchAll(OBSERVE)) {
      const args = callArguments(code, match.index + match[0].length - 1);
      observeField.push({
        line: lineNumber,
        field: literal(args[0]),
        handler: literal(args[1]),
      });
    }
    for (const match of masked.matchAll(CREATE_OBJECT)) {
      const args = callArguments(code, match.index + match[0].length - 1);
      const object = NETWORK_BY_NAME.get(literal(args[0])?.toLowerCase() ?? "");
      if (object !== undefined) networkUses.push({ line: lineNumber, object });
    }
    if (current !== undefined) {
      current.depth -= [...body.matchAll(END)].length;
      if (current.depth <= 0) {
        current.fn.end_line = lineNumber;
        current = undefined;
      }
    }
  }
  return {
    path,
    bytes,
    functions,
    observe_field: observeField,
    network_uses: networkUses,
  };
};
