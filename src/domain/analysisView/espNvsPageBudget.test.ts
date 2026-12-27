import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it.each([false, true])(
  "continues filtered NVS pages when the first row is oversized: %s",
  (oversized) => {
    const count = 320;
    const name = "long" + "x".repeat(3800);
    const digest = "a".repeat(64);
    const entries = Array.from({ length: count + 1 }, (_, index) => ({
      page_index: index,
      entry_index: 0,
      file_offset: index * 4096 + 64,
      namespace_id: 1,
      namespace: index === 0 ? "skip" : "cfg",
      key: "entry",
      data_type: "sz",
      raw_type_code: 33,
      span: 126,
      value_text: oversized
        ? index === 1
          ? "x".repeat(ANALYSIS_VIEW_PAGE_BYTES)
          : "small"
        : name,
      value_integer: null,
      value_float: null,
      blob_size: null,
      blob_preview_hex: null,
      blob_sha256: null,
      crc_valid: true,
      completeness: "complete",
      superseded: false,
    }));
    const bytes = entries.length * 4096;
    const report = {
      artifact: { path: "/fixture.bin", sha256: digest, bytes },
      partition_range: {
        start: 0,
        end: bytes,
        page_count: entries.length,
        trailing_unaligned_bytes: 0,
      },
      coverage: {
        status: "complete",
        examined_pages: entries.length,
        retained_entries: entries.length,
        omitted_entries: 0,
      },
      pages: [],
      namespaces: [],
      entries,
      corrupt_entry_count: 0,
      undecoded_page_count: 0,
      anomalies: [],
      limitations: [],
    };
    const read = (offset: number) => {
      const result = projectAnalysisView(
        {
          evidenceId: `ev_${digest}`,
          operation: "inspect_esp_nvs",
          predicateType: "https://morluto.com/rea/analysis/v1",
          normalizedResult: report,
          limitations: [],
        },
        analysisViewRequestSchema.parse({
          ...{ kind: "esp-nvs", collection: "entries", namespace: "cfg" },
          offset,
          limit: count,
        }),
      );
      if (!result.ok) throw result.error;
      if (oversized && offset === 0) {
        expect(result.value).toMatchObject({
          items: [{ source_index: 1, value_text: entries[1]!.value_text }],
        });
      } else {
        expect(
          Buffer.byteLength(JSON.stringify(result.value)),
        ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      }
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
  },
);
