import { expect, it } from "vitest";
import { graphForJavaScript } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import { queryJavaScriptSemanticGraph } from "../../domain/javascript/javascriptSemanticQuery.js";
import { resolveJavaScriptSemanticQuerySeeds } from "../../domain/javascript/javascriptSemanticQueryIdentity.js";
import {
  javaScriptSemanticQueryInputSchema,
  type JavaScriptSemanticQueryInput,
} from "../../domain/javascript/javascriptSemanticQuerySchemas.js";
import { parseJavaScriptSource } from "../../domain/javascript/javascriptSourceParser.js";
import { analyzeParsedJavaScriptSemanticsSteps } from "../../domain/javascript/javascriptSemanticAnalysis.js";
import { completeSemanticSteps } from "../../domain/javascript/javascriptSemanticTraversal.js";

const base = "https://example.test";
const withBase = (body: string) =>
  graphForJavaScript(`const base = "${base}"; ${body}`);
const forwardFrom = (
  graph: ReturnType<typeof graphForJavaScript>,
  seed: JavaScriptSemanticQueryInput["seed"],
) =>
  queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed,
      direction: "forward-influence",
    }),
  );

const trace = (body: string) =>
  forwardFrom(withBase(body), { kind: "literal", value: base });

it.each([
  ["declaration", 'const url = base + "/x"; fetch(url);'],
  ["assignment", 'let url; url = base + "/x"; fetch(url);'],
  ["nested operator", 'const url = (base + "/x") + "/y"; fetch(url);'],
  ["call argument", 'fetch(base + "/x");'],
  ["template", "fetch(`${base}/x`);"],
])("follows transformed input to a %s without opt-in", (_name, body) => {
  const result = trace(body);
  expect(result.nodes.map((node) => node.label)).toContain("argument 0");
  expect(result.relations.some((edge) => edge.relation === "influences")).toBe(
    true,
  );
});

const dynamicCall = expect.objectContaining({
  reason: "dynamic-call",
  family: "data-flow",
  relation_kinds: ["influences"],
});
it.each([
  'const url = wrap(base + "/x"); fetch(url);',
  'const obj = { url: wrap(base + "/x") }; fetch(obj.url);',
  'function address() { return wrap(base + "/x"); }',
  'consume(wrap(base + "/x"));',
])("keeps dynamic call return influence unknown: %s", (body) => {
  const result = trace(body);
  expect(result.status).not.toBe("found");
  expect(result.unknowns).toContainEqual(dynamicCall);
});

it("does not report an unused dynamic call result as a missing value", () => {
  const result = trace('consume(base + "/x");');
  expect(result.unknowns).not.toContainEqual(dynamicCall);
});

it("bounds operator production before graph admission and reports truncation", () => {
  const expressions = Array.from({ length: 500 }, () => "${base}").join("");
  const source = `const base = "value"; const value = \`${expressions}\`;`;
  const parsed = parseJavaScriptSource(source, "app.js");
  if (parsed === null) throw new Error("Expected parsed source");
  const ir = completeSemanticSteps(
    analyzeParsedJavaScriptSemanticsSteps(parsed, "import", 4),
  );
  expect(ir.expressionFlowsTruncated).toBe(true);
  expect(ir.expressionFlows.length).toBeLessThanOrEqual(4);
  expect(
    ir.expressionFlows.reduce((count, flow) => count + flow.operands.length, 0),
  ).toBeLessThanOrEqual(4);
  expect(ir.coverage).toMatchObject({ status: "partial", omittedCount: null });
  expect(graphForJavaScript(source, ir).coverage.truncated).toBe(true);
});

it("follows a transformed return expression", () => {
  const result = trace('function address() { return base + "/x"; }');
  expect(result.nodes.map((node) => node.label)).toContain("return");
});

