import { expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";

it("continues a retained native feature trace without discarding unknown rows", () => {
  const unknowns = Array.from(
    { length: 40 },
    (_, index) => `location ${index}: ${"x".repeat(31_000)}`,
  );
  const expected = unknowns.map((_, source_index) => source_index);
  const report = {
    query: "goal",
    search_mode: "literal",
    matches: [],
    references: [],
    truncated: true,
    residual_unknowns: unknowns,
  };
  const source = {
    evidenceId: `ev_${"a".repeat(64)}`,
    predicateType: "rea.analysis",
    operation: "trace_feature",
    normalizedResult: report,
    limitations: [],
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(source, {
      kind: "native-feature-trace",
      collection: "unknowns",
      offset,
      limit: expected.length,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "native-feature-trace")
      throw new Error("Unexpected view");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  expect(first.coverage.total).toBe(expected.length);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.rows.length);
  if (next === null) throw new Error("Expected continuation");
  const second = read(next);
  expect(second.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
  expect(
    [...first.items.rows, ...second.items.rows].map((row) => row.source_index),
  ).toEqual(expected);
});
