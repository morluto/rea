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

it("truncates only the oversized message, leaves short remediation intact, and reuses the remaining budget", () => {
  const remediation = "Select an intact artifact.";
  const failure = {
    code: "execution_failure",
    category: "execution_failure",
    message: `Diagnostic: ${"a".repeat(8000)}`,
    retryable: false,
    remediation: { action: remediation },
    details: { extra: "b".repeat(2000) },
  } as unknown as AnalysisErrorProjection;

  const summary = boundedFailureSummary(failure, 4096, delivery);

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.remediation.action).toBe(remediation);
  expect(summary.message.endsWith("…")).toBe(true);
  expect(summary.details?.truncated_fields).toEqual(["message"]);
  const serializedBytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
  expect(serializedBytes).toBeLessThanOrEqual(4096);
  expect(serializedBytes).toBeGreaterThan(3900);
});

it("truncates only an oversized remediation action and leaves a short message intact", () => {
  const message = "The tool could not complete.";
  const failure = {
    code: "execution_failure",
    category: "execution_failure",
    message,
    retryable: false,
    remediation: { action: `Follow these steps: ${"r".repeat(8000)}` },
    details: {},
  } as unknown as AnalysisErrorProjection;

  const summary = boundedFailureSummary(failure, 4096, delivery);

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.message).toBe(message);
  expect(summary.remediation.action.endsWith("…")).toBe(true);
  expect(summary.details?.truncated_fields).toEqual(["remediation.action"]);
  const serializedBytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
  expect(serializedBytes).toBeLessThanOrEqual(4096);
  expect(serializedBytes).toBeGreaterThan(3900);
});

it("truncates both fields fairly when both exceed half of the available budget", () => {
  const failure = {
    code: "execution_failure",
    category: "execution_failure",
    message: `Message: ${"m".repeat(5000)}`,
    retryable: false,
    remediation: { action: `Remediation: ${"r".repeat(5000)}` },
    details: {},
  } as unknown as AnalysisErrorProjection;

  const summary = boundedFailureSummary(failure, 4096, delivery);

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.message.endsWith("…")).toBe(true);
  expect(summary.remediation.action.endsWith("…")).toBe(true);
  expect(summary.details?.truncated_fields).toEqual([
    "message",
    "remediation.action",
  ]);
  expect(
    Buffer.byteLength(JSON.stringify(summary), "utf8"),
  ).toBeLessThanOrEqual(4096);
});

it("never replaces fields already shorter than or equal to the ellipsis when delivery exceeds the budget", () => {
  const oversizedDelivery = {
    kind: "agent-budget-summary",
    note: "n".repeat(4500),
  } as unknown as AgentBudgetDelivery;
  const failure = {
    code: "execution_failure",
    category: "execution_failure",
    message: "err",
    retryable: false,
    remediation: { action: "x" },
    details: {},
  } as unknown as AnalysisErrorProjection;

  const summary = boundedFailureSummary(failure, 4096, oversizedDelivery);

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.message).toBe("err");
  expect(summary.remediation.action).toBe("x");
  expect(summary.details).not.toHaveProperty("truncated_fields");
});

it("falls back to single-field message truncation when two-field truncation metadata would overflow", () => {
  const baseFailure = {
    code: "execution_failure",
    category: "execution_failure",
    message: "m".repeat(500),
    retryable: false,
    remediation: { action: "abcde" },
    details: {},
  } as unknown as AnalysisErrorProjection;
  const baseDelivery = {
    kind: "agent-budget-summary",
    note: "",
  } as unknown as AgentBudgetDelivery;
  const targetBytes = 4096;
  const probe = {
    ...baseFailure,
    message: "…",
    details: {
      omitted_details: [],
      truncated_fields: ["message"],
      failure_delivery: baseDelivery,
    },
  };
  const padding =
    targetBytes - Buffer.byteLength(JSON.stringify(probe), "utf8");
  const tightDelivery = {
    kind: "agent-budget-summary",
    note: "n".repeat(padding),
  } as unknown as AgentBudgetDelivery;

  const summary = boundedFailureSummary(
    baseFailure,
    targetBytes,
    tightDelivery,
  );

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.message).toBe("…");
  expect(summary.remediation.action).toBe("abcde");
  expect(summary.details?.truncated_fields).toEqual(["message"]);
  expect(
    Buffer.byteLength(JSON.stringify(summary), "utf8"),
  ).toBeLessThanOrEqual(targetBytes);
});

it("falls back to single-field remediation truncation when two-field truncation metadata would overflow", () => {
  const baseFailure = {
    code: "execution_failure",
    category: "execution_failure",
    message: "abcde",
    retryable: false,
    remediation: { action: "r".repeat(500) },
    details: {},
  } as unknown as AnalysisErrorProjection;
  const baseDelivery = {
    kind: "agent-budget-summary",
    note: "",
  } as unknown as AgentBudgetDelivery;
  const targetBytes = 4096;
  const probe = {
    ...baseFailure,
    remediation: { action: "…" },
    details: {
      omitted_details: [],
      truncated_fields: ["remediation.action"],
      failure_delivery: baseDelivery,
    },
  };
  const padding =
    targetBytes - Buffer.byteLength(JSON.stringify(probe), "utf8");
  const tightDelivery = {
    kind: "agent-budget-summary",
    note: "n".repeat(padding),
  } as unknown as AgentBudgetDelivery;

  const summary = boundedFailureSummary(
    baseFailure,
    targetBytes,
    tightDelivery,
  );

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.message).toBe("abcde");
  expect(summary.remediation.action).toBe("…");
  expect(summary.details?.truncated_fields).toEqual(["remediation.action"]);
  expect(
    Buffer.byteLength(JSON.stringify(summary), "utf8"),
  ).toBeLessThanOrEqual(targetBytes);
});

it("prefers the smaller single-field layout over two-field truncation when delivery itself exceeds the budget", () => {
  const oversizedDelivery = {
    kind: "agent-budget-summary",
    note: "n".repeat(4500),
  } as unknown as AgentBudgetDelivery;
  const failure = {
    code: "execution_failure",
    category: "execution_failure",
    message: "m".repeat(500),
    retryable: false,
    remediation: { action: "abcde" },
    details: {},
  } as unknown as AnalysisErrorProjection;

  const summary = boundedFailureSummary(failure, 4096, oversizedDelivery);

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.message).toBe("…");
  expect(summary.remediation.action).toBe("abcde");
  expect(summary.details?.truncated_fields).toEqual(["message"]);
});

it("keeps a complete Unicode character when it exactly fits the failure summary", () => {
  const limit = 4096;
  const failure = {
    code: "execution_failure",
    category: "execution_failure",
    message: "😀…",
    retryable: false,
    remediation: { action: "Retry." },
    details: {},
  } as unknown as AnalysisErrorProjection;
  const expected = {
    ...failure,
    details: {
      omitted_details: [],
      truncated_fields: ["message"],
      failure_delivery: delivery,
    },
  };
  const prefix = "a".repeat(
    limit - Buffer.byteLength(JSON.stringify(expected)),
  );
  const summary = boundedFailureSummary(
    { ...failure, message: prefix + "😀" + prefix },
    limit,
    delivery,
  );
  expect(summary.message.endsWith("😀…")).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(summary))).toBe(limit);
});
