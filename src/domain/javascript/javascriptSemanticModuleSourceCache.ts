import type * as t from "@babel/types";
import { semanticConsumerMemo } from "./javascriptSemanticConsumer.js";
import type { JavaScriptSemanticAnalysisState } from "./javascriptSemanticState.js";
import type { JavaScriptSemanticResourceLimit } from "./javascriptSemanticValueTypes.js";

export interface CachedSemanticModuleSourceMatch<Match> {
  readonly match: Match;
  readonly limits: readonly JavaScriptSemanticResourceLimit[];
}

type QueriesByRead<Match> = Map<
  t.Node | undefined,
  Map<string, CachedSemanticModuleSourceMatch<Match>>
>;

const matchesByState =
  semanticConsumerMemo<WeakMap<t.Node, QueriesByRead<unknown>>>();

export const semanticModuleSourceQueries = <Match>(
  state: JavaScriptSemanticAnalysisState,
  node: t.Node,
): QueriesByRead<Match> => {
  let byNode = matchesByState.get(state);
  if (byNode === undefined) {
    byNode = new WeakMap();
    matchesByState.set(state, byNode);
  }
  let queries = byNode.get(node);
  if (queries === undefined) {
    queries = new Map();
    byNode.set(node, queries);
  }
  return queries as QueriesByRead<Match>;
};

export const clearSemanticModuleSourceQueries = (
  state: JavaScriptSemanticAnalysisState,
): void => {
  matchesByState.delete(state);
};
