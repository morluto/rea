import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { z } from "zod";

import { traceApplicationFeatureEvidence } from "../../../src/application/javascript/JavaScriptApplicationWorkflowService.js";
import { traceJavaScriptSemanticsEvidence } from "../../../src/application/javascript/JavaScriptSemanticTraceService.js";
import {
  applicationFeatureSeedSchema,
  applicationFeatureTraceResultSchema,
} from "../../../src/domain/javascript/javascriptFeatureTraceSchemas.js";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { findApplicationFeatureSeeds } from "../../../src/domain/javascript/javascriptFeatureSeed.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptFixture } from "../../support/javascriptApplicationScope.js";

type FeatureSeed = z.input<typeof applicationFeatureSeedSchema>;
type Trace = z.infer<typeof applicationFeatureTraceResultSchema>;
type SeedScenario = {
  readonly name: string;
  readonly seed: FeatureSeed;
  readonly expected: {
    readonly nodeId: string;
    readonly basis: "node-id" | "property";
  } | null;
};

const createSeedScenarios = (
  graph: z.infer<typeof javascriptApplicationAnalysisResultSchema>["graph"],
): SeedScenario[] => {
  const notificationRoute = graph.nodes.find(
    (node) =>
      node.kind === "endpoint" &&
      node.observations.some(
        ({ properties }) =>
          properties.endpoint_kind === "route" &&
          properties.value === "/accounts/preferences/notifications",
      ),
  );
  const tinyRoute = graph.nodes.find(
    (node) =>
      node.kind === "endpoint" &&
      node.observations.some(
        ({ properties }) =>
          properties.endpoint_kind === "route" && properties.value === "/tiny",
      ),
  );
  const labeledNode = graph.nodes.find((node) =>
    node.observations.some(
      ({ label }) => label !== null && label !== node.node_id,
    ),
  );
  if (notificationRoute === undefined || tinyRoute === undefined)
    throw new Error(
      "Expected literal route endpoints in the application graph",
    );
  if (labeledNode === undefined)
    throw new Error("Expected a labeled node in the application graph");
  const label = labeledNode.observations.find(
    ({ label: value }) => value !== null && value !== labeledNode.node_id,
  )?.label;
  if (label === undefined || label === null)
    throw new Error("Expected the selected graph node to have a display label");

  const id = labeledNode.node_id;
  return [
    {
      name: "node ID contains prefix",
      seed: { kind: "node-id", value: id.slice(0, 24), match: "contains" },
      expected: { nodeId: id, basis: "node-id" },
    },
    {
      name: "node ID exact ignores case by default",
      seed: { kind: "node-id", value: id.toUpperCase(), match: "exact" },
      expected: { nodeId: id, basis: "node-id" },
    },
    {
      name: "node ID exact can be case sensitive",
      seed: {
        kind: "node-id",
        value: id.toUpperCase(),
        match: "exact",
        case_sensitive: true,
      },
      expected: null,
    },
    {
      name: "node ID never falls back to a display label",
      seed: { kind: "node-id", value: label, match: "exact" },
      expected: null,
    },
    {
      name: "generated route label exact",
      seed: {
        kind: "route",
        value: "route endpoint",
        match: "exact",
        case_sensitive: true,
      },
      expected: null,
    },
    {
      name: "generated route label substring",
      seed: { kind: "route", value: "route", match: "contains" },
      expected: null,
    },
    {
      name: "preserved long route exact",
      seed: {
        kind: "route",
        value: "/accounts/preferences/notifications",
        match: "exact",
      },
      expected: { nodeId: notificationRoute.node_id, basis: "property" },
    },
    {
      name: "preserved route substring",
      seed: {
        kind: "route",
        value: "/accounts/preferences",
        match: "contains",
      },
      expected: { nodeId: notificationRoute.node_id, basis: "property" },
    },
    {
      name: "short preserved route exact",
      seed: { kind: "route", value: "/tiny", match: "exact" },
      expected: { nodeId: tinyRoute.node_id, basis: "property" },
    },
  ];
};

