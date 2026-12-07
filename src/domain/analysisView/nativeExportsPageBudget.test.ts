import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it("continues filtered nativeExports rows within the retained view byte budget", () => {
  const count = 40;
  const name = "long" + "x".repeat(32 * 1024);
  const digest = "a".repeat(64);
  const rows = Array.from({ length: count + 1 }, (_, index) => ({
    name: index === 0 ? "skip" : name,
    ordinal: index,
    address: "0x1000",
    forwarder: null,
  }));
  const report = {
    artifact: {
      path: "/fixture.dll",
      sha256: digest,
      bytes: name.length * count,
    },
    format: "pe",
    architecture: "x86_64",
    bits: 64,
    image_base: "0x1000",
    export_directory: null,
    exports: rows,
    issues: [],
    limitations: [],
    coverage: {
      status: "complete",
      reason: null,
      examined_entries: rows.length,
      exports: rows.length,
    },
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(
      {
        evidenceId: `ev_${digest}`,
        operation: "inspect_native_exports",
        predicateType: "https://morluto.com/rea/analysis/v1",
        normalizedResult: report,
        limitations: [],
      },
      analysisViewRequestSchema.parse({
        ...{
          kind: "native-exports",
          collection: "exports",
          fields: ["name"],
          name_prefixes: ["long"],
        },
        offset,
        limit: count,
      }),
    );
    if (!result.ok) throw result.error;
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value as {
      items: { source_index: number }[];
      coverage: { next_offset: number | null; total: number };
    };
  };
  const first = read(0);
  expect(first.items.length).toBeGreaterThan(0);
  expect(first.items.length).toBeLessThan(count);
  expect(first.coverage).toMatchObject({
    total: count,
    next_offset: first.items.length,
  });
  const last = read(first.items.length);
  expect(
    [...first.items, ...last.items].map((item) => item.source_index),
  ).toEqual(Array.from({ length: count }, (_, index) => index + 1));
  expect(last.coverage).toMatchObject({ total: count, next_offset: null });
});
