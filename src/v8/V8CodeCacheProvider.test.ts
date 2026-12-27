import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
} from "../resources/index.js";
import {
  MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES,
  MAX_INSPECT_V8_CODE_CACHE_MIN_STRING_BYTES,
  MAX_INSPECT_V8_CODE_CACHE_STRINGS,
  V8_CODE_CACHE_BUDGETS,
  V8_CODE_CACHE_HEADER_BYTES,
  inspectV8CodeCacheInputSchema,
} from "../domain/v8/v8CodeCache.js";
import { v8CodeCacheFixture } from "./V8CodeCache.fixture.js";
import { V8CodeCacheProvider } from "./V8CodeCacheProvider.js";

it.each([
  { boundary: "capacity", resource: "capacity" },
  { boundary: "memory", resource: "memory" },
  { boundary: undefined, resource: "memory" },
] as const)(
  "keeps reader exhaustion with boundary $boundary separate from budget retries",
  async ({ boundary, resource }) => {
    const provider = closedAfterTest(new V8CodeCacheProvider());
    const input = inspectV8CodeCacheInputSchema.parse({
      path: join(process.cwd(), "module.jsc"),
    });
    const injection = vi
      .spyOn(ArtifactResourceScope.prototype, "run")
      .mockRejectedValueOnce(
        new ArtifactReaderFailure(
          "limit",
          "reader allowance exhausted",
          boundary === undefined ? undefined : { boundary },
        ),
      );
    try {
      const result = await provider.inspect(input);
      if (result.ok) throw new Error("Expected generic reader refusal");
      const failure = result.error;
      if (!(failure instanceof AnalysisResourceConstraintError)) throw failure;
      expect(failure.resource).toBe(resource);
      expect(failure.recovery).toEqual({ measuredExhaustion: true });
      expect(failure.reportedLimits).toEqual({
        max_file_bytes: input.max_file_bytes,
        max_strings: input.max_strings,
      });
      expect(failure.limit).toBeUndefined();
      expect(failure.retryable).toBeUndefined();
      expect(failure.remediationAction).toBeUndefined();
    } finally {
      injection.mockRestore();
    }
  },
);

it.each([
  {
    scenario: "both knobs have headroom",
    selection: { max_strings: 1 },
    retries: ["max_strings", "min_string_bytes"],
  },
  {
    scenario: "only count has headroom",
    selection: {
      max_strings: 1,
      min_string_bytes: MAX_INSPECT_V8_CODE_CACHE_MIN_STRING_BYTES,
    },
    retries: ["max_strings"],
  },
  {
    scenario: "only run length has headroom",
    selection: { max_strings: MAX_INSPECT_V8_CODE_CACHE_STRINGS },
    retries: ["min_string_bytes"],
  },
  {
    scenario: "both knobs are at their ceilings",
    selection: {
      max_strings: MAX_INSPECT_V8_CODE_CACHE_STRINGS,
      min_string_bytes: MAX_INSPECT_V8_CODE_CACHE_MIN_STRING_BYTES,
    },
    retries: [],
  },
])(
  "recommends the available retries when $scenario",
  async ({ selection, retries }) => {
    const root = await createTestTempDirectory("rea-v8-budget-");
    const path = join(root, "module.jsc");
    const input = inspectV8CodeCacheInputSchema.parse({ path, ...selection });
    const run = Buffer.alloc(input.min_string_bytes + 1, 0x61);
    run[run.length - 1] = 0;
    const payloadBytes = run.length * (input.max_strings + 1);
    const bytes = Buffer.alloc(V8_CODE_CACHE_HEADER_BYTES + payloadBytes);
    v8CodeCacheFixture().copy(bytes, 0, 0, V8_CODE_CACHE_HEADER_BYTES);
    bytes.writeUInt32LE(payloadBytes, 20);
    bytes.fill(run, V8_CODE_CACHE_HEADER_BYTES);
    await writeFile(path, bytes);

    const provider = new V8CodeCacheProvider();
    const result = await provider
      .inspect(input)
      .finally(() => provider.close());
    if (result.ok) throw new Error("Expected observation budget exhaustion");
    const failure = result.error;
    if (!(failure instanceof AnalysisResourceConstraintError)) throw failure;
    expect(failure.reportedLimits).toEqual({
      boundary: "max_strings",
      maximum: input.max_strings,
    });
    expect(failure.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_strings",
      effective_value: input.max_strings,
      unit: "count",
      minimum: V8_CODE_CACHE_BUDGETS.max_strings.minimum,
      maximum: MAX_INSPECT_V8_CODE_CACHE_STRINGS,
      default_value: V8_CODE_CACHE_BUDGETS.max_strings.default_value,
      applies_at: "next_call",
    });
    const projected = projectAnalysisError(failure);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: failure.limit,
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_v8_code_cache",
          control: "max_strings",
          effective_value: input.max_strings,
          unit: "count",
          range: {
            minimum: V8_CODE_CACHE_BUDGETS.max_strings.minimum,
            maximum: MAX_INSPECT_V8_CODE_CACHE_STRINGS,
          },
          default_value: V8_CODE_CACHE_BUDGETS.max_strings.default_value,
        },
      },
    });
    expect(projected.details?.limit).not.toHaveProperty("required_value");
    expect(failure.remediationAction).toBeUndefined();
    const action = projected.remediation?.action ?? "";
    if (retries.includes("max_strings")) {
      expect(action).toContain("Pass a larger max_strings");
    } else {
      expect(action).toContain("max_strings is already at its maximum");
    }
    if (retries.includes("min_string_bytes")) {
      expect(projected.details?.related_parameters).toContain(
        "min_string_bytes",
      );
    } else {
      expect(projected.details?.related_parameters ?? []).not.toContain(
        "min_string_bytes",
      );
    }
  },
);