const analyzeFixture = async (root: string) => {
  const evidence = await analyzeJavaScriptFixture(root);
  return {
    evidence,
    result: javascriptApplicationAnalysisResultSchema.parse(
      evidence.normalized_result,
    ),
  };
};

const trace = (retained: unknown, seed: FeatureSeed, page?: object) => {
  const [indexed, supplied] = [
    retained,
    JSON.parse(JSON.stringify(retained)) as unknown,
  ].map((application) => {
    const traced = traceApplicationFeatureEvidence({
      application,
      seed,
      direction: "both",
      ...page,
    });
    if (!traced.ok) throw traced.error;
    return traced.value;
  });
  if (indexed === undefined || supplied === undefined)
    throw new Error("Expected both traces");
  expect(supplied.result).toEqual(indexed.result);
  return indexed;
};

const traceSemantics = (application: unknown, query: object) => {
  const traced = traceJavaScriptSemanticsEvidence({ application, query });
  if (!traced.ok) throw traced.error;
  return traced.value.result;
};

const expectTrace = (traced: Trace, scenario: SeedScenario): void => {
  if (scenario.expected === null) {
    expect(traced.seed_matches).toEqual([]);
    expect(traced.summary.matched_seeds).toBe(0);
    expect(traced.coverage.status).toBe("no-match");
    return;
  }
  expect(traced.seed_matches).toHaveLength(1);
  expect(traced.seed_matches[0]).toMatchObject({
    node_id: scenario.expected.nodeId,
    basis: scenario.expected.basis,
  });
  expect(traced.summary.matched_seeds).toBe(1);
  expect(traced.coverage.status).toBe("complete-within-source");
  if (scenario.seed.kind === "node-id")
    expect(traced.seed_matches[0]).toMatchObject({
      basis: "node-id",
      field: "node_id",
    });
  else
    expect(traced.seed_matches[0]?.field).toMatch(
      /\.properties\.(value|path)$/u,
    );
};

it("discovers and traces direct call argument literals", async () => {
  const root = await createTestTempDirectory("rea-call-literal-");
  await writeFile(
    join(root, "module.js"),
    'client.rpc("proc_named", 7, false, unknown);\n',
  );
  const { evidence, result } = await analyzeFixture(root);
  const callSite = result.semantic_graph.nodes.find(
    (node) =>
      node.kind === "call-site" &&
      Array.isArray(node.properties.arguments) &&
      node.properties.arguments.some(
        (entry) =>
          entry !== null &&
          typeof entry === "object" &&
          !Array.isArray(entry) &&
          entry.value === "proc_named",
      ),
  );
  if (callSite === undefined)
    throw new Error("Expected retained call argument");
  const { result: feature } = trace(evidence, {
    kind: "string",
    value: "proc_named",
    match: "exact",
  });
  expect(feature.semantic_discovery?.matches).toContainEqual({
    node_id: callSite.node_id,
    kind: "call-site",
    trace_seed: { kind: "semantic-node", node_id: callSite.node_id },
  });
  const argument = result.semantic_graph.nodes.find(
    (node) =>
      node.kind === "expression" &&
      node.properties.literal_argument_value === "proc_named" &&
      node.properties.literal_argument_call_site_node_id === callSite.node_id,
  );
  if (argument === undefined) throw new Error("Expected literal argument node");
  expect(
    traceSemantics(evidence, {
      seed: { kind: "literal", value: "proc_named" },
      direction: "forward-influence",
    }),
  ).toMatchObject({
    seed_node_ids: expect.arrayContaining([argument.node_id]),
    nodes: expect.arrayContaining([
      expect.objectContaining({ node_id: callSite.node_id }),
    ]),
  });
});

