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
