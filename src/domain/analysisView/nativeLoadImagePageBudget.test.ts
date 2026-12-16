import { nativeLoadImageViewRequestSchema } from "./nativeLoadImageView.js";
import { expect, it } from "vitest";
import { nativeRawLoadImageFixture } from "../../../tests/fixtures/nativeLoadImage.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it("continues large relocation pages with their original evidence indices", () => {
  const report = nativeRawLoadImageFixture();
  const relocations = Array.from({ length: 6000 }, (_, index) => ({
    address: `ram:0x${(0x400000 + 4 * index).toString(16)}`,
    segment: null,
    offset: null,
    status: "APPLIED",
    type: 1,
    symbol: `app::${"module::".repeat(20)}function_${index}`,
    values: [index],
    original_bytes_hex: null,
    memory_bytes_hex: null,
  }));
  report.observations.relocations = relocations;
  const artifact = {
    path: "/fixtures/relocations.bin",
    sha256: report.target_sha256,
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(
      {
        evidenceId: `ev_${artifact.sha256}`,
        operation: "inspect_native_load_image",
        predicateType: "fixture",
        normalizedResult: report,
        artifact,
        limitations: [],
      },
      {
        kind: "native-load-image",
        collection: "relocations",
        offset,
        limit: relocations.length,
      },
    );
    if (!result.ok) throw result.error;
    if (result.value.kind !== "native-load-image")
      throw new Error("Expected a load image page");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.rows?.length);
  if (next === null) throw new Error("Expected a continuation offset");
  const last = read(next);
  const rows = [...(first.items.rows ?? []), ...(last.items.rows ?? [])];
  expect(rows).toEqual(
    relocations.map(
      (
        { original_bytes_hex: _a, memory_bytes_hex: _b, ...record },
        source_index,
      ) => ({ source_index, record }),
    ),
  );
  expect(last.coverage).toMatchObject({
    total: relocations.length,
    next_offset: null,
  });
});

it("keeps oversized filtered relocations readable without changing their source indices", () => {
  const report = nativeRawLoadImageFixture();
  const symbol = "x".repeat(1_200_000);
  report.observations.relocations = [symbol, "unselected", "last"].map(
    (symbol, index) => ({
      address: "ram:0x" + (0x400000 + 4 * index).toString(16),
      segment: null,
      offset: null,
      status: "APPLIED",
      type: 1,
      symbol,
      values: [index],
      original_bytes_hex: null,
      memory_bytes_hex: null,
    }),
  );
  const source = {
    evidenceId: "ev_" + report.target_sha256,
    operation: "inspect_native_load_image",
    predicateType: "fixture",
    normalizedResult: report,
    artifact: {
      path: "/fixtures/relocations.bin",
      sha256: report.target_sha256,
    },
    limitations: [],
  };
  const read = (offset: number, fields: "symbol"[]) => {
    const result = projectAnalysisView(
      source,
      nativeLoadImageViewRequestSchema.parse({
        kind: "native-load-image",
        collection: "relocations",
        indices: [2, 0, 2],
        fields,
        offset,
        limit: 10,
      }),
    );
    if (!result.ok) throw result.error;
    if (result.value.kind !== "native-load-image")
      throw new Error("Expected a load image page");
    return result.value;
  };
  const first = read(0, ["symbol"]);
  expect(first.items).toEqual({
    collection: "relocations",
    rows: [{ source_index: 0, record: { symbol } }],
  });
  expect(first.coverage).toMatchObject({ total: 2, next_offset: 1 });
  const last = read(1, ["symbol"]);
  expect(last.items.rows).toEqual([
    { source_index: 2, record: { symbol: "last" } },
  ]);
  expect(last.coverage).toMatchObject({ total: 2, next_offset: null });
  const projected = read(0, []);
  expect(projected.items.rows).toEqual([
    { source_index: 0, record: {} },
    { source_index: 2, record: {} },
  ]);
  expect(projected.coverage).toMatchObject({ total: 2, next_offset: null });
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
});
