import { expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";

it("continues retained Dart package URI pages within the byte allowance", () => {
  const expected = Array.from(
    { length: 160 },
    (_, i) => "package:demo/" + i + "/" + "界".repeat(5_000),
  );
  const report = {
    target: { path: "/source.apk", bytes: 10, sha256: "a".repeat(64) },
    abi: "arm64-v8a",
    libapp: {
      coverage: "partial",
      bytes: 1,
      sha256: "b".repeat(64),
      snapshot_hash: null,
      snapshot_hash_candidates: [],
      snapshot_hash_sources: 0,
      sections: [],
    },
    string_pool: {
      policy: { run_bytes: 16_384 },
      coverage: "partial",
      package_uris: expected,
      package_uri_count_at_least: expected.length + 1,
      dart_uris: [],
      dart_uri_count_at_least: 0,
      class_like_tokens: [],
      class_like_token_count_at_least: 0,
      printable_run_count: expected.length,
    },
    coverage: "partial",
  };
  const source = {
    evidenceId: `ev_${"a".repeat(64)}`,
    predicateType: "rea.analysis",
    operation: "inspect_dart_aot",
    normalizedResult: report,
    limitations: [],
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(source, {
      kind: "dart-aot",
      collection: "package_uris",
      offset,
      limit: expected.length,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "dart-aot") throw new Error("Unexpected view");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const seen: string[] = [];
  let pages = 0;
  while (true) {
    const page = read(seen.length);
    pages++;
    expect(page.source_coverage).toBe("partial");
    expect(page.string_pool.returned_counts.package_uris).toBe(expected.length);
    expect(page.string_pool.package_uri_count_at_least).toBe(
      expected.length + 1,
    );
    expect(page.coverage.total).toBe(expected.length);
    expect(page.items.length).toBeGreaterThan(0);
    for (const uri of page.items) seen.push(uri);
    expect(seen.length).toBeLessThanOrEqual(expected.length);
    if (page.coverage.next_offset === null) break;
    expect(page.coverage.next_offset).toBe(seen.length);
  }
  expect(pages).toBeGreaterThanOrEqual(3);
  expect(seen).toEqual(expected);
});