it("does not treat a deferred callback body as an enclosing call argument value", () => {
  const graph = graphForJavaScript(
    'const base = "https://example.test"; consume(() => base + "/x");',
  );
  const base = graph.nodes.find(
    (node) => node.kind === "binding" && node.label === "base",
  );
  const argument = graph.nodes.find(
    (node) => node.kind === "expression" && node.label === "argument 0",
  );
  expect(base).toBeDefined();
  expect(argument).toBeDefined();
  const result = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "literal", value: "https://example.test" },
      direction: "forward-influence",
      include_ambiguous_dynamic_edges: true,
    }),
  );
  expect(result.nodes.map((node) => node.node_id)).not.toContain(
    argument?.node_id,
  );
});

it.each(['"/unique"', "`/unique`"])(
  "seeds an exact literal operand %s and reaches the receiving argument",
  (operand) => {
    const graph = graphForJavaScript(
      `const prefix = "root"; const path = prefix + ${operand}; fetch(path);`,
    );
    const result = forwardFrom(graph, { kind: "literal", value: "/unique" });
    expect(result.nodes.map((node) => node.label)).toContain("argument 0");
  },
);

it("marks a short-circuited operand as conditional without claiming alias identity", () => {
  const graph = graphForJavaScript(
    'const base = "unique"; const maybe = ready && base; fetch(maybe);',
  );
  const conditional = graph.relations.filter(
    (edge) =>
      edge.relation === "influences" && edge.properties.conditional === true,
  );
  expect(conditional).toHaveLength(1);
  expect(
    graph.nodes.find((node) => node.node_id === conditional[0]?.source_node_id)
      ?.label,
  ).toBe("base");
});

it.each([
  'const url = format(base) + "/x"; fetch(url);',
  'const url = (touch(base), "fixed"); fetch(url);',
])(
  "reports uncertainty on a read inside an unsupported operand: %s",
  (body) => {
    const result = trace(body);
    expect(result.status).toBe("partial");
    expect(
      result.unknowns.some((unknown) =>
        unknown.detail.includes("unmodeled operator operand"),
      ),
    ).toBe(true);
  },
);

it.each([
  'function answer() { return "return-only"; }',
  'const answer = () => "return-only";',
])("seeds a literal returned directly: %s", (source) => {
  const graph = graphForJavaScript(source);
  const result = forwardFrom(graph, { kind: "literal", value: "return-only" });
  expect(result.summary.total_seed_matches).toBeGreaterThan(0);
  expect(result.nodes.map((node) => node.label)).toContain("return");
});

it("marks a logical assignment's transformed input conditional", () => {
  const graph = graphForJavaScript(
    'const base = "unique"; let value; value ||= base + "/x";',
  );
  const conditional = graph.relations.find(
    (edge) =>
      edge.relation === "influences" &&
      edge.properties.conditional === true &&
      graph.nodes.find((node) => node.node_id === edge.target_node_id)
        ?.label === "value",
  );
  expect(conditional).toBeDefined();
});

it.each([
  ["initializer", 'const url = (0, base + "/x"); fetch(url);'],
  ["argument", 'fetch((0, base + "/x"));'],
])(
  "unwraps pure sequence wrappers in %s influence without false unknowns",
  (_label, body) => {
    const result = trace(body);
    expect(result.nodes.map((node) => node.label)).toContain("argument 0");
    expect(
      result.relations.some((edge) => edge.relation === "influences"),
    ).toBe(true);
    expect(
      result.unknowns.some(
        (unknown) =>
          unknown.detail.includes("operator operand") ||
          unknown.detail.includes("operator result"),
      ),
    ).toBe(false);
  },
);