it("reports details.limit with required_value for max_file_bytes and admits the retry", async () => {
  const root = await createTestTempDirectory("rea-v8-file-size-");
  const path = join(root, "module.jsc");
  const bytes = v8CodeCacheFixture("function f(){ return 42; } f();");
  await writeFile(path, bytes);

  const provider = closedAfterTest(new V8CodeCacheProvider());
  const refused = await provider.inspect(
    inspectV8CodeCacheInputSchema.parse({ path, max_file_bytes: 36 }),
  );
  if (refused.ok) throw new Error("Expected file-size refusal");
  const failure = refused.error;
  if (!(failure instanceof AnalysisResourceConstraintError)) throw failure;
  expect(failure.remediationAction).toBeUndefined();
  expect(failure.limit).toEqual({
    control_kind: "parameter",
    parameter: "max_file_bytes",
    effective_value: 36,
    unit: "bytes",
    minimum: V8_CODE_CACHE_BUDGETS.max_file_bytes.minimum,
    maximum: MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES,
    default_value: V8_CODE_CACHE_BUDGETS.max_file_bytes.default_value,
    applies_at: "next_call",
    required_value: bytes.length,
  });
  const projected = projectAnalysisError(failure);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      limit: failure.limit,
      refusal: {
        kind: "adjustable_budget",
        operation: "inspect_v8_code_cache",
        control: "max_file_bytes",
        effective_value: 36,
        unit: "bytes",
        range: {
          minimum: V8_CODE_CACHE_BUDGETS.max_file_bytes.minimum,
          maximum: MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES,
        },
        default_value: V8_CODE_CACHE_BUDGETS.max_file_bytes.default_value,
        required_value: bytes.length,
      },
    },
  });
  expect(projected.remediation?.action).toContain("max_file_bytes");
  expect(projected.remediation?.action).toContain(
    `at least ${String(bytes.length)} bytes`,
  );

  const admitted = await provider.inspect(
    inspectV8CodeCacheInputSchema.parse({
      path,
      max_file_bytes: bytes.length,
    }),
  );
  expect(admitted.ok).toBe(true);
});

it.each([
  {
    scenario: "default budget with file above 64 MiB ceiling",
    selection: {},
    effectiveValue: V8_CODE_CACHE_BUDGETS.max_file_bytes.default_value,
  },
  {
    scenario: "budget already at 64 MiB ceiling",
    selection: { max_file_bytes: MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES },
    effectiveValue: MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES,
  },
])(
  "refuses a file larger than the max_file_bytes ceiling ($scenario)",
  async ({ selection, effectiveValue }) => {
    const root = await createTestTempDirectory("rea-v8-file-ceiling-");
    const path = join(root, "oversized.jsc");
    const oversizeBytes = MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES + 1;
    await writeFile(path, Buffer.alloc(0));
    await truncate(path, oversizeBytes);

    const provider = closedAfterTest(new V8CodeCacheProvider());
    const refused = await provider.inspect(
      inspectV8CodeCacheInputSchema.parse({ path, ...selection }),
    );
    if (refused.ok) throw new Error("Expected file-size ceiling refusal");
    const failure = refused.error;
    if (!(failure instanceof AnalysisResourceConstraintError)) throw failure;
    expect(failure.limit).toBeUndefined();
    const projected = projectAnalysisError(failure);
    expect(projected.details).not.toHaveProperty("limit");
    expect(projected.details).toMatchObject({
      reported_limits: {
        max_file_bytes: effectiveValue,
        observed_file_bytes: oversizeBytes,
      },
      refusal: {
        kind: "fixed_ceiling",
        limit: MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES,
        unit: "bytes",
      },
    });
    expect(projected.remediation?.action).toContain("max_file_bytes");
    expect(projected.remediation?.action).not.toContain(
      "Pass a larger max_file_bytes",
    );
  },
);
