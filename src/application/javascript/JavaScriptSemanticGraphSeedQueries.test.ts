import { javaScriptSemanticQueryInputSchema } from "../../domain/javascript/javascriptSemanticQuerySchemas.js";
import { expect, it } from "vitest";

import { graphForJavaScript } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import {
  JAVASCRIPT_SEMANTIC_ITEM_MAXIMUM,
  javaScriptSemanticCeilingCoverage,
} from "../../domain/javascript/javascriptAnalysisResourceControls.js";
import { queryJavaScriptSemanticGraph } from "../../domain/javascript/javascriptSemanticQuery.js";

it.each([
  "function read() { return this.speed; }",
  "class Game { read() { return this.config.speed; } }",
])(
  "matches retained slotless property accesses and their unknowns: %s",
  (source) => {
    const graph = graphForJavaScript(source);
    const accesses = graph.nodes.filter(
      ({ kind, properties }) =>
        kind === "expression" &&
        properties.property_slot_resolution === "unresolved" &&
        Array.isArray(properties.property_path) &&
        properties.property_path.at(-1) === "speed",
    );
    expect(accesses.length).toBeGreaterThan(0);
    const trace = queryJavaScriptSemanticGraph(
      graph,
      javaScriptSemanticQueryInputSchema.parse({
        seed: { kind: "property", name: "speed" },
        direction: "forward-influence",
      }),
    );
    expect(trace.seed_node_ids).toEqual(
      accesses.map(({ node_id }) => node_id).sort(),
    );
    const relevant = graph.unknowns.filter(({ node_id }) =>
      accesses.some((node) => node.node_id === node_id),
    );
    expect(relevant.length).toBeGreaterThan(0);
    expect(trace.unknowns.map(({ unknown_id }) => unknown_id)).toEqual(
      expect.arrayContaining(relevant.map(({ unknown_id }) => unknown_id)),
    );
    expect(
      queryJavaScriptSemanticGraph(
        graph,
        javaScriptSemanticQueryInputSchema.parse({
          seed: { kind: "property", name: "absent" },
          direction: "forward-influence",
        }),
      ).seed_node_ids,
    ).toEqual([]);
  },
);

it("keeps resolved property seeds on their slot without duplicating access occurrences", () => {
  const graph = graphForJavaScript(
    "const state = { speed: 1 }; const result = state.speed;",
  );
  const trace = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "property", name: "speed" },
      direction: "backward-provenance",
    }),
  );
  expect(trace.seed_node_ids).toHaveLength(1);
  expect(
    graph.nodes.find(({ node_id }) => node_id === trace.seed_node_ids[0])?.kind,
  ).toBe("property-slot");
});

it("matches a numeric literal seed by value whatever the source spelling", () => {
  const graph = graphForJavaScript(
    "function tick() {} setInterval(tick, 3e4);",
  );
  const trace = (value: number | string) =>
    queryJavaScriptSemanticGraph(
      graph,
      javaScriptSemanticQueryInputSchema.parse({
        seed: { kind: "literal", value },
        direction: "forward-influence",
      }),
    );
  expect(trace(30000).seed_node_ids.length).toBeGreaterThan(0);
  const text = trace("30000");
  expect(text.seed_node_ids).toEqual([]);
  expect(text.limitations).toContainEqual(
    expect.stringContaining("pass value 30000"),
  );
  expect(trace("0".repeat(4096) + "30000").limitations).toEqual(
    text.limitations,
  );
  for (const value of ["lineWidth", "1e999"]) {
    expect(
      trace(value).limitations.some((line) =>
        line.includes("String seeds match string literals only"),
      ),
    ).toBe(false);
  }
});

it("says that an unmatched seed can lie past a node retention ceiling", () => {
  const source = Array.from(
    { length: 40 },
    (_, index) =>
      `const value${String(index)} = { width: ${String(index)} }.width;`,
  ).join("\n");
  const query = javaScriptSemanticQueryInputSchema.parse({
    seed: { kind: "property", name: "absent" },
    direction: "forward-influence",
  });
  const graph = graphForJavaScript(source, undefined, { fileNodes: 8 });
  const truncated = queryJavaScriptSemanticGraph(graph, query);
  expect(truncated.seed_node_ids).toEqual([]);
  expect(truncated.status).toBe("partial");
  expect(truncated.limitations).toContainEqual(
    expect.stringContaining(
      "No seed matched, and semantic node retention stopped at max_semantic_nodes_per_file 8",
    ),
  );

  expect(truncated.limitations).toContainEqual(
    expect.stringContaining(
      "Raise max_semantic_nodes_per_file within the bounds",
    ),
  );

  for (const perFile of [false, true]) {
    const { controls } = javaScriptSemanticCeilingCoverage(
      "nodes",
      JAVASCRIPT_SEMANTIC_ITEM_MAXIMUM,
      8,
      { total: true, perFile },
    );
    const capped = queryJavaScriptSemanticGraph(
      { ...graph, coverage: { ...graph.coverage, controls: [...controls] } },
      query,
    );
    const hint = capped.limitations.find((line) =>
      line.startsWith("No seed matched"),
    );
    expect(hint).toContain(
      `retention stopped at max_semantic_nodes ${String(JAVASCRIPT_SEMANTIC_ITEM_MAXIMUM)}`,
    );
    expect(hint).not.toContain("Raise max_semantic_nodes ");
    if (perFile)
      expect(hint).toContain(
        "Raise max_semantic_nodes_per_file within the bounds",
      );
    else expect(hint).not.toContain("Raise");
  }

  const complete = queryJavaScriptSemanticGraph(
    graphForJavaScript(source),
    query,
  );
  expect(
    complete.limitations.some((line) => line.startsWith("No seed matched")),
  ).toBe(false);
});