it.each([
  ["numeric prefix", "fetch((0, base));"],
  ["undefined prefix", "fetch((undefined, base));"],
])(
  "resolves identifier alias and reaches default forward influence across %s sequence argument",
  (_label, body) => {
    const graph = withBase(body);
    const argumentNode = graph.nodes.find(
      (node) => node.label === "argument 0",
    );
    if (argumentNode === undefined) throw new Error("Expected argument 0 node");
    const aliasEdges = graph.relations.filter(
      (edge) =>
        edge.relation === "aliases" &&
        edge.target_node_id === argumentNode.node_id,
    );
    expect(aliasEdges).toHaveLength(1);
    const sourceNode = graph.nodes.find(
      (node) => node.node_id === aliasEdges[0]?.source_node_id,
    );
    expect(sourceNode?.label).toBe("base");
    expect(aliasEdges[0]?.resolution).toBe("resolved");
    const forward = forwardFrom(graph, { kind: "literal", value: base });
    expect(forward.nodes.map((node) => node.label)).toContain("argument 0");
    expect(forward.unknowns).toEqual([]);
  },
);

it("keeps impure sequence call arguments conservative without resolved alias shortcuts", () => {
  const graph = withBase("fetch((sideEffect(), base));");
  const argumentNode = graph.nodes.find((node) => node.label === "argument 0");
  if (argumentNode === undefined) throw new Error("Expected argument 0 node");
  expect(
    graph.relations.some(
      (edge) =>
        edge.relation === "aliases" &&
        edge.target_node_id === argumentNode.node_id &&
        edge.resolution === "resolved",
    ),
  ).toBe(false);
  const forward = forwardFrom(graph, { kind: "literal", value: base });
  expect(forward.status).toBe("partial");
  expect(
    forward.unknowns.some(
      (unknown) =>
        unknown.family === "data-flow" && unknown.reason === "unknown-value",
    ),
  ).toBe(true);
});

it("scopes return aliases to the unwrapped pure sequence value without spurious undefined edges", () => {
  const graph = graphForJavaScript(
    "function f(x) { return (undefined, x); } function g(y) { return (sideEffect(), y); }",
  );
  const returnNodes = graph.nodes.filter((node) => node.kind === "return-site");
  expect(returnNodes).toHaveLength(2);
  const fNode = graph.nodes.find(
    (node) => node.kind === "function" && node.label === "f",
  );
  const gNode = graph.nodes.find(
    (node) => node.kind === "function" && node.label === "g",
  );
  const pureReturn = returnNodes.find(
    (node) => node.function_node_id === fNode?.node_id,
  );
  const impureReturn = returnNodes.find(
    (node) => node.function_node_id === gNode?.node_id,
  );
  if (pureReturn === undefined || impureReturn === undefined)
    throw new Error("Expected two return nodes");
  const pureAliases = graph.relations.filter(
    (edge) =>
      edge.relation === "aliases" && edge.target_node_id === pureReturn.node_id,
  );
  expect(pureAliases).toHaveLength(1);
  expect(pureAliases[0]?.resolution).toBe("resolved");
  expect(
    graph.nodes.find((node) => node.node_id === pureAliases[0]?.source_node_id)
      ?.label,
  ).toBe("x");
  expect(
    graph.relations.some(
      (edge) =>
        edge.relation === "aliases" &&
        edge.target_node_id === impureReturn.node_id &&
        edge.resolution === "resolved",
    ),
  ).toBe(false);
});

