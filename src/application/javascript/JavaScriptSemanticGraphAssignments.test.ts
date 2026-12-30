import { javaScriptSemanticQueryInputSchema } from "../../domain/javascript/javascriptSemanticQuerySchemas.js";
import { expect, it } from "vitest";
import { graphForJavaScript } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import { queryJavaScriptSemanticGraph } from "../../domain/javascript/javascriptSemanticQuery.js";

const traceLiteral = (
  graph: ReturnType<typeof graphForJavaScript>,
  value: string | number,
  ambiguous = true,
) =>
  queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "literal", value },
      direction: "forward-influence",
      ...(ambiguous ? { include_ambiguous_dynamic_edges: true } : {}),
    }),
  );

const assignments = (
  graph: Pick<ReturnType<typeof graphForJavaScript>, "nodes" | "relations">,
) => {
  const nodes = new Map(graph.nodes.map((node) => [node.node_id, node]));
  return graph.relations
    .filter((edge) => edge.properties.assignment_operator !== undefined)
    .map((edge) => ({
      operator: edge.properties.assignment_operator,
      resolution: edge.resolution,
      source: nodes.get(edge.source_node_id),
      target: nodes.get(edge.target_node_id),
    }));
};

const assignmentFacts = (graph: Parameters<typeof assignments>[0]) =>
  assignments(graph).map(({ source, operator, target, resolution }) => [
    source?.label,
    operator,
    target?.label,
    resolution,
  ]);

it("retains nested initializer literals as uncertain candidates after a dynamic-scope write", () => {
  const graph = graphForJavaScript(`
    const config = { nested: { flag: "before", items: ["inside"] }, stable: "unchanged" };
    with (env) { config.nested = replacement; }
  `);
  for (const [value, pointer] of [
    ["before", "/nested/flag"],
    ["inside", "/nested/items/0"],
  ] as const) {
    const trace = traceLiteral(graph, value);
    const slot = trace.nodes.find(
      (node) =>
        node.kind === "property-slot" &&
        node.properties.property_pointer === pointer,
    );
    expect(slot?.properties.presence).toBe("unknown-coverage");
    expect(trace.relations).toContainEqual(
      expect.objectContaining({
        target_node_id: slot?.node_id,
        relation: "defines",
        resolution: "candidate",
      }),
    );
    expect(
      trace.unknowns.some((unknown) => unknown.reason === "unknown-value"),
    ).toBe(true);
  }
});

it.each([
  ["speed", "=", "accel", "resolved"],
  ["state.speed", "=", "accel", "resolved"],
  ["state.speed", "||=", "accel", "candidate"],
  ["speed", "=", "(state.speed = accel)", "candidate"],
  ["speed", "=", "input.accel", "resolved"],
])(
  "traces assignment influence through %s %s %s",
  (output, operator, rhs, resolution) => {
    const graph = graphForJavaScript(`
      const accel = 0.001, input = { accel: 0.002 };
      let speed = 6;
      const state = { speed: 6 };
      export function update() { ${output} ${operator} ${rhs}; return ${output}; }
    `);
    const trace = traceLiteral(graph, rhs === "input.accel" ? 0.002 : 0.001);
    expect(trace.nodes.map((node) => node.label)).toEqual(
      expect.arrayContaining([
        output === "state.speed" ? "read:/speed" : "speed",
        "return",
      ]),
    );
    expect(assignmentFacts(trace)).toContainEqual([
      rhs === "input.accel" ? "read:/accel" : "accel",
      operator,
      output === "speed" ? "speed" : "write:/speed",
      resolution,
    ]);
  },
);

it("does not attribute deferred callback reads to an enclosing assignment", () => {
  const graph = graphForJavaScript(`
    const accel = 0.001;
    let callback;
    callback = () => accel;
  `);
  const trace = traceLiteral(graph, 0.001);
  expect(assignments(graph)).toEqual([]);
  expect(trace.nodes).not.toContainEqual(
    expect.objectContaining({ kind: "binding", label: "callback" }),
  );
});

it("retains both compound operands without assigning the RHS value to the destination", () => {
  const graph = graphForJavaScript(
    "const accel = 0.001; let speed = 6; speed += accel;",
  );
  const edges = assignments(graph).filter((edge) => edge.operator === "+=");
  expect(edges.map((edge) => edge.source?.label).sort()).toEqual([
    "accel",
    "speed",
  ]);
  const speed = graph.nodes.find(
    (node) => node.kind === "binding" && node.label === "speed",
  );
  expect(
    graph.unknowns.some(
      (item) =>
        item.node_id === speed?.node_id && item.reason === "unknown-value",
    ),
  ).toBe(true);
});

it("reaches a property write by default and keeps uncertain later reads opt-in", () => {
  const graph = graphForJavaScript(
    "const accel = 0.001; const state = {speed: 6}; function update() { state.speed += accel; return state.speed; }",
  );
  const trace = traceLiteral(graph, 0.001, false);
  expect(
    trace.nodes.some(
      (node) => node.kind === "property-slot" && node.label === "speed",
    ),
  ).toBe(true);
  expect(trace.nodes.map((node) => node.label)).not.toContain("read:/speed");
  expect(trace.unknowns.length).toBeGreaterThan(0);
  const expanded = traceLiteral(graph, 0.001);
  expect(expanded.nodes.map((n) => n.label)).toEqual(
    expect.arrayContaining(["read:/speed", "return"]),
  );
  expect(assignmentFacts(expanded)).toContainEqual([
    "accel",
    "+=",
    "write:/speed",
    "resolved",
  ]);
});

it.each([
  "const obj = { [speed = accel]() {} }; export function current() { return speed; }",
  "class Widget { [speed = accel]() {} } export function current() { return speed; }",
  "export function update() { const obj = { [speed = accel]() {} }; return speed; }",
])("retains assignments in computed keys for %s", (body) => {
  const graph = graphForJavaScript(
    `const accel = 0.001; let speed = 6; ${body}`,
  );
  expect(assignmentFacts(graph)).toContainEqual([
    "accel",
    "=",
    "speed",
    "resolved",
  ]);
  const trace = traceLiteral(graph, 0.001);
  expect(trace.nodes.map((node) => node.label)).toContain("return");
});

it("keeps assignments with the callable that evaluates them inside computed methods", () => {
  const graph = graphForJavaScript(`
    const accel = 0.001; let parameterSpeed = 6; let callbackSpeed = 6; let callback;
    const withDefault = { ["tick"](value = (parameterSpeed = accel)) { return parameterSpeed; } };
    const withKeyCallback = { [(() => { callbackSpeed = accel; return "tick"; })()]() {} };
    const withDeferredCallback = { [(callback = () => accel)]() {} };
  `);
  const writes = assignments(graph).filter((edge) => edge.operator === "=");
  expect(writes.map(({ target }) => target?.label).sort()).toEqual([
    "callbackSpeed",
    "parameterSpeed",
  ]);
  for (const { source, target } of writes) {
    expect(source?.label).toBe("accel");
    const owner = source?.function_node_id;
    if (owner == null) throw new Error("Expected an assignment owner");
    expect(target?.function_node_id).toBe(owner);
    expect(graph.nodes.find((node) => node.node_id === owner)).toMatchObject({
      kind: "function",
      identity: {
        source_range: {
          start: { line: target?.label === "parameterSpeed" ? 3 : 4 },
        },
      },
    });
  }
});