it("discovers semantic-only labels with a paged follow-up", async () => {
  const root = await createTestTempDirectory("rea-feature-semantic-label-");
  await writeFile(
    join(root, "module.js"),
    "function uniqueSemanticCandidate(uniqueSemanticCandidate) { return uniqueSemanticCandidate; }\nuniqueSemanticCandidate(1);\n",
  );
  const { evidence, result } = await analyzeFixture(root);
  const seed = applicationFeatureSeedSchema.parse({
    kind: "string",
    value: "uniqueSemanticCandidate",
    match: "exact",
    case_sensitive: true,
  });
  expect(findApplicationFeatureSeeds(result.graph.nodes, seed)).toEqual([]);
  const expected = result.semantic_graph.nodes.filter(
    (node) => node.label === seed.value,
  );
  expect(expected.length).toBeGreaterThan(0);
  const first = trace(evidence, seed, {
    semantic_page: { offset: 0, limit: 1 },
  }).result;
  expect(first.coverage.status).toBe("no-match");
  expect(first.semantic_discovery).toMatchObject({
    source_graph_id: result.semantic_graph.graph_id,
    source_coverage: result.semantic_graph.coverage.status,
    total: expected.length,
    offset: 0,
    limit: 1,
    next_offset: expected.length > 1 ? 1 : null,
    matches: [{ node_id: expected[0]?.node_id, kind: expected[0]?.kind }],
  });
  const second = trace(evidence, seed, {
    semantic_page: { offset: 1, limit: 1 },
  }).result;
  expect(second.semantic_discovery).toMatchObject({
    total: expected.length,
    offset: 1,
    matches: expected
      .slice(1, 2)
      .map(({ node_id, kind }) => ({ node_id, kind })),
  });
  for (const [kind, value, total] of [
    ["exact", "uniqueSemantic", 0],
    ["contains", "uniqueSemantic", expected.length],
  ] as const)
    expect(
      trace(evidence, { ...seed, match: kind, value }).result.semantic_discovery
        ?.total,
      kind,
    ).toBe(total);
  const match = first.semantic_discovery?.matches[0];
  if (match === undefined) throw new Error("Expected semantic match");
  expect(
    traceSemantics(evidence, {
      seed: match.trace_seed,
      direction: "backward-provenance",
    }),
  ).toMatchObject({
    seed_node_ids: [match.node_id],
  });
});

it("matches feature seeds against node IDs and preserved route values", async () => {
  const root = await createTestTempDirectory("rea-feature-seed-selection-");
  await writeFile(
    join(root, "routes.js"),
    `const notificationRoute = { path: "/accounts/preferences/notifications" };\nconst tinyRoute = { path: "/tiny" };\nmodule.exports = { notificationRoute, tinyRoute };\n`,
  );
  const { evidence, result } = await analyzeFixture(root);
  for (const scenario of createSeedScenarios(result.graph))
    expectTrace(trace(evidence, scenario.seed).result, scenario);
});

it("normalizes API seed defaults before deriving matching and missing trace identities", async () => {
  const root = await createTestTempDirectory("rea-feature-seed-defaults-");
  await writeFile(
    join(root, "preload.js"),
    `
      const { contextBridge } = require("electron");
      contextBridge.exposeInMainWorld("desktop", { openProject: () => true });
    `,
  );
  const { evidence } = await analyzeFixture(root);
  for (const value of ["openProject", "missingProject"]) {
    const seed = { kind: "api" as const, value };
    const explicit = { ...seed, match: null, case_sensitive: false };
    const omitted = trace(evidence, seed);
    expect(omitted.evidence, value).toEqual(trace(evidence, explicit).evidence);
    expect(omitted.result.seed).toEqual(explicit);
    if (value === "openProject")
      expect(omitted.result.summary.matched_seeds).toBeGreaterThan(0);
    else {
      expect(omitted.result.summary.matched_seeds).toBe(0);
      expect(omitted.result.coverage.status).toBe("no-match");
    }
  }
});
