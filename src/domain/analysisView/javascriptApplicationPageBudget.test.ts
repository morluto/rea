import { expect, it } from "vitest";
import { analysisViewJavaScriptAnalysis } from "../../../tests/fixtures/analysisView.js";
import { freezeJsonSnapshot } from "../immutableJson.js";
import {
  createJavaScriptApplicationGraph,
  createJavaScriptApplicationNode,
} from "../javascript/javascriptApplicationGraph.js";
import { createJavaScriptSemanticGraph } from "../javascript/javascriptSemanticGraph.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";

const buildParent = (
  specs: readonly {
    readonly path: string;
    readonly payload: string;
    readonly groupTag?: string;
    readonly kind?: "javascript-asset" | "route";
    readonly sha256?: string;
  }[],
  sealed = true,
) => {
  const base = analysisViewJavaScriptAnalysis();
  const templateNode = base.graph.nodes[0]!;
  const templateObs = templateNode.observations[0]!;
  const extraNodes = specs.map((spec, index) => {
    const sha256 =
      spec.sha256 ?? String((index % 9) + 1).repeat(63) + String(index % 10);
    return createJavaScriptApplicationNode({
      kind: spec.kind ?? "javascript-asset",
      identity:
        spec.kind === "route"
          ? {
              strategy: "canonical-path",
              stability: "artifact-version",
              path: spec.path,
              artifact_sha256: sha256,
            }
          : {
              strategy: "content-digest",
              stability: "global-exact",
              sha256,
            },
      observations: [
        {
          label: spec.path,
          properties: {
            path: spec.path,
            payload: spec.payload,
            groupTag: spec.groupTag ?? `tag-${String(index)}`,
          },
          evidence: {
            ...templateObs.evidence,
            artifact: {
              available: true,
              artifact_id: `art_${sha256}`,
              sha256,
            },
            location: {
              available: true,
              value: { kind: "artifact-path", path: spec.path },
            },
          },
        },
      ],
    });
  });
  const nodes = [templateNode, ...extraNodes];
  const graph = createJavaScriptApplicationGraph({
    schema: "JavaScriptApplicationGraph",
    root_node_ids: [templateNode.node_id],
    nodes,
    edges: [],
    coverage: base.graph.coverage,
    limitations: [],
  });
  const { graph_id: _gid, ...semantic } = base.semantic_graph;
  const result = {
    ...base,
    graph,
    semantic_graph: createJavaScriptSemanticGraph({
      ...semantic,
      application_graph_id: graph.graph_id,
    }),
  };
  return {
    predicateType: "rea.javascript-application-analysis",
    evidenceId: `ev_${"a".repeat(64)}`,
    operation: "analyze_javascript_application",
    normalizedResult: sealed ? freezeJsonSnapshot(result) : result,
    subject: {
      identity: {
        kind: "directory",
        algorithm: "rea-directory-tree",
        version: 1,
        sha256: base.root_artifact_sha256,
      },
      name: "app",
      local_path: base.input_path,
    },
    limitations: [],
    ...(sealed ? { sealedResult: true } : {}),
  } satisfies AnalysisViewParent;
};

type GraphNodes = ReturnType<typeof createJavaScriptApplicationGraph>["nodes"];

const factIdentities = (nodes: GraphNodes) =>
  nodes.flatMap(({ node_id, observations }) =>
    observations.map(({ observation_id }) =>
      expect.objectContaining({ node_id, observation_id }),
    ),
  );

const moduleIdentities = (nodes: GraphNodes) =>
  nodes.map(({ node_id }) => expect.objectContaining({ node_id }));

const exactGroupRows = (tags: readonly string[]) =>
  [...[...tags].sort().map((groupTag) => ({ groupTag })), {}].map(
    (properties) => ({ properties, observation_count: 1, node_count: 1 }),
  );

const collectPages = (
  parent: AnalysisViewParent,
  buildView: (offset: number) => AnalysisViewRequest,
  expectedTotal: number,
  enforceByteBudget = true,
) => {
  const rows: unknown[] = [];
  const offsets: Array<number | null> = [];
  const pageSizes: number[] = [];
  const pageBytes: number[] = [];
  let next: number | null = 0;
  while (next !== null) {
    const projected = projectAnalysisView(parent, buildView(next));
    if (!projected.ok) throw projected.error;
    const result = projected.value;
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (enforceByteBudget)
      expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    expect(result.view_digest).toMatch(/^[a-f0-9]{64}$/u);
    if (result.coverage === null) throw new Error("Expected page coverage");
    expect(result.coverage.total).toBe(expectedTotal);
    const items: readonly unknown[] =
      "rows" in result && Array.isArray(result.rows)
        ? result.rows
        : result.kind === "page"
          ? result.items
          : [];
    expect(items.length).toBeGreaterThan(0);
    rows.push(...items);
    pageSizes.push(items.length);
    pageBytes.push(bytes);
    next = result.coverage.next_offset;
    offsets.push(next);
    expect(offsets.length).toBeLessThanOrEqual(expectedTotal);
  }
  return { rows, offsets, pageSizes, pageBytes };
};

