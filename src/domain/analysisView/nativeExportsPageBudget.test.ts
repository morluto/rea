import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it.each([false, true])(
  "continues filtered native export pages (oversized first row: %s)",
  (oversizedFirst) => {
    const count = oversizedFirst ? 24 : 40;
    const name = "long" + "x".repeat(32 * 1024);
    const firstName = oversizedFirst
      ? name.padEnd(ANALYSIS_VIEW_PAGE_BYTES, "x")
      : name;
    const digest = "a".repeat(64);
    const rows = Array.from({ length: count + 1 }, (_, index) => ({
      name: ["skip", firstName][index] ?? name,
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
      const fits =
        Buffer.byteLength(JSON.stringify(result.value)) <=
        ANALYSIS_VIEW_PAGE_BYTES;
      expect(fits).toBe(!oversizedFirst || offset !== 0);
      return result.value as {
        items: { source_index: number }[];
        coverage: { next_offset: number | null; total: number };
      };
    };
    const first = read(0);
    expect(first.items[0]).toMatchObject({ source_index: 1, name: firstName });
    expect(first.items.length === 1).toBe(oversizedFirst);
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
  },
);
