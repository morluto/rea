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
  expect(summary.details).not.toHaveProperty("trace");
  expect(summary.details?.omitted_details).toEqual(["trace"]);
});

const executionFailure = (
  message: string,
  action: string,
): AnalysisErrorProjection => ({
  code: "execution_failure",
  category: "execution_failure",
  message,
  retryable: false,
  remediation: { action },
});

const longDiagnostic = 'λ🦊\n"\\abc'.repeat(1000);

it.each([
  ["message", longDiagnostic, "Select an intact artifact."],
  ["remediation.action", "The tool stopped.", longDiagnostic],
] as const)(
  "preserves the other field when only %s overflows",
  (field, message, action) => {
    const summary = boundedFailureSummary(
      executionFailure(message, action),
      4096,
      delivery,
    );
    const excerpt =
      field === "message" ? summary.message : summary.remediation.action;
    const original = field === "message" ? message : action;

    expect(summary.details?.truncated_fields).toEqual([field]);
    if (field === "message") expect(summary.remediation.action).toBe(action);
    else expect(summary.message).toBe(message);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(original.startsWith(excerpt.slice(0, -1))).toBe(true);
    expect(Buffer.from(excerpt, "utf8").toString("utf8")).toBe(excerpt);
    const bytes = Buffer.byteLength(JSON.stringify(summary));
    expect(bytes).toBeLessThanOrEqual(4096);
    expect(bytes).toBeGreaterThanOrEqual(4084);
  },
);

it("reports both shortened fields when both exceed their share", () => {
  const summary = boundedFailureSummary(
    executionFailure(longDiagnostic, longDiagnostic),
    4096,
    delivery,
  );

  expect(summary.details?.truncated_fields).toEqual([
    "message",
    "remediation.action",
  ]);
  expect(summary.message.endsWith("…")).toBe(true);
  expect(summary.remediation.action.endsWith("…")).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(4096);
});

it.each(["err", "example"])(
  "preserves %s when truncation metadata would increase the size",
  (message) => {
    const failure = executionFailure(message, "x");
    const summary = boundedFailureSummary(failure, 20, delivery);

    expect(summary.message).toBe(message);
    expect(summary.remediation.action).toBe("x");
    expect(summary.details).not.toHaveProperty("truncated_fields");
  },
);