it("splits indexed, multi-bucket, and property-filtered javascript-facts pages under byte budget", () => {
  const specs = Array.from({ length: 16 }, (_, index) => ({
    path: `src/file-${String(index).padStart(2, "0")}.js`,
    payload: `p${String(index)}:${"x".repeat(90_000)}`,
    groupTag: "kept",
  }));
  const sealedParent = buildParent(specs, true);
  const graphNodes = sealedParent.normalizedResult.graph.nodes;
  const selectedPaths = specs.map(({ path }) => path);
  const selectedFacts = factIdentities(
    graphNodes.filter(({ observations }) =>
      observations.some(
        ({ label }) => label !== null && selectedPaths.includes(label),
      ),
    ),
  );
  // 1. Unfiltered indexed scan (sealed immutable graph index)
  const indexed = collectPages(
    sealedParent,
    (offset) => ({
      kind: "javascript-facts",
      where: {},
      property_keys: ["payload"],
      include_available_property_keys: false,
      offset,
      limit: 64,
    }),
    17,
  );
  expect(indexed.offsets.length).toBeGreaterThan(1);
  expect(indexed.rows).toEqual(factIdentities(graphNodes));

  // 2. Multi-bucket indexed selection across the requested paths
  const multiBucket = collectPages(
    sealedParent,
    (offset) => ({
      kind: "javascript-facts",
      where: {
        paths: selectedPaths,
      },
      property_keys: ["payload"],
      include_available_property_keys: false,
      offset,
      limit: 64,
    }),
    16,
  );
  expect(multiBucket.offsets.length).toBeGreaterThan(1);
  expect(multiBucket.rows).toEqual(selectedFacts);

  // 3. Property-filtered unindexed scan path
  const propertyFiltered = collectPages(
    buildParent(specs, false),
    (offset) => ({
      kind: "javascript-facts",
      where: { properties: [{ key: "groupTag", values: ["kept"] }] },
      property_keys: ["payload"],
      include_available_property_keys: false,
      offset,
      limit: 64,
    }),
    16,
  );
  expect(propertyFiltered.offsets.length).toBeGreaterThan(1);
  expect(propertyFiltered.rows).toEqual(multiBucket.rows);
});

it("splits javascript-fact-groups, javascript module references, and module page views under byte budget", () => {
  const specs = Array.from({ length: 16 }, (_, index) => ({
    path: `src/mod-${String(index).padStart(2, "0")}-${"m".repeat(80_000)}.js`,
    payload: "small",
    groupTag: `group-${String(index).padStart(2, "0")}-${"g".repeat(90_000)}`,
  }));
  const parent = buildParent(specs, true);

  const groups = collectPages(
    parent,
    (offset) => ({
      kind: "javascript-fact-groups",
      where: {},
      group_by: ["groupTag"],
      offset,
      limit: 256,
    }),
    17,
  );
  expect(groups.offsets.length).toBeGreaterThan(1);
  expect(groups.rows).toEqual(
    exactGroupRows(specs.map(({ groupTag }) => groupTag)),
  );
  const expectedModules = moduleIdentities(parent.normalizedResult.graph.nodes);

  const refs = collectPages(
    parent,
    (offset) => ({
      kind: "javascript",
      collection: "modules",
      projection: "references",
      where: {},
      offset,
      limit: 64,
    }),
    17,
  );
  expect(refs.offsets.length).toBeGreaterThan(1);
  expect(refs.rows).toEqual(expectedModules);

  const modules = collectPages(
    parent,
    (offset) => ({
      kind: "page",
      collection: "modules",
      offset,
      limit: 64,
    }),
    17,
  );
  expect(modules.offsets.length).toBeGreaterThan(1);
  expect(modules.rows).toEqual(expectedModules);
});