it.each([
  ["numeric prefix", "(0, base)"],
  ["undefined prefix", "(undefined, base)"],
])(
  "traces forward influence through unwrapped pure sequence initializer aliases (%s)",
  (_label, initializer) => {
    const graph = graphForJavaScript(
      `const base = "unique"; const alias = ${initializer}; fetch(alias);`,
    );
    const baseNode = graph.nodes.find(
      (node) => node.kind === "binding" && node.label === "base",
    );
    const aliasNode = graph.nodes.find(
      (node) => node.kind === "binding" && node.label === "alias",
    );
    if (baseNode === undefined || aliasNode === undefined)
      throw new Error("Expected base and alias binding nodes");
    const aliasInputs = graph.relations.filter(
      (edge) =>
        edge.relation === "aliases" &&
        edge.target_node_id === aliasNode.node_id,
    );
    expect(aliasInputs).toHaveLength(1);
    expect(aliasInputs[0]?.resolution).toBe("resolved");
    expect(
      graph.nodes.find(
        (node) => node.node_id === aliasInputs[0]?.source_node_id,
      )?.label,
    ).toBe("base");
    const fromBase = forwardFrom(graph, {
      kind: "semantic-node",
      node_id: baseNode.node_id,
    });
    expect(fromBase.status).toBe("found");
    expect(fromBase.unknowns).toEqual([]);
    expect(fromBase.nodes.map((node) => node.label)).toEqual(
      expect.arrayContaining(["base", "alias", "argument 0"]),
    );
    expect(fromBase.nodes.some((node) => node.label === "undefined")).toBe(
      false,
    );
    const fromLiteral = forwardFrom(graph, {
      kind: "literal",
      value: "unique",
    });
    expect(fromLiteral.unknowns).toEqual([]);
    expect(fromLiteral.nodes.map((node) => node.label)).toEqual(
      expect.arrayContaining(["alias", "argument 0"]),
    );
    const dynamicGraph = graphForJavaScript(
      `function wrap(base) { const alias = ${initializer}; fetch(alias); }`,
    );
    const paramNode = dynamicGraph.nodes.find(
      (node) => node.kind === "parameter" && node.label === "base",
    );
    if (paramNode === undefined) throw new Error("Expected base parameter");
    const fromParam = forwardFrom(dynamicGraph, {
      kind: "semantic-node",
      node_id: paramNode.node_id,
    });
    expect(fromParam.nodes.map((node) => node.label)).toEqual(
      expect.arrayContaining(["alias", "argument 0"]),
    );
  },
);

it.each([
  [
    "side-effecting prefix",
    'const base = "unique"; const alias = (sideEffect(), base); fetch(alias);',
  ],
  [
    "shadowed undefined prefix",
    'let undefined = "shadow"; const base = "unique"; const alias = (undefined, base); fetch(alias);',
  ],
])(
  "keeps %s sequence initializer aliases conservative without direct alias shortcuts",
  (_label, source) => {
    const graph = graphForJavaScript(source);
    const baseNode = graph.nodes.find(
      (node) => node.kind === "binding" && node.label === "base",
    );
    const aliasNode = graph.nodes.find(
      (node) => node.kind === "binding" && node.label === "alias",
    );
    if (baseNode === undefined || aliasNode === undefined)
      throw new Error("Expected base and alias binding nodes");
    expect(
      graph.relations.some(
        (edge) =>
          edge.relation === "aliases" &&
          edge.target_node_id === aliasNode.node_id,
      ),
    ).toBe(false);
    const fromBase = forwardFrom(graph, {
      kind: "semantic-node",
      node_id: baseNode.node_id,
    });
    expect(fromBase.status).toBe("partial");
    expect(
      fromBase.unknowns.some((unknown) => unknown.reason === "unknown-value"),
    ).toBe(true);
  },
);

it("keeps older call-site literal evidence searchable when argument literals are absent", () => {
  const graph = graphForJavaScript('consume("only-direct");');
  const legacy = {
    ...graph,
    nodes: graph.nodes.filter(
      (node) =>
        node.properties.literal_argument_call_site_node_id === undefined,
    ),
  };
  const seeds = resolveJavaScriptSemanticQuerySeeds(
    legacy,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "literal", value: "only-direct" },
      direction: "forward-influence",
    }),
  );
  const call = graph.nodes.find((node) => node.kind === "call-site");
  expect(seeds).toEqual([call?.node_id]);
});

it("does not treat literals inside a spread or deferred callback as direct arguments", () => {
  const graph = graphForJavaScript(
    'consume(...["spread-only"], () => "deferred-only");',
  );
  for (const value of ["spread-only", "deferred-only"]) {
    const result = forwardFrom(graph, { kind: "literal", value });
    expect(
      result.nodes.filter(
        (node) =>
          node.properties.literal_argument_call_site_node_id !== undefined,
      ),
    ).toEqual([]);
  }
});

