export type FixtureCorrectness = "passed" | "failed" | "not_assessed";

export interface AgentEvaluationGateResult {
  readonly expectedFirstTool?: string | null;
  readonly targetClarificationPassed?: boolean;
  readonly scenarioOutcomePassed?: boolean;
  readonly exitCode: number;
  readonly naturalUse: boolean;
  readonly correctFirstTool: boolean;
  readonly repeatedCallCount: number;
  readonly inputValidationFailureCount: number;
  readonly requiredToolSubsequenceMet: boolean;
  readonly inputTokens: number;
  readonly answerHeuristicsMet: boolean;
  readonly epistemicCuePresent: boolean;
  readonly factualCorrectness: FixtureCorrectness;
}

export const agentEvaluationPassed = (
  result: AgentEvaluationGateResult,
): boolean =>
  result.exitCode === 0 &&
  (result.expectedFirstTool === null
    ? !result.naturalUse
    : result.naturalUse) &&
  result.correctFirstTool &&
  result.repeatedCallCount === 0 &&
  result.inputValidationFailureCount === 0 &&
  result.requiredToolSubsequenceMet &&
  result.scenarioOutcomePassed !== false &&
  result.inputTokens > 0 &&
  (result.expectedFirstTool === null
    ? result.targetClarificationPassed === true
    : result.factualCorrectness === "passed" ||
      (result.factualCorrectness === "not_assessed" &&
        result.answerHeuristicsMet &&
        result.epistemicCuePresent));

export const assertAgentEvaluationReportPassed = (
  results: readonly (AgentEvaluationGateResult & { readonly id: string })[],
): void => {
  const rejected = results.filter((result) => !agentEvaluationPassed(result));
  if (rejected.length === 0) return;
  const exited = rejected.filter(({ exitCode }) => exitCode !== 0);
  const checked = rejected.filter(({ exitCode }) => exitCode === 0);
  throw new Error(
    [
      ...(exited.length === 0
        ? []
        : [
            `Agent client exited non-zero (exitCode and stderr are in the report): ${exited.map(({ id, exitCode }) => `${id} (exit ${String(exitCode)})`).join(", ")}`,
          ]),
      ...(checked.length === 0
        ? []
        : [
            `Agent routing/workflow/answer checks failed: ${checked.map(({ id }) => id).join(", ")}`,
          ]),
    ].join("; "),
  );
};

export const summarizeAgentEvaluation = (
  results: readonly (AgentEvaluationGateResult & {
    readonly cachedInputTokens: number;
  })[],
) => {
  const totals = {
    scenarios: results.length,
    naturalUse: 0,
    correctFirstTool: 0,
    repeatedCallCount: 0,
    inputValidationFailureCount: 0,
    requiredToolSubsequence: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    answerHeuristicsMet: 0,
    epistemicCuePresent: 0,
    factualScenariosPassed: 0,
    factualScenariosFailed: 0,
    factualScenariosNotAssessed: 0,
  };
  results.forEach((result) => {
    if (result.naturalUse) totals.naturalUse++;
    if (result.correctFirstTool) totals.correctFirstTool++;
    totals.repeatedCallCount += result.repeatedCallCount;
    totals.inputValidationFailureCount += result.inputValidationFailureCount;
    if (result.requiredToolSubsequenceMet) totals.requiredToolSubsequence++;
    totals.inputTokens += result.inputTokens;
    totals.cachedInputTokens += result.cachedInputTokens;
    if (result.answerHeuristicsMet) totals.answerHeuristicsMet++;
    if (result.epistemicCuePresent) totals.epistemicCuePresent++;
    if (result.factualCorrectness === "passed") totals.factualScenariosPassed++;
    if (result.factualCorrectness === "failed") totals.factualScenariosFailed++;
  });

  const { factualScenariosPassed: passed, factualScenariosFailed: failed } =
    totals;
  const assessed = passed + failed;
  const notAssessed = results.length - assessed;
  totals.factualScenariosNotAssessed = notAssessed;
  const status: FixtureCorrectness =
    failed > 0 ? "failed" : passed > 0 ? "passed" : "not_assessed";
  return {
    factualCorrectness: {
      status,
      scope: "configured_fixture_claims",
      counts: { assessed, passed, failed, notAssessed },
    },
    totals,
  };
};