it("returns an oversized first row alone across javascript-facts, javascript-fact-groups, javascript references, and module pages", () => {
  const template = analysisViewJavaScriptAnalysis().graph.nodes[0]!;
  const orderedDigests = Array.from({ length: 3 }, (_, index) => {
    const sha256 = String((index % 9) + 1).repeat(63) + String(index % 10);
    const probe = createJavaScriptApplicationNode({
      kind: "javascript-asset",
      identity: {
        strategy: "content-digest",
        stability: "global-exact",
        sha256,
      },
      observations: [
        {
          label: "probe",
          properties: {},
          evidence: template.observations[0]!.evidence,
        },
      ],
    });
    return { sha256, node_id: probe.node_id };
  })
    .sort((left, right) =>
      left.node_id < right.node_id ? -1 : left.node_id > right.node_id ? 1 : 0,
    )
    .map((entry) => entry.sha256);
  const oversizedPath = `src/oversized-${"p".repeat(1_200_000)}.js`;
  const specs = [
    {
      path: "src/head.js",
      payload: "head",
      groupTag: "g-a",
      sha256: orderedDigests[0]!,
    },
    {
      path: oversizedPath,
      payload: "b".repeat(1_200_000),
      groupTag: `g-m-${"c".repeat(1_200_000)}`,
      sha256: orderedDigests[1]!,
    },
    {
      path: "src/tail.js",
      payload: "tail",
      groupTag: "g-z",
      sha256: orderedDigests[2]!,
    },
  ];
  const parent = buildParent(specs);
  const graphNodes = parent.normalizedResult.graph.nodes;
  const bigIndex = graphNodes.findIndex((node) =>
    node.observations.some((obs) => obs.label === oversizedPath),
  );
  expect(bigIndex).toBeGreaterThan(0);
  expect(bigIndex).toBeLessThan(graphNodes.length - 1);

  const expectedModules = moduleIdentities(graphNodes);
  for (const [buildView, expectedBigIndex, expectedRows] of [
    [
      (offset: number): AnalysisViewRequest => ({
        kind: "javascript-facts",
        where: {},
        property_keys: ["payload"],
        include_available_property_keys: false,
        offset,
        limit: 64,
      }),
      bigIndex,
      factIdentities(graphNodes),
    ],
    [
      (offset: number): AnalysisViewRequest => ({
        kind: "javascript-fact-groups",
        where: {},
        group_by: ["groupTag"],
        offset,
        limit: 64,
      }),
      1,
      exactGroupRows(specs.map(({ groupTag }) => groupTag)),
    ],
    [
      (offset: number): AnalysisViewRequest => ({
        kind: "javascript",
        collection: "modules",
        projection: "references",
        where: {},
        offset,
        limit: 64,
      }),
      bigIndex,
      expectedModules,
    ],
    [
      (offset: number): AnalysisViewRequest => ({
        kind: "page",
        collection: "modules",
        offset,
        limit: 64,
      }),
      bigIndex,
      expectedModules,
    ],
  ] as const) {
    const result = collectPages(parent, buildView, 4, false);
    expect(result.offsets).toEqual([
      expectedBigIndex,
      expectedBigIndex + 1,
      null,
    ]);
    expect(result.rows).toEqual(expectedRows);
    expect(result.pageSizes[1]).toBe(1);
    expect(result.pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
    expect(result.pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    expect(result.pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  }
});

it("keeps empty filters and past-end pages empty and exhausted", () => {
  const parent = buildParent(
    [{ path: "src/only.js", payload: "only", groupTag: "g" }],
    true,
  );
  const emptyFilter = projectAnalysisView(parent, {
    kind: "javascript-facts",
    where: { kinds: [] },
    property_keys: ["payload"],
    include_available_property_keys: false,
    offset: 0,
    limit: 64,
  });
  if (!emptyFilter.ok) throw emptyFilter.error;
  expect(emptyFilter.value).toMatchObject({
    kind: "javascript-facts",
    rows: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    },
  });
  const pastEnd = projectAnalysisView(parent, {
    kind: "javascript",
    collection: "modules",
    projection: "references",
    where: {},
    offset: 99,
    limit: 64,
  });
  if (!pastEnd.ok) throw pastEnd.error;
  expect(pastEnd.value).toMatchObject({
    kind: "javascript",
    rows: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 2,
      next_offset: null,
      exhausted: true,
    },
  });
});

it("keeps retained source selection and cursors when fixed coverage exceeds the delivery allowance", () => {
  const base = buildParent([{ path: "src/a.js", payload: "retained" }], false);
  const sourceSelection = {
    requested_paths: Array.from(
      { length: 5_000 },
      (_, index) => `src/${String(index)}/${"x".repeat(240)}.js`,
    ),
    unselected_files: 0,
  };
  const parent = {
    ...base,
    normalizedResult: freezeJsonSnapshot({
      ...base.normalizedResult,
      source_selection: sourceSelection,
    }),
  };
  const views = [
    {
      kind: "javascript-facts",
      where: {},
      property_keys: [],
      include_available_property_keys: false,
      offset: 0,
      limit: 64,
    },
    {
      kind: "javascript-fact-groups",
      where: {},
      group_by: ["groupTag"],
      offset: 0,
      limit: 64,
    },
    {
      kind: "javascript",
      collection: "modules",
      projection: "references",
      where: {},
      offset: 0,
      limit: 64,
    },
  ] satisfies AnalysisViewRequest[];
  for (const view of views) {
    for (const [offset, examined, nextOffset] of [
      [0, 1, 1],
      [1, 1, null],
      [2, 0, null],
    ] as const) {
      const projected = projectAnalysisView(parent, { ...view, offset });
      if (!projected.ok) throw projected.error;
      const result = projected.value;
      expect(result).toMatchObject({
        source_coverage: { source_selection: sourceSelection },
        coverage: { total: 2, examined, next_offset: nextOffset },
      });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(
        ANALYSIS_VIEW_PAGE_BYTES,
      );
    }
  }
});
