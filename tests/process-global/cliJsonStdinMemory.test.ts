import { Readable } from "node:stream";
import { getHeapStatistics } from "node:v8";

import { assert, expect, it, vi } from "vitest";

import {
  CliAnalysisFailure,
  cliOutcomeFromResult,
} from "../../src/cliLogging.js";
import { parseCliJsonInput } from "../../src/cli/cliJsonInput.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";

vi.mock("node:v8", { spy: true });
vi.mock("../../src/domain/analysisErrorProjection.js", { spy: true });

it("refuses JSON stdin as measured exhaustion when its copies cannot fit", async () => {
  vi.mocked(getHeapStatistics).mockReturnValue({
    ...getHeapStatistics(),
    total_available_size: 1,
  });
  try {
    vi.mocked(projectAnalysisError).mockClear();
    const result = await parseCliJsonInput("-", "read", undefined, {
      stdin: Readable.from(["{}"]),
    });
    expect(projectAnalysisError).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      error: {
        source: { path: "-", reason: "too-large" },
        analysis: {
          _tag: "AnalysisResourceConstraintError",
          recovery: { measuredExhaustion: true },
        },
      },
    });
    const outcome = cliOutcomeFromResult(result);
    expect(outcome.value).toMatchObject({
      error: "Application workflow failed",
      code: "resource_constraint",
      input_path: "-",
      input_reason: "too-large",
      details: {
        resource: "memory",
        reported_limits: { available_heap_bytes: 1 },
      },
    });
    expect(outcome.failurePayload).toMatchObject({
      code: "resource_constraint",
      details: { input_path: "-", input_reason: "too-large" },
    });
    assert(outcome instanceof CliAnalysisFailure);
    const fields = { input_path: "-", input_reason: "too-large" };
    expect(outcome.value).toStrictEqual({
      error: "Application workflow failed",
      ...outcome.projection,
      ...fields,
    });
    expect(outcome.failurePayload).toStrictEqual({
      ...outcome.projection,
      details: { ...outcome.projection.details, ...fields },
    });
    expect(projectAnalysisError).toHaveBeenCalledTimes(1);
    if (!result.ok)
      expect(vi.mocked(projectAnalysisError).mock.calls[0]?.[0]).toBe(
        result.error.analysis,
      );
  } finally {
    vi.mocked(getHeapStatistics).mockReset();
  }
});

it("bounds cumulative allocation for one-byte JSON stdin reads", async () => {
  const value = "\u20ac".repeat(1024);
  const bytes = Buffer.from(JSON.stringify(value));
  const stdin = Readable.from(Array.from(bytes, (byte) => Buffer.from([byte])));
  const allocate = vi.spyOn(Buffer, "alloc");
  const concat = vi.spyOn(Buffer, "concat");
  try {
    const result = await parseCliJsonInput("-", "read", undefined, { stdin });
    expect(result).toEqual({ ok: true, value });
    expect(concat.mock.calls.map(([parts]) => parts.length)).toEqual([]);
    const sizes = allocate.mock.calls.map(([size]) => size);
    expect(Math.max(...sizes)).toBeGreaterThanOrEqual(bytes.length);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(
      4 * bytes.length,
    );
  } finally {
    concat.mockRestore();
    allocate.mockRestore();
  }
});

it("caps the last growth at the JSON stdin limit", async () => {
  const limit = 8 * 1024 * 1024;
  const stdin = Readable.from([
    Buffer.alloc(limit - 2, 0x20),
    "4",
    Uint8Array.of(50).buffer,
  ]);
  const allocate = vi.spyOn(Buffer, "alloc");
  try {
    const result = await parseCliJsonInput("-", "read", undefined, { stdin });
    expect(result).toEqual({ ok: true, value: 42 });
    expect(Math.max(...allocate.mock.calls.map(([size]) => size))).toBe(limit);
  } finally {
    allocate.mockRestore();
  }
});