it.each([
  'const obj = { url: base + "/x" }; fetch(obj.url);',
  'const values = [base + "/x"]; fetch(values[0]);',
])("reports unknown when a consumer boundary is unmodeled: %s", (body) => {
  const result = trace(body);
  expect(result.status).not.toBe("found");
  expect(result.unknowns.length).toBeGreaterThan(0);
});

it("does not reuse an outer literal for the same text in a nested function", () => {
  const graph = graphForJavaScript(
    'const suffix = "end"; const value = true ? "token" : () => "token" + suffix;',
  );
  const tokens = graph.nodes.filter(
    (node) => node.kind === "literal" && node.properties.value === "token",
  );
  expect(tokens.length).toBeGreaterThan(1);
  const inner = tokens.find((node) => node.function_node_id !== null);
  const outer = tokens.find((node) => node.function_node_id === null);
  if (inner === undefined || outer === undefined)
    throw new Error("Expected separate outer and nested token literals");
  expect(inner.identity.source_range).not.toEqual(outer.identity.source_range);
  const traced = forwardFrom(graph, {
    kind: "semantic-node",
    node_id: outer.node_id,
  });
  expect(traced.nodes.map((node) => node.node_id)).not.toContain(inner.node_id);
});

it("does not send an ignored literal argument to the call result", () => {
  const graph = graphForJavaScript(
    'function ignore(x) { return "safe"; } const result = ignore("token");',
  );
  const resultBinding = graph.nodes.find(
    (node) => node.kind === "binding" && node.label === "result",
  );
  if (resultBinding === undefined) throw new Error("Expected result binding");
  const forward = forwardFrom(graph, { kind: "literal", value: "token" });
  expect(forward.nodes.some((node) => node.kind === "call-site")).toBe(true);
  expect(forward.nodes.map((node) => node.node_id)).not.toContain(
    resultBinding.node_id,
  );
  const backward = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "semantic-node", node_id: resultBinding.node_id },
      direction: "backward-provenance",
    }),
  );
  expect(
    backward.nodes.some(
      (node) =>
        node.properties.value === "token" ||
        node.properties.literal_argument_value === "token",
    ),
  ).toBe(false);
  expect(backward.nodes.some((node) => node.properties.value === "safe")).toBe(
    true,
  );
});

it("keeps conditional binding candidates distinct from operand occurrences", () => {
  const graph = graphForJavaScript('export const choice = flag ? 1 : "1";');
  const choices = graph.nodes.filter(
    (node) =>
      node.kind === "literal" &&
      (node.properties.value === 1 || node.properties.value === "1"),
  );
  expect(choices).toHaveLength(4);
  expect(
    new Set(
      choices.map((node) =>
        JSON.stringify([node.properties.value, node.identity.source_range]),
      ),
    ).size,
  ).toBe(4);
});

it("links each repeated operator literal to its own expression", () => {
  const count = 1_200;
  const declarations = Array.from(
    { length: count },
    (_, index) => `const item${String(index)} = input + "/item";`,
  );
  const graph = graphForJavaScript(
    `const input = "root";\n${declarations.join("\n")}`,
  );
  const literals = new Map(
    graph.nodes
      .filter(
        (node) => node.kind === "literal" && node.properties.value === "/item",
      )
      .map((node) => [node.node_id, node.identity.source_range?.start.line]),
  );
  expect(literals.size).toBe(count);
  const operators = new Map(
    graph.nodes
      .filter((node) => node.properties.operator === "+")
      .map((node) => [node.node_id, node.identity.source_range?.start.line]),
  );
  const links = graph.relations.filter(
    (edge) =>
      edge.relation === "influences" && literals.has(edge.source_node_id),
  );
  expect(links).toHaveLength(count);
  expect(new Set(links.map((edge) => edge.source_node_id)).size).toBe(count);
  expect(
    links.every(
      (edge) =>
        operators.get(edge.target_node_id) ===
        literals.get(edge.source_node_id),
    ),
  ).toBe(true);
});
