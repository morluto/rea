import {
  ownMember,
  allLines,
  collectionPathOf,
  collectionMatch,
  segmentsOf,
  type SuppliedSegment,
  type StateListView,
} from "../../domain/analysisView/environmentStateRules.js";
import { pagesOnly } from "../../domain/analysisView/environmentStatePaging.js";
import {
  selectReplayExchange,
  selectsRecordedLine,
  type ObservedQuery,
  type ReplayArguments,
  type ReplaySelection,
} from "./environmentReplay.js";
import type {
  EnvironmentManifestTool,
  EnvironmentSource,
  RecordedExchange,
} from "./environmentSource.js";
import { environmentToolArguments } from "./environmentTools.js";

/** A call's path segments: template literals and supplied values, or undefined when a path argument is missing. */
export const callSegments = (
  tool: EnvironmentManifestTool,
  args: ReplayArguments,
): SuppliedSegment[] | undefined => {
  const names = environmentToolArguments(tool).path;
  const params = new Map(tool.params.map((param) => [param.index, param]));
  const segments: SuppliedSegment[] = [];
  // Use the collection's path parser so repeated separators remain meaningful.
  for (const [index, text] of segmentsOf(tool.path_template).entries()) {
    const param = params.get(index);
    if (param === undefined) {
      segments.push({ text, supplied: false });
      continue;
    }
    const value = ownMember(args, names.get(param.name) ?? param.name);
    if (typeof value !== "string") return undefined;
    segments.push({ text: value, supplied: true });
  }
  return segments;
};

/** The checked recorded line a list or document call names exactly, chosen among them as replay chooses; later or filtered recordings never qualify. */
export const checkedLine = (
  source: EnvironmentSource,
  tool: EnvironmentManifestTool,
  checked: readonly number[],
  args: ReplayArguments,
  observedQuery?: ObservedQuery,
): ReplaySelection | undefined => {
  const eligible = new Set<number>();
  for (const ordinal of checked) {
    const exchange = source.exchanges.get(ordinal);
    if (
      exchange !== undefined &&
      selectsRecordedLine(tool, exchange, args, observedQuery)
    )
      eligible.add(ordinal);
  }
  return selectReplayExchange(tool, source.exchanges, args, {
    observedQuery,
    eligibleOrdinals: eligible,
  });
};

/** A call's query arguments by parameter name. */
export const callQuery = (
  tool: EnvironmentManifestTool,
  args: ReplayArguments,
): Map<string, string> =>
  new Map(
    [...environmentToolArguments(tool).query].flatMap(
      ([name, argument]): [string, string][] => {
        const value = ownMember(args, argument);
        return value === undefined ? [] : [[name, String(value)]];
      },
    ),
  );

/** Choose a checked line from the named collection, preferring a paging-only line for unfiltered calls. */
export const fallbackListLine = (
  source: EnvironmentSource,
  tool: EnvironmentManifestTool,
  view: StateListView,
  args: ReplayArguments,
  observedQuery?: ObservedQuery,
): RecordedExchange | undefined => {
  const segments = callSegments(tool, args);
  if (segments === undefined) return undefined;
  const wholeLines = allLines(view);
  const selectLine = (ordinals: readonly number[], pagingOnly: boolean) => {
    const lines = new Map<number, RecordedExchange>();
    for (const ordinal of ordinals) {
      const exchange = source.exchanges.get(ordinal);
      if (
        exchange !== undefined &&
        (!pagingOnly || pagesOnly(exchange.query ?? undefined)) &&
        collectionMatch(collectionPathOf(exchange, false), segments) !==
          undefined
      )
        lines.set(ordinal, exchange);
    }
    return selectReplayExchange(tool, lines, args, { observedQuery })?.exchange;
  };
  const suppliedQuery = callQuery(tool, args);
  if (suppliedQuery.size === 0) {
    const unfiltered = selectLine(wholeLines, true);
    if (unfiltered !== undefined) return unfiltered;
  }
  const query = view.query;
  if (
    query === undefined ||
    [...suppliedQuery.keys()].some(
      (name) => !Object.hasOwn(query.parameters, name),
    )
  )
    return undefined;
  return selectLine([...query.record_ordinals, ...wholeLines], false);
};
