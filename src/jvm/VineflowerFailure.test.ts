import { expect, it } from "vitest";

import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { OwnedCommandFailure } from "../process/OwnedCommand.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  VERSION_PROBE_LIMITS,
  vineflowerFailureDialect,
  type VineflowerCommandLimits,
} from "./VineflowerFailure.js";

const outputRefusal = (limits: VineflowerCommandLimits) =>
  projectAnalysisError(
    classifyProviderFailure(
      new OwnedCommandFailure("output-limit", "stdout exceeded its budget"),
      vineflowerFailureDialect("decompile_jvm_artifact", limits),
    ),
  );

it("names the per-call diagnostic budget of the decompilation command", () => {
  expect(
    outputRefusal({ timeoutMs: 600_000, diagnosticBytes: 8192 }),
  ).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      operation: "decompile_jvm_artifact",
      reported_limits: { diagnostic_bytes: 8192 },
      limit: {
        control_kind: "parameter",
        parameter: "producer_limits.diagnostic_bytes",
        effective_value: 8192,
        unit: "bytes",
        minimum: 1,
        maximum: 67_108_864,
        default_value: 4_194_304,
        applies_at: "next_call",
      },
      refusal: {
        kind: "adjustable_budget",
        control: "producer_limits.diagnostic_bytes",
      },
    },
  });
});

it("keeps the version probe's output on a fixed allowance", () => {
  const projected = outputRefusal(VERSION_PROBE_LIMITS);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    details: {
      refusal: {
        kind: "fixed_ceiling",
        allowance: "The Vineflower version-output capture allowance",
        limit: 4_194_304,
      },
    },
  });
  expect(projected.details).not.toHaveProperty("limit");
});
