import { appendAll } from "../domain/appendAll.js";
import { err, ok, type Result } from "../domain/result.js";
import { isRecord, ownField } from "../kernel/isRecord.js";
import { setJsonProperty } from "../kernel/setJsonProperty.js";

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

const decimalBound = (value: string): number | undefined => {
  const token = value.trim();
  if (!/^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/u.test(token)) return undefined;
  const parsed = Number(token);
  const point = token.indexOf(".");
  if (point < 0 || !Number.isInteger(parsed)) return parsed;
  const whole = token.slice(0, point);
  return whole === "" || whole === "-" ? 0 : Number(whole);
};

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
    if (isIndex && (!Number.isFinite(start) || /\.0*[1-9]/u.test(rawStart)))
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

const hasRootKey = (value: unknown, key: string): boolean => {
  if (!Array.isArray(value))
    return isRecord(value) && Object.hasOwn(value, key);
  const pending: Iterator<unknown>[] = [value.values()];
  const seen = new Set<unknown[]>([value]);
  while (pending.length > 0) {
    const next = pending.at(-1)!.next();
    if (next.done) pending.pop();
    else if (Array.isArray(next.value)) {
      if (seen.has(next.value)) continue;
      seen.add(next.value);
      pending.push(next.value.values());
    } else if (isRecord(next.value) && Object.hasOwn(next.value, key))
      return true;
  }
  return false;
};

const sameFieldPath = (
  first: OutputFilterPath,
  path: OutputFilterPath,
): boolean =>
  path.length === first.length &&
  path.every((segment, index) => {
    const expected = first[index]!;
    return (
      "key" in segment && "key" in expected && segment.key === expected.key
    );
  });

export const resolveOutputFilter = (
  value: unknown,
  selections: readonly OutputFilterSelection[],
): OutputFilterPath[] => {
  const paths = selections.map(({ literal, afterSeparator }) => {
    const first = literal[0];
    return afterSeparator !== undefined &&
      first !== undefined &&
      "key" in first &&
      !hasRootKey(value, first.key)
      ? afterSeparator
      : literal;
  });
  const first = paths[0];
  if (paths.length < 2 || !first?.length) return paths;
  for (let index = 1; index < paths.length; index++) {
    if (!sameFieldPath(first, paths[index]!)) return paths;
  }
  return [first];
};

type FilterProjection = Result<unknown, string>;

interface RowFrame {
  source: unknown[];
  index: number;
  result?: unknown[];
}

export const mapArrayRows = (
  source: unknown[],
  project: (item: unknown) => FilterProjection,
  mode: "preserve" | "compact" = "preserve",
): FilterProjection => {
  const ancestors = new Set([source]);
  const frames: RowFrame[] = [{ source, index: 0 }];
  const store = (frame: RowFrame, value: unknown) => {
    if (mode === "compact") {
      if (value !== undefined) (frame.result ??= []).push(value);
    } else if (value !== frame.source[frame.index]) {
      frame.result ??= frame.source.slice();
      frame.result[frame.index] = value;
    }
    frame.index++;
  };
  while (true) {
    const frame = frames.at(-1)!;
    if (frame.index === frame.source.length) {
      const result =
        frame.result ?? (mode === "compact" ? undefined : frame.source);
      frames.pop();
      if (frames.length === 0) return ok(result);
      ancestors.delete(frame.source);
      store(frames.at(-1)!, result);
      continue;
    }
    const item: unknown = frame.source[frame.index];
    if (Array.isArray(item)) {
      if (ancestors.has(item)) return err("Cannot filter a circular array.");
      ancestors.add(item);
      frames.push({ source: item, index: 0 });
      continue;
    }
    const projected = project(item);
    if (!projected.ok) return projected;
    store(frame, projected.value);
  }
};

export const applyCliOutputFilter = (
  value: unknown,
  paths: readonly OutputFilterPath[],
): FilterProjection => {
  if (paths.length === 0) return ok(value);
  if (Array.isArray(value)) {
    if (paths.some((path) => path[0] !== undefined && !("key" in path[0])))
      return projectArraySlices(
        value,
        paths,
        new Set(
          paths.filter(([first]) => first !== undefined && "key" in first),
        ),
      );
    return mapArrayRows(value, (item) =>
      projectObjectPaths(item, paths, "root"),
    );
  }
  return projectObjectPaths(value, paths, "root");
};

const projectSingleField = (
  value: unknown,
  key: string,
  position: "root" | "nested",
): FilterProjection => {
  const selected =
    typeof value === "object" && value !== null
      ? ownField(value as Record<string, unknown>, key)
      : undefined;
  if (
    position === "root" &&
    (typeof selected !== "object" || selected === null)
  )
    return ok(selected);
  return ok(selected === undefined ? {} : { [key]: selected });
};

const projectObjectPaths = (
  value: unknown,
  paths: readonly OutputFilterPath[],
  position: "root" | "nested",
): FilterProjection => {
  const first = paths[0];
  if (
    paths.length === 1 &&
    first?.length === 1 &&
    first[0] !== undefined &&
    "key" in first[0]
  )
    return projectSingleField(value, first[0].key, position);
  if (typeof value !== "object" || value === null) return ok({});
  const byKey = new Map<string, "whole" | OutputFilterPath[]>();
  for (const path of paths) {
    const segment = path[0];
    if (segment === undefined || !("key" in segment)) continue;
    const { key } = segment;
    if (path.length === 1) {
      byKey.set(key, "whole");
      continue;
    }
    const siblings = byKey.get(key);
    if (siblings === "whole") continue;
    const tail = path.slice(1);
    if (siblings === undefined) byKey.set(key, [tail]);
    else siblings.push(tail);
  }
  const result: Record<string, unknown> = {};
  for (const key of [...byKey.keys()].sort()) {
    const child = ownField(value as Record<string, unknown>, key);
    if (child === undefined) continue;
    const siblings = byKey.get(key)!;
    if (siblings === "whole") {
      setJsonProperty(result, key, child);
      continue;
    }
    const projection = projectChildPaths(child, siblings);
    if (!projection.ok) return projection;
    if (projection.value !== undefined)
      setJsonProperty(result, key, projection.value);
  }
  return ok(result);
};

