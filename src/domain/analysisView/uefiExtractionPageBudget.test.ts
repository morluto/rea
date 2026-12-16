import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it("continues size-ranked UEFI extraction pages at the byte budget", () => {
  const count = 180;
  const digest = "a".repeat(64);
  const guid = "00000000-0000-0000-0000-000000000000";
  const files = Array.from({ length: count + 1 }, (_, index) => ({
    relative_path: `payload-${index}.bin`,
    path: `/output/payload-${index}.bin`,
    size: index + 1,
    sha256: digest,
    original_file_range: null,
    source_stream: null,
    source_range: { offset: 0, length: index + 1 },
    runtime_address: null,
    media_type: index === 0 ? null : "application/octet-stream",
    source: "raw-section",
    parent_logical_path: null,
    ffs_file: {
      guid,
      ui_string: "x".repeat(6000),
      type_name: "driver",
      logical_path: "volume/file",
    },
  }));
  const report = {
    parser: { name: "rea-uefi", version: "1" },
    selection: {
      offset: 0,
      length: 4096,
      source_stream: null,
      target_kind: "whole-image",
    },
    output_directory: "/output",
    coverage: "complete",
    files,
    derivations: [],
    extraction_gaps: [],
    diagnostics: "",
    published_bytes: files.reduce((n, file) => n + file.size, 0),
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(
      {
        evidenceId: `ev_${digest}`,
        operation: "extract_uefi_firmware",
        predicateType: "fixture",
        normalizedResult: report,
        artifact: { path: "/image.bin", sha256: digest },
        limitations: [],
      },
      analysisViewRequestSchema.parse({
        kind: "uefi-extraction",
        collection: "files",
        order: "size-desc",
        media_types: ["application/octet-stream"],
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
    [...first.items, ...last.items].map((row) => row.source_index),
  ).toEqual(Array.from({ length: count }, (_, index) => count - index));
  expect(last.coverage).toMatchObject({ total: count, next_offset: null });
});
