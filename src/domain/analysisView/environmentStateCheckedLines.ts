import type { StateRecordFacts } from "../environment/StateRecordChronology.js";
import { appendToMapList } from "../appendToMapList.js";
import {
  compareUnicodeCodePoints as compare,
  compositeKey,
} from "../unicodeCodePointOrder.js";
import {
  iterateUrlQueryParameters,
  parseUrlQueryParameterNames,
  singleQueryValues,
} from "../recordedTransportUrl.js";
import {
  allLines,
  pathSegmentMatches,
  isParam,
  listsAll,
  segmentsOf,
  type StateToolFacts,
  type StateView,
} from "./environmentStateRules.js";
import { pagesOnly } from "./environmentStatePaging.js";

export const queryValuesKey = (values: ReadonlyMap<string, string>): string =>
  compositeKey([...values].sort(([left], [right]) => compare(left, right)));

export const queryKey = (
  query: string | null | undefined,
): string | undefined => {
  const values = singleQueryValues(query ?? undefined);
  return values === undefined ? undefined : queryValuesKey(values);
};

interface CheckedLine {
  readonly ordinal: number;
  readonly segments: readonly string[];
  readonly query: string | undefined;
}

export interface CheckedLines {
  readonly params: ReadonlySet<number>;
  readonly byQuery: ReadonlyMap<string, readonly CheckedLine[]>;
  readonly unfiltered: readonly CheckedLine[];
  readonly query?: {
    readonly roles: ReadonlySet<string>;
    readonly lines: readonly CheckedLine[];
  };
}

export interface ServedLine {
  readonly ordinal: number;
  readonly collection: string;
  readonly named: boolean;
  readonly queried?: boolean;
}

type LineMatch = Pick<ServedLine, "ordinal" | "collection">;

const lineOf = (record: StateRecordFacts): CheckedLine => ({
  ordinal: record.ordinal,
  segments: segmentsOf(record.path),
  query: record.query,
});

const queryLines = (
  view: StateView,
  tool: StateToolFacts,
  byOrdinal: ReadonlyMap<number, StateRecordFacts>,
): CheckedLines["query"] => {
  if (view.shape !== "list" || view.query === undefined) return undefined;
  const answered = new Set([...view.query.record_ordinals, ...allLines(view)]);
  return {
    roles: new Set(Object.keys(view.query.parameters)),
    lines: tool.record_ordinals.flatMap((ordinal) => {
      const record = byOrdinal.get(ordinal);
      return record === undefined || !answered.has(ordinal)
        ? []
        : [lineOf(record)];
    }),
  };
};

export const checkedLines = (input: {
  readonly tools: readonly StateToolFacts[];
  readonly records: readonly StateRecordFacts[];
  readonly views: ReadonlyMap<string, StateView>;
}): Map<string, CheckedLines> => {
  const byOrdinal = new Map(
    input.records.map((record) => [record.ordinal, record]),
  );
  const tools = new Map(input.tools.map((tool) => [tool.name, tool]));
  const byView = new Map<string, CheckedLines>();
  for (const view of input.views.values()) {
    const tool = tools.get(view.tool);
    if (view.shape === "recorded" || view.shape === "item" || !tool) continue;
    const checked = new Set(view.checked_record_ordinals);
    const byQuery = new Map<string, CheckedLine[]>();
    const unfiltered: CheckedLine[] = [];
    for (const ordinal of tool.record_ordinals) {
      const record = byOrdinal.get(ordinal);
      const key = record === undefined ? undefined : queryKey(record.query);
      if (!checked.has(ordinal) || key === undefined) continue;
      const line = lineOf(record!);
      appendToMapList(byQuery, key, line);
      if (
        view.shape === "list" &&
        listsAll(view, ordinal) &&
        pagesOnly(record!.query)
      )
        unfiltered.push(line);
    }
    const params = new Set(
      segmentsOf(tool.path_template).flatMap((segment, index) =>
        isParam(segment) ? [index] : [],
      ),
    );
    const query = queryLines(view, tool, byOrdinal);
    byView.set(view.tool, {
      params,
      byQuery,
      unfiltered,
      ...(query === undefined ? {} : { query }),
    });
  }
  return byView;
};

export const servedLine = (
  lines: CheckedLines | undefined,
  record: StateRecordFacts,
): ServedLine | undefined => {
  const key = queryKey(record.query);
  if (lines === undefined || key === undefined) return undefined;
  const names = [...parseUrlQueryParameterNames(record.query ?? "")];
  const named = bestLine(lines, lines.byQuery.get(key) ?? [], record);
  if (named !== undefined) return { ...named, named: true };
  const unfiltered =
    names.length === 0 ? bestLine(lines, lines.unfiltered, record) : undefined;
  if (unfiltered !== undefined) return { ...unfiltered, named: false };
  if (lines.query === undefined) return undefined;
  const { roles } = lines.query;
  if (!names.every((name) => roles.has(name))) return undefined;
  const line = bestLine(lines, lines.query.lines, record);
  return line === undefined
    ? undefined
    : { ...line, named: false, queried: names.length > 0 };
};

const queryMatches = (
  read: ReadonlyMap<string, string>,
  query: string | undefined,
): number => {
  const matched = new Set<string>();
  for (const [name, value] of iterateUrlQueryParameters(query ?? "", read))
    if (read.get(name) === value) matched.add(name);
  return matched.size;
};

const bestLine = (
  lines: CheckedLines,
  candidates: readonly CheckedLine[],
  record: StateRecordFacts,
): LineMatch | undefined => {
  const read = segmentsOf(record.path);
  const values = new Map(iterateUrlQueryParameters(record.query ?? ""));
  let best: { line: LineMatch; verbatim: number; query: number } | undefined;
  for (const { ordinal, segments, query } of candidates) {
    if (segments.length !== read.length) continue;
    let verbatim = 0;
    const matches = segments.every((segment, index) => {
      if (segment === read[index]) {
        if (lines.params.has(index)) verbatim += 1;
        return true;
      }
      return (
        lines.params.has(index) &&
        read[index] !== undefined &&
        pathSegmentMatches(segment, read[index])
      );
    });
    if (!matches) continue;
    const matched = queryMatches(values, query);
    if (
      best === undefined ||
      verbatim > best.verbatim ||
      (verbatim === best.verbatim && matched > best.query)
    )
      best = {
        line: { ordinal, collection: `/${segments.join("/")}` },
        verbatim,
        query: matched,
      };
  }
  return best?.line;
};