const projectChildPaths = (
  value: unknown,
  paths: readonly OutputFilterPath[],
): FilterProjection => {
  if (typeof value !== "object" || value === null) return ok(undefined);
  return Array.isArray(value) &&
    paths.some((path) => path[0] !== undefined && !("key" in path[0]))
    ? projectArraySlices(value, paths)
    : projectObjectPaths(value, paths, "nested");
};

interface FilterInterval {
  readonly start: number;
  readonly end: number;
  readonly tail: OutputFilterPath;
  readonly order: number;
}

const selectImplicitRows = (
  source: readonly unknown[],
  key: string,
  path: OutputFilterPath,
  select: (start: number, end: number, tail: OutputFilterPath) => void,
): void => {
  let runStart = 0;
  for (let index = 0; index < source.length; index++) {
    const item = source[index];
    if (hasRootKey(item, key)) continue;
    if (runStart < index) select(runStart, index, path);
    runStart = index + 1;
  }
  if (runStart < source.length) select(runStart, source.length, path);
};

const projectArraySlices = (
  source: readonly unknown[],
  paths: readonly OutputFilterPath[],
  rowPaths?: ReadonlySet<OutputFilterPath>,
): FilterProjection => {
  const intervals: FilterInterval[] = [];
  const select = (start: number, end: number, tail: OutputFilterPath): void => {
    if (start < end)
      intervals.push({ start, end, tail, order: intervals.length });
  };
  for (const path of paths) {
    const [segment, ...tail] = path;
    if (segment === undefined) continue;
    if ("key" in segment) {
      if (rowPaths?.has(path)) {
        selectImplicitRows(source, segment.key, path, select);
        continue;
      }
      if (!Object.hasOwn(source, segment.key)) continue;
      const index = Number(segment.key);
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= 0xffff_ffff ||
        String(index) !== segment.key
      )
        return err(
          `The --filter-output selection mixes array slices with the non-index property ${JSON.stringify(segment.key)}. These selections cannot share an array result.`,
        );
      select(index, index + 1, tail);
      continue;
    }
    if ("index" in segment) {
      const { index } = segment;
      const position = index < 0 ? source.length + index : index;
      if (position >= 0 && position < source.length)
        select(position, position + 1, tail);
      continue;
    }
    select(
      normalizeSliceIndex(segment.start, source.length),
      normalizeSliceIndex(segment.end, source.length),
      tail,
    );
  }
  intervals.sort((left, right) => left.start - right.start);
  return projectIntervals(source, intervals, rowPaths);
};

const projectMixedRows = (
  source: unknown[],
  paths: readonly OutputFilterPath[],
  rowPaths: ReadonlySet<OutputFilterPath>,
): FilterProjection => {
  if (paths.some((path) => !rowPaths.has(path)))
    return projectArraySlices(source, paths, rowPaths);
  return mapArrayRows(
    source,
    (row) => {
      if (!isRecord(row)) return ok(undefined);
      const matches = paths.some(
        ([first]) =>
          first !== undefined &&
          "key" in first &&
          Object.hasOwn(row, first.key),
      );
      return matches ? projectObjectPaths(row, paths, "nested") : ok(undefined);
    },
    "compact",
  );
};

const projectIntervals = (
  source: readonly unknown[],
  intervals: readonly FilterInterval[],
  rowPaths?: ReadonlySet<OutputFilterPath>,
): FilterProjection => {
  const result: unknown[] = [];
  let active: FilterInterval[] = [];
  let next = 0;
  let start = 0;
  while (next < intervals.length || active.length > 0) {
    if (active.length === 0) start = intervals[next]!.start;
    if (intervals[next]?.start === start) {
      while (intervals[next]?.start === start) active.push(intervals[next++]!);
      if (active.length > 1)
        active.sort((left, right) => left.order - right.order);
    }
    let end = intervals[next]?.start ?? source.length;
    const siblings: OutputFilterPath[] = [];
    for (const interval of active) {
      end = Math.min(end, interval.end);
      siblings.push(interval.tail);
    }
    const wholeRow = siblings.some((path) => path.length === 0);
    for (let index = start; index < end; index += 1) {
      const item = source[index];
      if (wholeRow) {
        result.push(item === undefined ? null : item);
        continue;
      }
      const projection =
        Array.isArray(item) &&
        rowPaths &&
        siblings.some((path) => rowPaths.has(path))
          ? projectMixedRows(item, siblings, rowPaths)
          : projectChildPaths(item, siblings);
      if (!projection.ok) return projection;
      result.push(projection.value ?? {});
    }
    active = active.filter((interval) => interval.end > end);
    start = end;
  }
  return ok(result);
};

const normalizeSliceIndex = (index: number, length: number): number => {
  const integer = Number.isNaN(index) ? 0 : Math.trunc(index);
  return integer < 0
    ? Math.max(length + integer, 0)
    : Math.min(integer, length);
};
