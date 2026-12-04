import { expect, it } from "vitest";

import { boundedFailureSummary } from "./agentBudgetFailure.js";
import type { AgentBudgetDelivery } from "./agentResultBudget.js";
import type { AnalysisErrorProjection } from "./analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "./analysisErrorProjectionSchema.js";

const delivery = {
  kind: "agent-budget-summary",
} as unknown as AgentBudgetDelivery;

it("keeps a code's required details even when they exceed the budget", () => {
  const logicalPath = `${"member/".repeat(700)}payload.bin`;
  const failure = {
    code: "artifact_integrity_mismatch",
    category: "integrity_mismatch",
    message: "The member digest does not match its declaration.",
    retryable: false,
    remediation: { action: "Select an intact artifact." },
    details: {
      logical_path: logicalPath,
      declared_sha256: "a".repeat(64),
      calculated_sha256: "b".repeat(64),
      unpacked: false,
      trace: "x".repeat(6000),
    },
  } as unknown as AnalysisErrorProjection;
  expect(analysisErrorProjectionSchema.safeParse(failure).success).toBe(true);

  const summary = boundedFailureSummary(failure, 4096, delivery);

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.details).toMatchObject({ logical_path: logicalPath });
  // A field the schema does not require is still left out.
  expect(summary.details).not.toHaveProperty("trace");
  expect(summary.details?.omitted_details).toEqual(["trace"]);
});
