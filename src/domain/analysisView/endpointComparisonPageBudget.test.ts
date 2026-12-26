import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it("continues filtered endpointComparison rows within the retained view byte budget", () => {
  const count = 40;
  const name = "/" + "x".repeat(32 * 1024);
  const digest = "a".repeat(64);
  const id = (prefix: string, index = 0) =>
    `${prefix}_${index.toString(16).padStart(64, "0")}`;
  const rows = Array.from({ length: count + 1 }, (_, index) => ({
    endpoint_id: id("static_endpoint", index),
    node_id: id("jag_node", index),
    observation_id: id("jag_observation", index),
    method: "GET",
    method_basis: "api-definition",
    origin: null,
    origin_basis: "unknown",
    path: name,
    status: index === 0 ? "not-observed-in-capture" : "unknown",
    reason: index === 0 ? "no-observed-match" : "origin-required",
  }));
  const report = {
    comparison_id: id("endpoint_comparison"),
    application: { evidence_id: id("ev"), graph_id: id("jag") },
    capture: {
      evidence_id: id("ev", 1),
      artifact: { path: "/fixture.har", sha256: null },
    },
    declared_origin: null,
    static_endpoints: rows,
    observed_groups: [],
    matches: [],
    summary: {
      static_network_endpoint_observations: rows.length,
      matched: 0,
      not_observed_in_capture: 1,
      unknown: count,
      observed_groups: 0,
      observed_without_static_match: 0,
      observed_unknown: 0,
      matches: 0,
    },
    source_coverage: {
      application: {
        status: "complete",
        truncated: false,
        omitted_count: null,
        limit_count: 0,
        limitation_count: 0,
      },
      capture_limitation_count: 0,
      observed_records_examined: 0,
      observed_records_total: 0,
      observed_records_excluded: 0,
    },
    evidence_links: [],
    limitations: [],
  };
  const read = (offset: number, source = report) => {
    const result = projectAnalysisView(
      {
        evidenceId: `ev_${digest}`,
        operation: "compare_static_and_observed_endpoints",
        predicateType: "https://morluto.com/rea/analysis/v1",
        normalizedResult: source,
        limitations: [],
      },
      analysisViewRequestSchema.parse({
        ...{
          kind: "endpoint-comparison",
          collection: "static-endpoints",
          fields: ["path"],
          statuses: ["unknown"],
        },
        offset,
        limit: count,
      }),
    );
    if (!result.ok) throw result.error;
    if (source === report)
      expect(
        Buffer.byteLength(JSON.stringify(result.value)),
      ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    return result.value as {
      items: { endpoint_id: string; path: string }[];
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
    [...first.items, ...last.items].map((item) => item.endpoint_id),
  ).toEqual(
    Array.from({ length: count }, (_, index) =>
      id("static_endpoint", index + 1),
    ),
  );
  expect(last.coverage).toMatchObject({ total: count, next_offset: null });

  const oversized = "/" + "x".repeat(ANALYSIS_VIEW_PAGE_BYTES);
  const twoRows = {
    ...report,
    static_endpoints: [{ ...rows[1]!, path: oversized }, rows[2]!],
    summary: {
      ...report.summary,
      static_network_endpoint_observations: 2,
      not_observed_in_capture: 0,
      unknown: 2,
    },
  };
  const singleton = read(0, twoRows);
  expect(singleton.items).toMatchObject([
    { endpoint_id: id("static_endpoint", 1), path: oversized },
  ]);
  expect(singleton.coverage).toMatchObject({ total: 2, next_offset: 1 });
  const continued = read(1, twoRows);
  expect(continued.items).toMatchObject([
    { endpoint_id: id("static_endpoint", 2) },
  ]);
  expect(continued.coverage).toMatchObject({ total: 2, next_offset: null });
});
