import { expect, it } from "vitest";
import {
  MAX_BYTE_ENTROPY_BLOCKS,
  type ByteEntropy,
} from "../native/byteEntropy.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it("pages the full admitted block census without exceeding the view budget", () => {
  const sha256 = "a".repeat(64);
  const block_size = 4096;
  const bytes = block_size * MAX_BYTE_ENTROPY_BLOCKS;
  const artifact = { path: "/fixtures/image.bin", sha256, bytes };
  const blocks = Array.from(
    { length: MAX_BYTE_ENTROPY_BLOCKS },
    (_, index) => ({
      offset: index * block_size,
      length: block_size,
      entropy: 6.9842,
    }),
  );
  const report: ByteEntropy = {
    artifact,
    block_size,
    window: { offset: 0, length: bytes },
    file_entropy: 6.9842,
    thresholds: { high: 7.5, low: 1 },
    blocks,
    runs: [],
    limitations: [],
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(
      {
        evidenceId: `ev_${sha256}`,
        operation: "inspect_byte_entropy",
        predicateType: "fixture",
        normalizedResult: report,
        artifact,
        limitations: [],
      },
      {
        kind: "byte-entropy",
        collection: "blocks",
        offset,
        limit: blocks.length,
      },
    );
    if (!result.ok) throw result.error;
    if (result.value.kind !== "byte-entropy")
      throw new Error("Expected an entropy page");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.length);
  if (next === null) throw new Error("Expected a continuation offset");
  const last = read(next);
  expect([...first.items, ...last.items]).toEqual(blocks);
  expect(last.coverage).toMatchObject({
    total: blocks.length,
    next_offset: null,
  });
});
