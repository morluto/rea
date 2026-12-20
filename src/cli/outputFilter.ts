import { appendAll } from "../domain/appendAll.js";
import { err, ok, type Result } from "../domain/result.js";

export type OutputFilterSegment =
  | { readonly key: string }
  | { readonly index: number }
  | { readonly start: number; readonly end: number };

export type OutputFilterPath = readonly OutputFilterSegment[];

export interface OutputFilterSelection {
  readonly literal: OutputFilterPath;
  readonly afterSeparator?: OutputFilterPath;
}

export interface OutputFilterError {
  readonly kind:
    | "unclosed_slice"
    | "unexpected_slice_close"
    | "extra_slice_bounds"
    | "invalid_slice_bound"
    | "invalid_array_index";
}

const splitPaths = (expression: string) => {
  const paths: string[] = [];
  let current = "";
  let inSlice = false;
  let unexpectedClose = false;
  for (const character of expression) {
    if (character === "[") inSlice = true;
    else if (character === "]") {
      unexpectedClose ||= !inSlice;
      inSlice = false;
    }
    if (character === "," && !inSlice) {
      paths.push(current);
      current = "";
    } else current += character;
  }
  if (current !== "") paths.push(current);
  return { paths, unexpectedClose };
};

const keySegments = (text: string): OutputFilterSegment[] =>
  text
    .split(".")
    .filter((key) => key !== "")
    .map((key) => ({ key }));

const parsePath = (
  text: string,
): Result<OutputFilterSegment[], OutputFilterError> => {
  const segments: OutputFilterSegment[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    const open = remaining.indexOf("[");
    if (open === -1) {
      appendAll(segments, keySegments(remaining));
      break;
    }
    const close = remaining.indexOf("]", open);
    if (close === -1) return err({ kind: "unclosed_slice" });
    appendAll(segments, keySegments(remaining.slice(0, open)));
    const bounds = remaining.slice(open + 1, close).split(",");
    if (bounds.length > 2) return err({ kind: "extra_slice_bounds" });
    const [rawStart = "", rawEnd] = bounds;
    const decimalBound = (value: string): number | undefined =>
      /^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/u.test(value.trim())
        ? Number(value.trim())
        : undefined;
    const start = rawStart.trim() === "" ? 0 : decimalBound(rawStart);
    const end =
      rawEnd === undefined || rawEnd.trim() === ""
        ? Infinity
        : decimalBound(rawEnd);
    const legacyStart =
      rawStart.startsWith("[") && !Number.isNaN(Number(rawStart.slice(1)));
    const invalidStart = start === undefined && !legacyStart;
    const invalidEnd =
      rawEnd !== undefined && rawEnd.trim() !== "" && end === undefined;
    if (invalidStart || invalidEnd) return err({ kind: "invalid_slice_bound" });
    const isIndex = bounds.length === 1 && rawStart.trim() !== "";
    if (
      isIndex &&
      !legacyStart &&
      (!Number.isFinite(start) || /\.0*[1-9]/u.test(rawStart))
    )
      return err({ kind: "invalid_array_index" });
    segments.push(
      isIndex
        ? { index: start ?? Number.NaN }
        : {
            start: start ?? Number.NaN,
            end:
              rawEnd === undefined || rawEnd.trim() === ""
                ? Infinity
                : (end ?? Number.NaN),
          },
    );
    remaining = remaining.slice(close + 1);
    if (remaining.startsWith(".")) remaining = remaining.slice(1);
  }
  return ok(segments);
};

export const parseOutputFilter = (
  expression: string,
): Result<OutputFilterSelection[], OutputFilterError> => {
  const { paths: texts, unexpectedClose } = splitPaths(expression);
  const selections: OutputFilterSelection[] = [];
  for (const [index, text] of texts.entries()) {
    const path = parsePath(text);
    if (!path.ok) return path;
    const literal = path.value;
    const first = literal[0];
    if (
      index > 0 &&
      /^[ \t]/u.test(text) &&
      first !== undefined &&
      "key" in first
    ) {
      const key = first.key.replace(/^[ \t]+/u, "");
      const afterSeparator =
        key === "" ? literal.slice(1) : [{ key }, ...literal.slice(1)];
      if (afterSeparator.length > 0) {
        selections.push({ literal, afterSeparator });
        continue;
      }
    }
    selections.push({ literal });
  }
  return unexpectedClose
    ? err({ kind: "unexpected_slice_close" })
    : ok(selections);
};

const hasRootKey = (value: unknown, key: string): boolean =>
  Array.isArray(value)
    ? value.some((item) => hasRootKey(item, key))
    : typeof value === "object" && value !== null && Object.hasOwn(value, key);

export const resolveOutputFilter = (
  value: unknown,
  selections: readonly OutputFilterSelection[],
): OutputFilterPath[] =>
  selections.map(({ literal, afterSeparator }) => {
    const first = literal[0];
    return afterSeparator !== undefined &&
      first !== undefined &&
      "key" in first &&
      !hasRootKey(value, first.key)
      ? afterSeparator
      : literal;
  });
