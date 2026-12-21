import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it.each([false, true])(
  "continues filtered firmware file pages when the first matching row is oversized: %s",
  (oversized) => {
    const count = 180;
    const digest = "a".repeat(64);
    const guid = "00000000-0000-0000-0000-000000000000";
    const size = 4096 * (count + 2);
    const files = Array.from({ length: count + 1 }, (_, index) => ({
      source_stream: null,
      declared_length: 4096,
      offset: 4096 * (index + 1),
      header_length: 24,
      length: 4096,
      guid,
      type_code: index === 0 ? 1 : 7,
      type_name: index === 0 ? "raw" : "driver",
      attributes: 0,
      alignment: "1",
      state: 7,
      state_flags: ["data-valid"],
      checksum: "valid",
      ui_string:
        oversized && index === 1
          ? "x".repeat(ANALYSIS_VIEW_PAGE_BYTES)
          : oversized
            ? "small"
            : "\x01".repeat(1200),
      logical_path: `fv/file-${index}`,
      volume_offset: 0,
      sha256: digest,
      sections: [],
    }));
    const report = {
      parser: { name: "rea-uefi", version: "1" },
      input_size: size,
      flash_image: { sha256: digest, size, entry_basis: "fv-at-zero" },
      firmware_volumes: [
        {
          source_stream: null,
          parent_logical_path: null,
          logical_path: "fv",
          offset: 0,
          length: size,
          declared_length: size,
          depth: 0,
          parent_offset: null,
          sha256: digest,
          file_system_guid: guid,
          signature: "_FVH",
          header_length: 72,
          attributes: 0,
          revision: 2,
          ext_header_offset: null,
          block_map: [],
          ffs_files: files,
        },
      ],
      psp_tables: [],
      psp_candidates: [],
      unknown_regions: [],
      integrity: [],
      coverage: "complete",
      limitations: [],
    };
    const read = (offset: number) => {
      const result = projectAnalysisView(
        {
          evidenceId: `ev_${digest}`,
          operation: "inspect_uefi_firmware",
          predicateType: "fixture",
          normalizedResult: report,
          artifact: { path: "/image.bin", sha256: digest },
          limitations: [],
        },
        analysisViewRequestSchema.parse({
          kind: "uefi-firmware",
          collection: "files",
          type_names: ["driver"],
          offset,
          limit: count,
        }),
      );
      if (!result.ok) throw result.error;
      if (oversized && offset === 0) {
        expect(Buffer.byteLength(JSON.stringify(result.value))).toBeGreaterThan(
          ANALYSIS_VIEW_PAGE_BYTES,
        );
        expect(result.value).toMatchObject({
          items: [{ source_index: 1, ui_string: files[1]!.ui_string }],
        });
      } else
        expect(
          Buffer.byteLength(JSON.stringify(result.value)),
        ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      return result.value as {
        items: { source_index: number }[];
        coverage: { next_offset: number | null; total: number };
      };
    };
    const first = read(0);
    if (oversized) expect(first.items).toHaveLength(1);
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items.length).toBeLessThan(count);
    expect(first.coverage).toMatchObject({
      total: count,
      next_offset: first.items.length,
    });
    const last = read(first.items.length);
    expect(
      [...first.items, ...last.items].map((row) => row.source_index),
    ).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    expect(last.coverage).toMatchObject({ total: count, next_offset: null });
  },
);
