import { expect, it, vi } from "vitest";
import * as jsonValueSizing from "./jsonValueByteLength.js";

import {
  boundedFailureSummary,
  boundedFailureSummarySteps,
} from "./agentBudgetFailure.js";
import type { AgentBudgetDelivery } from "./agentResultBudget.js";
import type { AnalysisErrorProjection } from "./analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "./analysisErrorProjectionSchema.js";

const delivery = {
  kind: "agent-budget-summary",
} as unknown as AgentBudgetDelivery;

it("keeps a code's required details even when they exceed the budget", () => {
  const logicalPath = `${"member/".repeat(12_000)}payload.bin`;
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
  const steps = boundedFailureSummarySteps(failure, 4096, delivery, true);
  let step = steps.next();
  expect(step.done).toBe(false);
  while (!step.done) step = steps.next();
  expect(step.value).toEqual(summary);

  expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
  expect(summary.details).toMatchObject({ logical_path: logicalPath });
  expect(summary.details).not.toHaveProperty("trace");
  expect(summary.details?.omitted_details).toEqual(["trace"]);
});

it("sizes omitted diagnostics only against the budget when the summary already conforms", () => {
  const trace = Array.from({ length: 800 }, (_, offset) => ({
    offset,
    name: `entry-${String(offset)}`,
  }));
  const failure = {
    code: "execution_failure",
    category: "execution_failure",
    message: "The operation stopped with diagnostics.",
    retryable: false,
    remediation: { action: "Select a smaller range." },
    details: { trace },
  } as unknown as AnalysisErrorProjection;
  const limit = 4096;
  const measure = vi.spyOn(jsonValueSizing, "jsonValueByteLength");
  try {
    const summary = boundedFailureSummary(failure, limit, delivery);

    expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
    expect(summary.details?.omitted_details).toEqual(["trace"]);
    expect(summary.details).not.toHaveProperty("trace");
    expect(
      measure.mock.calls
        .filter(([value]) => value === trace)
        .map(([, maximum]) => maximum),
    ).toEqual([limit + 1]);
  } finally {
    measure.mockRestore();
  }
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

it.each([
  {
    field: "message",
    original: { message: "m".repeat(500), action: "abcde" },
    truncated: { message: "…", action: "abcde" },
  },
  {
    field: "remediation.action",
    original: { message: "abcde", action: "r".repeat(500) },
    truncated: { message: "abcde", action: "…" },
  },
])(
  "falls back to single-field $field truncation when two-field truncation metadata would overflow",
  ({ field, original, truncated }) => {
    const failure = (text: typeof original, details: object) =>
      ({
        code: "execution_failure",
        category: "execution_failure",
        message: text.message,
        retryable: false,
        remediation: { action: text.action },
        details,
      }) as unknown as AnalysisErrorProjection;
    const noted = (note: string) =>
      ({
        kind: "agent-budget-summary",
        note,
      }) as unknown as AgentBudgetDelivery;
    const targetBytes = 4096;
    const probe = failure(truncated, {
      omitted_details: [],
      truncated_fields: [field],
      failure_delivery: noted(""),
    });
    const padding =
      targetBytes - Buffer.byteLength(JSON.stringify(probe), "utf8");

    const summary = boundedFailureSummary(
      failure(original, {}),
      targetBytes,
      noted("n".repeat(padding)),
    );

    expect(analysisErrorProjectionSchema.safeParse(summary).success).toBe(true);
    expect(summary.message).toBe(truncated.message);
    expect(summary.remediation.action).toBe(truncated.action);
    expect(summary.details?.truncated_fields).toEqual([field]);
    expect(
      Buffer.byteLength(JSON.stringify(summary), "utf8"),
    ).toBeLessThanOrEqual(targetBytes);
  },
);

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
