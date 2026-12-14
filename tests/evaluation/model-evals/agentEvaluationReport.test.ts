import { describe, expect, it } from "vitest";

import {
  agentEvaluationPassed,
  assertAgentEvaluationReportPassed,
  summarizeAgentEvaluation,
  type FixtureCorrectness,
} from "./AgentEvaluationReport.js";

const routingSuccess = {
  exitCode: 0,
  naturalUse: true,
  correctFirstTool: true,
  repeatedCallCount: 0,
  inputValidationFailureCount: 0,
  requiredToolSubsequenceMet: true,
  inputTokens: 100,
  answerHeuristicsMet: true,
  epistemicCuePresent: true,
};

it("reports only rejected fixture outcomes, preserving their order", () => {
  const passing = {
    id: "passing-fixture",
    ...routingSuccess,
    factualCorrectness: "passed" as const,
  };

  expect(() => assertAgentEvaluationReportPassed([passing])).not.toThrow();
  expect(() =>
    assertAgentEvaluationReportPassed([
      { ...passing, id: "incorrect-fixture", factualCorrectness: "failed" },
      passing,
      { ...passing, id: "refused-scenario", scenarioOutcomePassed: false },
    ]),
  ).toThrow(
    /^Agent routing\/workflow\/answer checks failed: incorrect-fixture, refused-scenario$/u,
  );
});

it("reports non-zero client exits by recorded code, apart from rejected checks", () => {
  const passing = {
    id: "passing-fixture",
    ...routingSuccess,
    factualCorrectness: "passed" as const,
  };
  // Row recorded when a client rejected the launch arguments before any turn.
  const clientExit = {
    id: "rejected-launch",
    exitCode: 2,
    naturalUse: false,
    correctFirstTool: false,
    repeatedCallCount: 0,
    inputValidationFailureCount: 0,
    requiredToolSubsequenceMet: true,
    inputTokens: 0,
    answerHeuristicsMet: false,
    epistemicCuePresent: false,
    factualCorrectness: "failed" as const,
  };

  expect(() => assertAgentEvaluationReportPassed([clientExit])).toThrow(
    /^Agent client exited non-zero \(exitCode and stderr are in the report\): rejected-launch \(exit 2\)$/u,
  );
  expect(() =>
    assertAgentEvaluationReportPassed([
      clientExit,
      { ...passing, id: "incorrect-fixture", factualCorrectness: "failed" },
      passing,
      { ...passing, id: "exit-after-answer", exitCode: 1 },
    ]),
  ).toThrow(
    /^Agent client exited non-zero \(exitCode and stderr are in the report\): rejected-launch \(exit 2\), exit-after-answer \(exit 1\); Agent routing\/workflow\/answer checks failed: incorrect-fixture$/u,
  );
});

describe("scoped factual report", () => {
  it("requires a validated target clarification and zero REA calls for the negative route", () => {
    const clarification = {
      ...routingSuccess,
      expectedFirstTool: null,
      naturalUse: false,
      factualCorrectness: "not_assessed" as const,
      answerHeuristicsMet: false,
      epistemicCuePresent: false,
      targetClarificationPassed: true,
    };
    expect(agentEvaluationPassed(clarification)).toBe(true);
    for (const change of [
      { naturalUse: true },
      { targetClarificationPassed: false },
    ])
      expect(agentEvaluationPassed({ ...clarification, ...change })).toBe(
        false,
      );
  });

  it("accepts correct structured facts without superficial prose cues", () => {
    expect(
      agentEvaluationPassed({
        ...routingSuccess,
        answerHeuristicsMet: false,
        epistemicCuePresent: false,
        factualCorrectness: "passed",
      }),
    ).toBe(true);
  });

  it("retains workflow and execution checks for factually correct answers", () => {
    for (const change of [
      { exitCode: 1 },
      { naturalUse: false },
      { correctFirstTool: false },
      { repeatedCallCount: 1 },
      { inputValidationFailureCount: 1 },
      { requiredToolSubsequenceMet: false },
      { inputTokens: 0 },
    ])
      expect(
        agentEvaluationPassed({
          ...routingSuccess,
          factualCorrectness: "passed",
          ...change,
        }),
      ).toBe(false);
  });

  it("retains heuristic checks only for unassessed scenarios", () => {
    const unassessed = {
      ...routingSuccess,
      factualCorrectness: "not_assessed" as const,
    };
    expect(agentEvaluationPassed(unassessed)).toBe(true);
    for (const change of [
      { answerHeuristicsMet: false },
      { epistemicCuePresent: false },
    ])
      expect(agentEvaluationPassed({ ...unassessed, ...change })).toBe(false);
  });

  it("reports assessed failures separately from unassessed scenarios", () => {
    const summarize = (...statuses: FixtureCorrectness[]) =>
      summarizeAgentEvaluation(
        statuses.map((factualCorrectness, index) => ({
          ...routingSuccess,
          factualCorrectness,
          naturalUse: index === 0,
          correctFirstTool: index !== 1,
          repeatedCallCount: index + 1,
          inputValidationFailureCount: index * 3,
          requiredToolSubsequenceMet: index === 2,
          inputTokens: 100 + index,
          cachedInputTokens: index,
          answerHeuristicsMet: index < 2,
          epistemicCuePresent: index === 1,
        })),
      );
    const mixed = summarize("passed", "failed", "not_assessed");
    expect(mixed.factualCorrectness).toEqual({
      status: "failed",
      scope: "configured_fixture_claims",
      counts: { assessed: 2, passed: 1, failed: 1, notAssessed: 1 },
    });
    expect(Object.entries(mixed.totals)).toEqual([
      ["scenarios", 3],
      ["naturalUse", 1],
      ["correctFirstTool", 2],
      ["repeatedCallCount", 6],
      ["inputValidationFailureCount", 9],
      ["requiredToolSubsequence", 1],
      ["inputTokens", 303],
      ["cachedInputTokens", 3],
      ["answerHeuristicsMet", 2],
      ["epistemicCuePresent", 1],
      ["factualScenariosPassed", 1],
      ["factualScenariosFailed", 1],
      ["factualScenariosNotAssessed", 1],
    ]);
    expect(Object.entries(summarize().totals)).toEqual(
      Object.keys(mixed.totals).map((key) => [key, 0]),
    );
    const status = (...statuses: FixtureCorrectness[]) =>
      summarize(...statuses).factualCorrectness.status;
    expect(status("passed", "not_assessed")).toBe("passed");
    expect(status("not_assessed")).toBe("not_assessed");
    expect(status()).toBe("not_assessed");
  });
});
