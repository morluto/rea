import { expect, it } from "vitest";
import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { buildFeatureTraceReport } from "../../../tests/fixtures/featureTraceReport.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const buildTraceParent = (
  ...args: Parameters<typeof buildFeatureTraceReport>
) =>
  ({
    predicateType: "rea.analysis",
    evidenceId: `ev_${"a".repeat(64)}`,
    operation: "trace_application_feature",
    normalizedResult: buildFeatureTraceReport(...args),
    subject: JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE.subject,
    limitations: [],
  }) satisfies AnalysisViewParent;

const expectedTraceNodes = (parent: ReturnType<typeof buildTraceParent>) =>
  parent.normalizedResult.graph!.nodes.map(({ node_id, observations }) => ({
    node_id,
    observations,
  }));

const collectTracePages = (
  parent: AnalysisViewParent,
  collection: "paths" | "nodes" | "edges" | "seed_matches" | "native_handoffs",
  expectedTotal: number,
  extra: Record<string, unknown> = {},
  enforceByteBudget = true,
) => {
  const items: unknown[] = [];
  const offsets: Array<number | null> = [];
  const pageSizes: number[] = [];
  const pageBytes: number[] = [];
  let next: number | null = 0;
  while (next !== null) {
    const projected = projectAnalysisView(parent, {
      kind: "feature-trace",
      collection,
      ...extra,
      offset: next,
      limit: 64,
    } as never);
    if (!projected.ok) throw projected.error;
    const result = projected.value;
    if (result.kind !== "feature-trace")
      throw new Error("Expected feature-trace page");
    expect(result.view_digest).toMatch(/^[a-f0-9]{64}$/u);
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (enforceByteBudget)
      expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    expect(result.coverage.total).toBe(expectedTotal);
    expect(result.items.length).toBeGreaterThan(0);
    items.push(...result.items);
    pageSizes.push(result.items.length);
    pageBytes.push(bytes);
    next = result.coverage.next_offset;
    offsets.push(next);
    expect(offsets.length).toBeLessThanOrEqual(expectedTotal);
  }
  return { items, offsets, pageSizes, pageBytes };
};

it("splits nodes, paths, filtered edges, and native_handoffs pages under ANALYSIS_VIEW_PAGE_BYTES", () => {
  const payloads = Array.from(
    { length: 16 },
    (_, index) => `p_${String(index)}_${"a".repeat(150_000)}`,
  );
  const parent = buildTraceParent(payloads, { includeHandoffs: true });

  const nodes = collectTracePages(parent, "nodes", 16, {
    where: {},
    include_observations: true,
  });
  expect(nodes.offsets.length).toBeGreaterThan(1);
  expect(nodes.items).toMatchObject(expectedTraceNodes(parent));

  const paths = collectTracePages(parent, "paths", 16, { where: {} });
  expect(paths.offsets.length).toBeGreaterThan(1);
  expect(paths.items).toEqual(parent.normalizedResult.paths);

  const filteredEdges = collectTracePages(parent, "edges", 8, {
    where: { relations: ["calls"] },
  });
  expect(filteredEdges.offsets.length).toBeGreaterThan(1);
  expect(filteredEdges.items).toEqual(
    parent.normalizedResult.graph!.edges.filter(
      ({ relation }) => relation === "calls",
    ),
  );

  const handoffs = collectTracePages(parent, "native_handoffs", 16);
  expect(handoffs.offsets.length).toBeGreaterThan(1);
  expect(handoffs.items).toEqual(parent.normalizedResult.native_handoffs);
});

it("returns an oversized trace node or path alone and continues across [1, 2, null]", () => {
  const parent = buildTraceParent(["head", "z".repeat(1_200_000), "tail"], {
    sortNodesByDigest: true,
  });
  const nodes = collectTracePages(
    parent,
    "nodes",
    3,
    { where: {}, include_observations: true },
    false,
  );
  expect(nodes.offsets).toEqual([1, 2, null]);
  expect(nodes.items).toMatchObject(expectedTraceNodes(parent));
  expect(nodes.pageSizes[1]).toBe(1);
  expect(nodes.pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
  expect(nodes.pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(nodes.pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);

  const paths = collectTracePages(parent, "paths", 3, { where: {} }, false);
  expect(paths.offsets).toEqual([1, 2, null]);
  expect(paths.items).toEqual(parent.normalizedResult.paths);
  expect(paths.pageSizes[1]).toBe(1);
  expect(paths.pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
  expect(paths.pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(paths.pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
});

it("keeps empty filters and past-end pages empty and exhausted", () => {
  const parent = buildTraceParent(["first", "second"]);
  const emptyFilter = projectAnalysisView(parent, {
    kind: "feature-trace",
    collection: "nodes",
    where: { kinds: [] },
    include_observations: false,
    offset: 0,
    limit: 64,
  });
  if (!emptyFilter.ok) throw emptyFilter.error;
  expect(emptyFilter.value).toMatchObject({
    kind: "feature-trace",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    },
  });
  const pastEnd = projectAnalysisView(parent, {
    kind: "feature-trace",
    collection: "seed_matches",
    offset: 10,
    limit: 64,
  });
  if (!pastEnd.ok) throw pastEnd.error;
  expect(pastEnd.value).toMatchObject({
    kind: "feature-trace",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 2,
      next_offset: null,
      exhausted: true,
    },
  });
});
