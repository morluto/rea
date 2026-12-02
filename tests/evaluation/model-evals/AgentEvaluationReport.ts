/** Factual outcome for configured fixtures, independent of routing heuristics. */
export type FixtureCorrectness = "passed" | "failed" | "not_assessed";

/** Measurements consumed by the evaluation runner's release gate. */
export interface AgentEvaluationGateResult {
  /** Explicit null requires a target clarification with no REA calls. */
  readonly expectedFirstTool?: string | null;
  readonly targetClarificationPassed?: boolean;
  /** A scenario-specific expected refusal or acquisition/cleanup outcome. */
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

/** Require configured facts to pass while preserving workflow and execution gates. */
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

/** Fail the runner after publishing a report with any rejected scenario. */
export const assertAgentEvaluationReportPassed = (
  results: readonly (AgentEvaluationGateResult & { readonly id: string })[],
): void => {
  const rejected = results.filter((result) => !agentEvaluationPassed(result));
  if (rejected.length === 0) return;
  // A client that exits non-zero usually fails the transcript checks too, so
  // its recorded code is named first instead of attributing the rejection to
  // the agent's routing, workflow, or answer.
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

/** Keep assessed fixture outcomes and scenarios without truth oracles distinct. */
export const summarizeFactualCorrectness = (
  results: readonly { readonly factualCorrectness: FixtureCorrectness }[],
) => {
  const passed = results.filter(
    ({ factualCorrectness }) => factualCorrectness === "passed",
  ).length;
  const failed = results.filter(
    ({ factualCorrectness }) => factualCorrectness === "failed",
  ).length;
  const status: FixtureCorrectness =
    failed > 0 ? "failed" : passed > 0 ? "passed" : "not_assessed";
  return {
    status,
    scope: "configured_fixture_claims",
    counts: {
      assessed: passed + failed,
      passed,
      failed,
      notAssessed: results.length - passed - failed,
    },
  };
};
