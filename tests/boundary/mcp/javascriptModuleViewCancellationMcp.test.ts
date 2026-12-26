import { expect, it, vi } from "vitest";
import {
  analysisViewBindJavaScriptGraphs,
  analysisViewJavaScriptAnalysis,
  analysisViewJavaScriptEvidence,
} from "../../fixtures/analysisView.js";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import * as mapLists from "../../../src/domain/appendToMapList.js";
import * as mapSets from "../../../src/domain/addToMapSet.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  createJavaScriptApplicationEdge,
  createJavaScriptApplicationGraph,
  createJavaScriptApplicationNode,
} from "../../../src/domain/javascript/javascriptApplicationGraph.js";

it.each(["cold modules", "warm importers", "many paths"] as const)(
  "stops scanning %s when MCP cancels the module view",
  async (mode) => {
    const base = analysisViewJavaScriptAnalysis();
    const [target] = base.graph.nodes;
    const observation = target?.observations[0];
    if (target === undefined || observation === undefined)
      throw new Error("Missing target module");
    const scanSize = 520;
    const manyPaths = mode === "many paths";
    const pathsOf = (index: number) =>
      manyPaths
        ? Array.from(
            { length: scanSize },
            (_, pathIndex) => `src/shared-${String(pathIndex)}.js`,
          )
        : [`src/importer-${String(index)}.js`];
    const importers = Array.from(
      { length: manyPaths ? 1 : scanSize },
      (_, index) => {
        const sha256 = (index + 1).toString(16).padStart(64, "0");
        return createJavaScriptApplicationNode({
          kind: "javascript-asset",
          identity: {
            strategy: "content-digest",
            stability: "global-exact",
            sha256,
          },
          observations: pathsOf(index).map((path) => ({
            label: path,
            properties: { path },
            evidence: {
              ...observation.evidence,
              artifact: {
                available: true,
                artifact_id: `art_${sha256}`,
                sha256,
              },
              location: {
                available: true,
                value: { kind: "artifact-path", path },
              },
            },
          })),
        });
      },
    );
    const graph = createJavaScriptApplicationGraph({
      schema: "JavaScriptApplicationGraph",
      root_node_ids: [target.node_id],
      nodes: [target, ...importers],
      edges: importers.map((importer) =>
        createJavaScriptApplicationEdge({
          relation: "imports",
          source_node_id: importer.node_id,
          target_node_id: target.node_id,
          properties: {},
          evidence: observation.evidence,
        }),
      ),
      coverage: base.graph.coverage,
      limitations: [],
    });
    const parent = analysisViewJavaScriptEvidence(
      analysisViewBindJavaScriptGraphs(base, graph),
    );
    const { client, session } = await connectRetainedFacts();
    expect(session.recordEvidence(parent).ok).toBe(true);
    const source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    };
    const page = { kind: "page", collection: "modules", offset: 0, limit: 1 };
    const query = {
      kind: "javascript",
      collection: "modules",
      projection: "references",
      where: { imports_node_id: target.node_id },
      offset: 0,
      limit: 1,
    };
    const request = (view: Record<string, unknown>) => ({
      name: "inspect_analysis_view",
      arguments: { source, view },
    });
    if (mode !== "cold modules") {
      const warm = await client.callTool(
        request(manyPaths ? { kind: "summary" } : page),
      );
      if (warm.isError) throw new Error(JSON.stringify(warm.content));
    }
    const importerQuery = mode === "warm importers";
    const selected = importerQuery ? query : page;
    const expectedTotal = importers.length + (importerQuery ? 0 : 1);
    const before = session.investigationStatistics().evidence_records;
    const controller = new AbortController();
    let visits = 0;
    const markVisit = () => {
      if (++visits === 1) setImmediate(() => controller.abort());
    };
    const append = mapLists.appendToMapList;
    const add = mapSets.addToMapSet;
    const nodeIndex = vi
      .spyOn(mapLists, "appendToMapList")
      .mockImplementation((...args) => {
        if (mode === "cold modules" && args[1] === "javascript-asset")
          markVisit();
        return append(...args);
      });
    const importerIndex = vi
      .spyOn(mapSets, "addToMapSet")
      .mockImplementation((...args) => {
        if (mode === "warm importers" && args[2] === target.node_id)
          markVisit();
        return add(...args);
      });
    const addPath = Set.prototype.add;
    const pathIndex = vi
      .spyOn(Set.prototype, "add")
      .mockImplementation(function (this: Set<unknown>, value) {
        if (
          manyPaths &&
          typeof value === "string" &&
          value.startsWith("src/shared-")
        )
          markVisit();
        return addPath.call(this, value);
      });
    const observed = observeToolCall("inspect_analysis_view", { kind: "none" });
    try {
      const outcome = await client
        .callTool(request(selected), { signal: controller.signal })
        .then(
          () => "fulfilled",
          () => "cancelled",
        );
      expect.soft(outcome).toBe("cancelled");
      await observed.settled(
        new Promise<never>(() => undefined),
        "cancelled module view",
      );
      expect.soft(visits).toBeGreaterThan(0);
      expect.soft(visits).toBeLessThan(manyPaths ? scanSize : expectedTotal);
      expect.soft(observed.replies).toHaveLength(0);
      expect
        .soft(session.investigationStatistics().evidence_records)
        .toBe(before);
    } finally {
      controller.abort();
      observed.restore();
      nodeIndex.mockRestore();
      importerIndex.mockRestore();
      pathIndex.mockRestore();
    }
    const reply = await client.callTool(request(selected));
    if (reply.isError) throw new Error(JSON.stringify(reply.content));
    const result = parseEvidence(reply.structuredContent).normalized_result;
    const [first] = importerQuery
      ? graph.nodes.filter(({ node_id }) => node_id !== target.node_id)
      : graph.nodes;
    const entry = { node_id: first?.node_id };
    expect(result).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      ...(importerQuery ? { rows: [entry] } : { items: [entry] }),
      coverage: {
        total: expectedTotal,
        next_offset: 1,
      },
    });
    if (manyPaths) {
      const [importer] = importers;
      const path = importer?.observations.at(-1)?.properties.path;
      if (importer === undefined || typeof path !== "string")
        throw new Error("Missing final observed path");
      const filtered = await client.callTool(
        request({ ...query, where: { path } }),
      );
      if (filtered.isError) throw new Error(JSON.stringify(filtered.content));
      expect(
        parseEvidence(filtered.structuredContent).normalized_result,
      ).toMatchObject({
        rows: [{ node_id: importer.node_id, path }],
        coverage: { total: 1, exhausted: true },
      });
    }
  },
);
