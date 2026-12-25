import type {
  JavaScriptSemanticAnalysisState,
  JavaScriptSemanticObservations,
} from "./javascriptSemanticState.js";

const consumerMemos: WeakMap<JavaScriptSemanticAnalysisState, unknown>[] = [];

/**
 * Declare a per-state memo of query results. Every memo keyed by the state
 * is declared here, so a new consumer or index step starts without it. Index
 * facts are not memos and must not be declared through this owner.
 */
export const semanticConsumerMemo = <Value>(): WeakMap<
  JavaScriptSemanticAnalysisState,
  Value
> => {
  const memo = new WeakMap<JavaScriptSemanticAnalysisState, Value>();
  consumerMemos.push(memo);
  return memo;
};

const resetSemanticConsumerMemos = (
  state: JavaScriptSemanticAnalysisState,
): void => {
  for (const memo of consumerMemos) memo.delete(state);
};

export const createSemanticObservations = (
  seed?: JavaScriptSemanticObservations,
): JavaScriptSemanticObservations => ({
  valueResourceLimits: new Set(seed?.valueResourceLimits),
  getterResourceLimits: new Set(seed?.getterResourceLimits),
  returnedReferenceWidenings: new Set(seed?.returnedReferenceWidenings),
});

const isIndexStepActive = (state: JavaScriptSemanticAnalysisState): boolean =>
  state.observations === state.indexObservations;

export function* semanticIndexStep<Value>(
  state: JavaScriptSemanticAnalysisState,
  steps: Generator<void, Value>,
): Generator<void, Value> {
  if (isIndexStepActive(state)) return yield* steps;
  const consumer = state.observations;
  resetSemanticConsumerMemos(state);
  state.observations = state.indexObservations;
  try {
    return yield* steps;
  } finally {
    state.observations = consumer;
    const index = state.indexObservations;
    for (const limit of index.valueResourceLimits)
      consumer.valueResourceLimits.add(limit);
    for (const limit of index.getterResourceLimits)
      consumer.getterResourceLimits.add(limit);
    for (const site of index.returnedReferenceWidenings)
      consumer.returnedReferenceWidenings.add(site);
  }
}

export const beginSemanticConsumer = (
  state: JavaScriptSemanticAnalysisState,
): void => {
  if (isIndexStepActive(state))
    throw new TypeError(
      "A semantic consumer cannot start during a lexical index step",
    );
  resetSemanticConsumerMemos(state);
  state.observations = createSemanticObservations(state.indexObservations);
};
