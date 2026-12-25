import { expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "../../domain/javascript/javascriptSemanticAnalysis.js";
import { createSemanticCallableOwnerLookup } from "./JavaScriptSemanticGraphProjection.js";
import { graphForJavaScript } from "../../../tests/fixtures/javascriptSemanticGraph.js";

it("records dynamic scope only at with and unshadowed direct eval", () => {
  const graph = graphForJavaScript(
    [
      "function inspect(host, source) {",
      "  with (host) { consume(target); }",
      "  eval(source);",
      "}",
      "function shadowed(eval, source) { eval(source); }",
      "function optional(source) { eval?.(source); }",
      "function indirect(source) { (0, eval)(source); }",
    ].join("\n"),
  );
  const inspect = graph.nodes.find(
    ({ label, kind }) => kind === "function" && label === "inspect",
  );
  if (inspect === undefined)
    throw new Error("Expected the containing function");
  const unknowns = graph.unknowns.filter(
    ({ reason }) => reason === "dynamic-scope",
  );
  expect(unknowns).toHaveLength(2);
  for (const [statement, line] of [
    ["with", 2],
    ["eval", 3],
  ] as const) {
    expect(unknowns).toContainEqual(
      expect.objectContaining({
        node_id: inspect.node_id,
        family: "data-flow",
        relation_kinds: ["reads", "writes"],
        detail: expect.stringContaining(`\`${statement}\``),
        evidence: expect.objectContaining({
          location: expect.objectContaining({
            available: true,
            value: expect.objectContaining({
              kind: "source-range",
              start: { line, column: 2 },
            }),
          }),
        }),
      }),
    );
  }
});

it("uses the nearest retained callable outside its computed key and keeps the first tie", () => {
  const source =
    "function outer(key) { return { [key](value) { return value; } }; }";
  const ir = analyzeJavaScriptSemantics(source);
  const [outer, method] = ir.callables;
  if (!outer || !method?.computedKeyLocation)
    throw new Error("Expected a computed method");
  const graph = graphForJavaScript(source, ir);
  const functions = graph.nodes.filter((node) => node.kind === "function");
  const enclosing = functions.find((node) => node.label === "outer");
  const inner = functions.find((node) => node.label !== "outer");
  if (!enclosing || !inner) throw new Error("Expected both callable nodes");
  const nodes = new Map([
    [outer.callableId, enclosing],
    [method.callableId, inner],
  ]);
  const lookup = createSemanticCallableOwnerLookup(ir, nodes);
  expect(lookup(method.computedKeyLocation)).toBe(enclosing);
  expect(lookup(method.location)).toBe(inner);
  const tied = { ...outer, location: method.location };
  expect(
    createSemanticCallableOwnerLookup(
      { ...ir, callables: [tied, method] },
      nodes,
    )(method.location),
  ).toBe(enclosing);
  nodes.delete(method.callableId);
  expect(lookup(method.location)).toBe(enclosing);
});
