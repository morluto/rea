import { Readable } from "node:stream";
import { getHeapStatistics } from "node:v8";

import { expect, it, vi } from "vitest";

import { parseCliJsonInput } from "../../src/cli/cliJsonInput.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";

vi.mock("node:v8", { spy: true });
// The CLI returns the projection, so the typed error is observed on its way in.
vi.mock("../../src/domain/analysisErrorProjection.js", { spy: true });

it("refuses JSON stdin as measured exhaustion when its copies cannot fit", async () => {
  vi.mocked(getHeapStatistics).mockReturnValue({
    ...getHeapStatistics(),
    total_available_size: 1,
  });
  try {
    const result = await parseCliJsonInput("-", "read", undefined, {
      stdin: Readable.from(["{}"]),
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "resource_constraint",
        input_path: "-",
        details: {
          resource: "memory",
          reported_limits: { available_heap_bytes: 1 },
        },
      },
    });
    expect(vi.mocked(projectAnalysisError).mock.calls[0]?.[0]).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      recovery: { measuredExhaustion: true },
    });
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
