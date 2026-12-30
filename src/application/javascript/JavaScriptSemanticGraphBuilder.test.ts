import {
  fitJavaScriptSemanticFileProjection,
  createJavaScriptSemanticGraphProjection,
  projectJavaScriptSemanticFileSteps,
} from "./JavaScriptSemanticGraphBuilder.js";
import { prepareFittedSemanticUnknowns } from "./JavaScriptSemanticGraphConstruction.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { JAVASCRIPT_ANALYSIS_RESOURCE_DEFAULTS } from "../../domain/javascript/javascriptAnalysisResourceControls.js";
import {
  javaScriptSemanticQueryInputSchema,
  type JavaScriptSemanticQueryInput,
} from "../../domain/javascript/javascriptSemanticQuerySchemas.js";
import {
  primitiveByteExpansionSource,
  primitiveCandidateExpansionExpression,
} from "../../../tests/fixtures/javascriptPrimitiveExpansion.js";
import { graphForJavaScript as graphFor } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import * as t from "@babel/types";
import { describe, expect, it } from "vitest";
import { aliasSelectionBudgetSource } from "../../../tests/fixtures/javascriptAliasSelectionBudget.js";

import type { JavaScriptArtifactFile } from "../../domain/javascript/javascriptArtifactFiles.js";
import { queryJavaScriptSemanticGraph } from "../../domain/javascript/javascriptSemanticQuery.js";
import {
  analyzeJavaScriptSemantics,
  analyzeParsedJavaScriptSemantics,
} from "../../domain/javascript/javascriptSemanticAnalysis.js";
import { parseJavaScriptSource } from "../../domain/javascript/javascriptSourceParser.js";
import { getterExpansionSource } from "../../../tests/fixtures/javascriptGetterExpansion.js";

const SHA256 = "a".repeat(64);

const queryFromNode = (
  graph: ReturnType<typeof graphFor>,
  node_id: string,
  options: Pick<
    JavaScriptSemanticQueryInput,
    "direction" | "allowed_relations"
  >,
) =>
  queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "semantic-node", node_id },
      ...options,
    }),
  );

it("retains direct call literals and resolves literal queries to their argument", () => {
  const source =
    'api.rpc("proc_0", 7, false, null, dynamic, ...values, `fixed`, -3);';
  const graph = graphFor(source);
  const call = graph.nodes.find(({ kind }) => kind === "call-site");
  const argumentsValue = call?.properties.arguments;
  expect(argumentsValue).toEqual([
    expect.objectContaining({
      index: 0,
      value: "proc_0",
      source_range: expect.any(Object),
    }),
    expect.objectContaining({ index: 1, value: 7 }),
    expect.objectContaining({ index: 2, value: false }),
    expect.objectContaining({ index: 3, value: null }),
    expect.objectContaining({ index: 6, value: "fixed" }),
    expect.objectContaining({ index: 7, value: -3 }),
  ]);
  if (call === undefined) throw new Error("Expected call site");
  const trace = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "literal", value: "proc_0" },
      direction: "forward-influence",
    }),
  );
  expect(trace.seed_node_ids).toHaveLength(1);
  expect(
    trace.nodes.find((node) => node.node_id === trace.seed_node_ids[0])?.label,
  ).toBe("argument 0");
  expect(trace.nodes.some((node) => node.node_id === call.node_id)).toBe(true);
});

it("reports the primitive byte bound when a direct argument is too large", () => {
  const source = `rpc(${JSON.stringify("x".repeat(175_000))});`;
  const graph = graphFor(source);
  const call = graph.nodes.find(({ kind }) => kind === "call-site");
  expect(call?.properties.arguments).toBeUndefined();
  expect(graph.coverage.status).not.toBe("complete");
  const unknown = graph.unknowns.find(
    (entry) =>
      entry.node_id === call?.node_id && entry.reason === "resource-limit",
  );
  expect(unknown?.detail).toMatch(/primitive string-byte budget exceeded/i);
  expect(
    graph.evidence_contexts.find(
      (entry) => entry.context_id === unknown?.evidence.context_id,
    ),
  ).toMatchObject({
    coverage: {
      limits: expect.arrayContaining([
        expect.objectContaining({
          name: "javascript_semantic_primitive_bytes",
        }),
      ]),
    },
  });
});

it("keeps a large call's graph within the worker record limit and reports omitted arguments", () => {
  const value = JSON.stringify("x".repeat(140_000));
  const source = `rpc(${Array.from({ length: 64 }, () => value).join(",")});`;
  const graph = graphFor(source);
  const call = graph.nodes.find(({ kind }) => kind === "call-site");
  if (call === undefined) throw new Error("Expected call site");
  const values = call.properties.arguments;
  expect(Array.isArray(values)).toBe(true);
  if (!Array.isArray(values)) throw new Error("Expected retained arguments");
  expect(values.length).toBeGreaterThan(0);
  expect(values.length).toBeLessThan(64);
  expect(
    Buffer.byteLength(`${JSON.stringify({ kind: "node", value: call })}\n`),
  ).toBeLessThanOrEqual(8 * 1024 * 1024);
  const unknown = graph.unknowns.find(
    (entry) =>
      entry.node_id === call.node_id &&
      entry.detail.includes("worker transfer record ceiling"),
  );
  expect(unknown).toMatchObject({ reason: "resource-limit" });
  expect(
    graph.evidence_contexts.find(
      (entry) => entry.context_id === unknown?.evidence.context_id,
    ),
  ).toMatchObject({
    coverage: {
      limits: expect.arrayContaining([
        expect.objectContaining({
          name: "javascript_analysis_transfer_record_bytes",
          value: 8 * 1024 * 1024,
        }),
      ]),
    },
  });
});

it("projects bounded alias selection as a resource-limit unknown", () => {
  const source = aliasSelectionBudgetSource();
  const ir = analyzeJavaScriptSemantics(source);
  const graph = graphFor(source, ir);
  expect(ir.coverage).toMatchObject({
    status: "partial",
    resourceLimits: ["alias-selections"],
  });
  const unknown = graph.unknowns.find(
    ({ reason, detail }) =>
      reason === "resource-limit" && /Alias selection expansion/u.test(detail),
  );
  expect(unknown).toBeDefined();
  expect(
    graph.evidence_contexts.find(
      ({ context_id }) => context_id === unknown?.evidence.context_id,
    ),
  ).toMatchObject({
    coverage: {
      limits: expect.arrayContaining([
        {
          name: "javascript_semantic_alias_selections",
          value: 512,
          unit: "items",
        },
      ]),
    },
  });
});

it.each([
  ["a bounded inline spread", "[...[1]]", 1, true],
  ["a backed inline spread", "[...[1]]", 2, false],
  [
    "an unsupported spread after a backed spread",
    "[...[1], ...opaque]",
    2,
    false,
  ],
  ["a second inline spread", "[...[1], ...[2]]", 2, true],
] as const)(
  "reports the alias selection limit only when it blocks %s",
  (_name, array, aliasSelections, bounded) => {
    const source = `export const answer = ${array};`;
    const ir = analyzeJavaScriptSemantics(source, {
      alias_selections: aliasSelections,
    });
    const graph = graphFor(source, ir);
    const unknown = graph.unknowns.find(
      ({ reason, detail }) =>
        reason === "resource-limit" &&
        /Alias selection expansion/u.test(detail),
    );
    if (bounded) {
      expect(ir.coverage).toMatchObject({
        status: "partial",
        resourceLimits: ["alias-selections"],
      });
      expect(unknown?.detail).toContain(
        `semantic_precision.alias_selections=${aliasSelections}`,
      );
    } else {
      expect(ir.coverage.resourceLimits ?? []).not.toContain(
        "alias-selections",
      );
      expect(unknown).toBeUndefined();
    }
  },
);

it.each([
  ["plain export", "const answer = 42; export { answer };", 0],
  ["aliased export", "const answer = 42; export { answer as result };", 0],
  ["declaration only", "const answer = 42;", 0],
  ["genuine assignment", "let answer = 0; answer = 1;", 1],
])(
  "projects writes only for actual writes: %s",
  (_name, source, writeCount) => {
    const graph = graphFor(source);
    const binding = graph.nodes.find(
      ({ kind, label }) => kind === "binding" && label === "answer",
    );
    if (binding === undefined) throw new Error("Expected answer binding");
    const writes = graph.relations.filter(
      ({ relation, target_node_id }) =>
        relation === "writes" && target_node_id === binding.node_id,
    );
    expect(writes).toHaveLength(writeCount);
    const exportReference = graph.nodes.find(
      ({ identity }) => identity.role_key === "reference:0:export:answer",
    );
    if (source.includes("export {")) expect(exportReference).toBeDefined();

    const trace = queryFromNode(graph, binding.node_id, {
      direction: "backward-provenance",
      allowed_relations: ["writes"],
    });
    expect(trace.status).toBe("found");
    expect(trace.summary).toMatchObject({
      total_seed_matches: 1,
      traversed_relations: writeCount,
    });
    expect(trace.relations).toHaveLength(writeCount);
  },
);

it("projects closure and direct interprocedural flow without execution", () => {
  const graph = graphFor(`
      const outer = 2;
      function add(value) { return value + outer; }
      const input = 40;
      const answer = add(input);
    `);

  const relations = new Set(graph.relations.map(({ relation }) => relation));
  for (const expected of [
    "argument-to-parameter",
    "calls",
    "captures",
    "defines",
    "reads",
    "returns-to-call",
  ] as const)
    expect(relations.has(expected)).toBe(true);
  expect(graph.limitations).toContainEqual(
    expect.stringMatching(/static.*syntax.*does not claim runtime execution/iu),
  );
  const parameter = graph.nodes.find(
    ({ kind, label }) => kind === "parameter" && label === "value",
  );
  if (parameter === undefined) throw new Error("Expected parameter node");
  const provenance = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "semantic-node", node_id: parameter.node_id },
      direction: "backward-provenance",
      include_ambiguous_dynamic_edges: true,
    }),
  );
  expect(provenance.relations.map(({ relation }) => relation)).toEqual(
    expect.arrayContaining([
      "aliases",
      "argument-to-parameter",
      "defines",
      "reads",
    ]),
  );
});

it.each([
  ["direct assignment", "source.count = 2;"],
  ["destructuring assignment", "[source.count] = [2];"],
  ["for-of head", "for (source.count of [4]) {}"],
  ["for-in head", "for (source.count in { key: true }) {}"],
  ["delete", "delete source.count;"],
])("projects a %s member target as a property write", (_name, statement) => {
  const graph = graphFor(`const source = { count: 1 }; ${statement}`);
  const operations = graph.nodes.filter(
    ({ properties }) => properties.operation_kind !== undefined,
  );
  expect(operations.map(({ label }) => label)).toEqual(["write:/count"]);
  const write = operations[0];
  if (write === undefined) throw new Error("Expected write operation node");
  expect(graph.relations).toContainEqual(
    expect.objectContaining({
      source_node_id: write.node_id,
      relation: "writes-property",
    }),
  );
  expect(graph.relations).not.toContainEqual(
    expect.objectContaining({
      source_node_id: write.node_id,
      relation: "reads-property",
    }),
  );
});

it("keeps a directly returned or passed property in backward provenance", () => {
  const source = `
    const settings = { index: "products" };
    function viaLocal() {
      const value = settings.index;
      return value;
    }
    function viaMember() {
      return settings.index;
    }
    function viaParen() {
      return (settings.index);
    }
    const arrow = () => settings.index;
    function take(value) { return value; }
    function added() { return settings.index + "!"; }
    const a = viaLocal();
    const b = viaMember();
    const direct = settings.index;
    const c = viaParen();
    const d = arrow();
    const e = take(settings.index);
    const g = take((settings.index));
    const kept = settings.index;
    const local = take(kept);
    const concatenated = added();
  `;
  const graph = graphFor(source);
  expect(graph.relations).toContainEqual(
    expect.objectContaining({ relation: "reads-property" }),
  );
  const provenance = (binding: string, candidates: boolean) => {
    const node = graph.nodes.find(
      (item) => item.kind === "binding" && item.label === binding,
    );
    if (node === undefined) throw new Error(`missing ${binding}`);
    const trace = queryJavaScriptSemanticGraph(
      graph,
      javaScriptSemanticQueryInputSchema.parse({
        seed: { kind: "semantic-node", node_id: node.node_id },
        direction: "backward-provenance",
        include_ambiguous_dynamic_edges: candidates,
      }),
    );
    return trace.nodes.some(
      (item) => item.kind === "literal" && item.properties.value === "products",
    );
  };
  for (const binding of ["a", "b", "direct", "c", "d", "e", "g", "local"]) {
    expect(provenance(binding, false), binding).toBe(true);
  }
  expect(provenance("concatenated", false)).toBe(false);
  expect(provenance("concatenated", true)).toBe(false);
});

it("retains the unresolved call frontier at the computed call site", () => {
  const graph = graphFor(
    [
      "const handlers = { ready() { return 1; } };",
      "const key = process.argv[2];",
      "handlers[key]();",
    ].join("\n"),
  );
  const module = graph.nodes.find(({ kind }) => kind === "module");
  if (module === undefined) throw new Error("Expected the containing module");
  expect(
    graph.unknowns.filter(({ reason }) => reason === "dynamic-call"),
  ).toMatchObject([
    {
      node_id: module.node_id,
      family: "call-flow",
      relation_kinds: ["calls"],
      candidate_node_ids: [],
      evidence: {
        location: {
          available: true,
          value: {
            kind: "source-range",
            source: "app.js",
            start: { line: 3, column: 0 },
          },
        },
      },
    },
  ]);
});

it("preserves derived string-byte limit reasons in semantic graph unknowns", () => {
  const graph = graphFor(primitiveByteExpansionSource());
  const answer = graph.nodes.find(
    ({ kind, label }) => kind === "binding" && label === "answer",
  );
  if (answer === undefined)
    throw new Error("Expected the derived value binding");
  expect(graph.unknowns).toContainEqual(
    expect.objectContaining({
      node_id: answer.node_id,
      family: "data-flow",
      relation_kinds: ["defines"],
      reason: "resource-limit",
      detail: expect.stringMatching(/primitive string-byte budget exceeded/i),
    }),
  );
});

it("retains primitive candidate exhaustion at the nested property slot", () => {
  const source = `const answer = { nested: { value: ${primitiveCandidateExpansionExpression()} } };`;
  const graph = graphFor(source);
  const slot = graph.nodes.find(
    ({ kind, properties }) =>
      kind === "property-slot" &&
      properties.property_pointer === "/nested/value",
  );
  if (slot === undefined) throw new Error("Expected the nested property slot");
  expect(
    graph.unknowns.filter(({ reason }) => reason === "resource-limit"),
  ).toMatchObject([
    {
      node_id: slot.node_id,
      family: "data-flow",
      relation_kinds: ["defines"],
      reason: "resource-limit",
      detail: expect.stringMatching(
        /primitive candidate budget exceeded.*Unknown value at property:\/nested\/value/iu,
      ),
    },
  ]);
});

it("preserves deep expression resource reasons through graph projection", () => {
  const source = "const answer = true;";
  const parsed = parseJavaScriptSource(source);
  const declaration = parsed?.program.body[0];
  const declarator = t.isVariableDeclaration(declaration)
    ? declaration.declarations[0]
    : undefined;
  if (parsed === null || !t.isVariableDeclarator(declarator))
    throw new Error("Expected parsed binding initializer");
  let expression: t.Expression = t.booleanLiteral(true);
  for (let index = 0; index < 5_000; index += 1)
    expression = t.unaryExpression("!", expression, true);
  declarator.init = expression;
  const graph = graphFor(source, analyzeParsedJavaScriptSemantics(parsed));

  expect(
    graph.unknowns.filter(({ reason }) => reason === "resource-limit"),
  ).toEqual([
    expect.objectContaining({
      reason: "resource-limit",
      detail: expect.stringMatching(/expression depth budget exceeded/i),
    }),
  ]);
});

it("keeps ambiguous interprocedural flow out of the default traversal", () => {
  const graph = graphFor(`
      function left(value) { return value; }
      function right(value) { return value; }
      const input = 1;
      const selected = Math.random() ? left : right;
      selected(input);
    `);
  const input = graph.nodes.find(
    ({ kind, label }) => kind === "binding" && label === "input",
  );
  if (input === undefined) throw new Error("Expected input binding");
  const query = {
    seed: { kind: "semantic-node" as const, node_id: input.node_id },
    direction: "forward-influence" as const,
    allowed_relations: [
      "reads" as const,
      "aliases" as const,
      "argument-to-parameter" as const,
    ],
  };
  const strict = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse(query),
  );
  expect(
    strict.relations.some(
      ({ relation }) => relation === "argument-to-parameter",
    ),
  ).toBe(false);
  expect(strict.status).toBe("ambiguous");
  const admitted = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      ...query,
      include_ambiguous_dynamic_edges: true,
    }),
  );
  expect(
    admitted.relations.filter(
      ({ relation }) => relation === "argument-to-parameter",
    ),
  ).toHaveLength(2);
  expect(admitted.status).toBe("ambiguous");
});

it("connects caller results, direct returns, parameters, and captures", () => {
  const graph = graphFor(`
      const outer = 2;
      function identity(value) { return value; }
      function readOuter() { return outer; }
      const input = 40;
      const output = identity(input);
    `);
  const binding = (label: string) =>
    graph.nodes.find(
      ({ kind, label: nodeLabel }) =>
        ["binding", "parameter"].includes(kind) && nodeLabel === label,
    );
  const output = binding("output");
  const input = binding("input");
  const outer = binding("outer");
  const readOuter = graph.nodes.find(
    ({ kind, label }) => kind === "function" && label === "readOuter",
  );
  if (
    output === undefined ||
    input === undefined ||
    outer === undefined ||
    readOuter === undefined
  )
    throw new Error("Expected semantic flow nodes");
  const provenance = queryFromNode(graph, output.node_id, {
    direction: "backward-provenance",
  });
  expect(provenance.nodes.map(({ node_id }) => node_id)).toContain(
    input.node_id,
  );
  const influence = queryFromNode(graph, outer.node_id, {
    direction: "forward-influence",
    allowed_relations: ["captures"],
  });
  expect(influence.nodes.map(({ node_id }) => node_id)).toContain(
    readOuter.node_id,
  );
  const capture = graph.relations.find(
    ({ relation }) => relation === "captures",
  );
  expect(capture?.evidence.location).toMatchObject({
    available: true,
    value: { kind: "source-range", source: "app.js" },
  });
  expect(capture?.evidence.location).not.toEqual(readOuter.evidence.location);
});

it("reports complete graph coverage for deeply nested static values", () => {
  const nesting = 40;
  const nestedValue =
    Array.from({ length: nesting }, () => "{ next: ").join("") +
    '"value"' +
    " }".repeat(nesting);
  const graph = graphFor(`const nested = ${nestedValue};`);
  expect(graph.coverage).toMatchObject({
    truncated: false,
    omitted_nodes: 0,
    omitted_relations: 0,
    limits: [],
  });
});

it("projects bounded Promise ownership and unresolved sources", () => {
  const graph = graphFor(`
      async function run(value) {
        const owned = new Promise((resolve) => resolve(value));
        await Promise.resolve(owned);
        Promise.resolve(value).then(work).finally(cleanup);
        value.then(work);
        return Promise.all([owned, Promise.resolve(value)]);
      }
    `);

  const relations = new Set(graph.relations.map(({ relation }) => relation));
  for (const expected of [
    "aggregates",
    "awaits",
    "chains",
    "creates-promise",
    "detaches-task",
    "owns",
    "returns-task",
  ] as const)
    expect(relations.has(expected)).toBe(true);
  expect(graph.nodes.filter(({ kind }) => kind === "promise")).not.toHaveLength(
    0,
  );
  expect(
    graph.nodes.find(
      ({ kind, properties }) =>
        kind === "promise" &&
        properties.method === "all" &&
        properties.ownership === "returned",
    ),
  ).toBeDefined();
  expect(
    graph.unknowns.some(
      ({ family, reason }) =>
        family === "promise-ownership" && reason === "ambiguous-target",
    ),
  ).toBe(true);
  expect(
    graph.coverage.families.find(
      ({ family }) => family === "promise-ownership",
    ),
  ).toMatchObject({ status: "partial" });
});

it("keeps duplicate function fingerprints ambiguous", () => {
  const graph = graphFor(`
      function first(value) { return value + 1; }
      function second(input) { return input + 1; }
    `);

  expect(graph.fingerprints).toHaveLength(2);
  const digest = graph.fingerprints[0]?.fingerprint_sha256;
  expect(digest).toBeDefined();
  expect(graph.fingerprints[1]?.fingerprint_sha256).toBe(digest);
  if (digest === undefined) throw new Error("Expected fingerprint");
  const query = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "function", fingerprint_sha256: digest },
      direction: "forward-influence",
    }),
  );
  expect(query.status).toBe("ambiguous");
  expect(query.summary.total_seed_matches).toBe(2);
});

it("selects analyzer-produced boundaries by their method field", () => {
  const graph = graphFor("const port = Number(process.env.PORT);");
  const boundary = graph.nodes.find(({ kind }) => kind === "boundary");
  if (boundary === undefined) throw new Error("Expected a boundary node");

  expect(boundary.properties).toMatchObject({
    boundary_kind: "coerce",
    field: "Number",
    method: "Number",
  });
  expect(
    queryJavaScriptSemanticGraph(
      graph,
      javaScriptSemanticQueryInputSchema.parse({
        seed: { kind: "boundary-field", field: "Number" },
        direction: "forward-influence",
      }),
    ),
  ).toMatchObject({
    seed_node_ids: [boundary.node_id],
    summary: { total_seed_matches: 1 },
  });
  expect(
    queryJavaScriptSemanticGraph(
      graph,
      javaScriptSemanticQueryInputSchema.parse({
        seed: { kind: "boundary-field", field: "missing-field" },
        direction: "forward-influence",
      }),
    ).summary.total_seed_matches,
  ).toBe(0);
});

it.each(["Number", "JSON.parse"])(
  "connects a resolved %s boundary to its assigned result and later read",
  (method) => {
    const graph = graphFor(
      `function parse(raw) { const n = ${method}(raw); return n; }`,
    );
    const boundary = graph.nodes.find(
      (node) => node.kind === "boundary" && node.label === method,
    );
    const binding = graph.nodes.find(
      (node) => node.kind === "binding" && node.label === "n",
    );
    const raw = graph.nodes.find(
      (node) => node.kind === "parameter" && node.label === "raw",
    );
    const read = graph.nodes.find((node) =>
      node.identity.role_key.endsWith("read:n"),
    );
    if (!boundary || !binding || !raw || !read)
      throw new Error("Expected boundary, input, result binding, and read");
    expect(graph.relations).toContainEqual(
      expect.objectContaining({
        source_node_id: boundary.node_id,
        target_node_id: binding.node_id,
        relation: "defines",
        resolution: "resolved",
      }),
    );
    const query = (
      nodeId: string,
      direction: "forward-influence" | "backward-provenance",
    ) =>
      queryFromNode(graph, nodeId, {
        direction,
      });
    expect(query(boundary.node_id, "forward-influence").nodes).toEqual(
      expect.arrayContaining([binding, read]),
    );
    expect(query(read.node_id, "backward-provenance").nodes).toEqual(
      expect.arrayContaining([boundary, raw]),
    );
  },
);

it.each([
  "function parse(raw) { const n = Number(raw) + 1; return n; }",
  "function parse(raw) { let n = 1; n += Number(raw); return n; }",
  "function parse(raw) { let n = 1; n ||= Number(raw); return n; }",
])(
  "does not treat a transformed or conditional boundary as its assigned value: %s",
  (source) => {
    const graph = graphFor(source);
    const boundary = graph.nodes.find((node) => node.kind === "boundary");
    const binding = graph.nodes.find(
      (node) => node.kind === "binding" && node.label === "n",
    );
    if (!boundary || !binding) throw new Error("Expected boundary and binding");
    expect(graph.relations).not.toContainEqual(
      expect.objectContaining({
        source_node_id: boundary.node_id,
        target_node_id: binding.node_id,
        relation: "defines",
      }),
    );
  },
);

it("keeps uncertain parser results as candidates and ignores shadowed coercions", () => {
  const graph = graphFor(`
    function run(raw, parser, Number) {
      const parsed = parser.parse(raw);
      const shadowed = Number(raw);
      return parsed;
    }
  `);
  const parser = graph.nodes.find(
    (node) => node.kind === "boundary" && node.label === "parse",
  );
  const parsed = graph.nodes.find(
    (node) => node.kind === "binding" && node.label === "parsed",
  );
  if (!parser || !parsed)
    throw new Error("Expected parser boundary and binding");
  expect(graph.relations).toContainEqual(
    expect.objectContaining({
      source_node_id: parser.node_id,
      target_node_id: parsed.node_id,
      relation: "defines",
      resolution: "candidate",
    }),
  );
  expect(
    graph.nodes.some(
      (node) => node.kind === "boundary" && node.label === "Number",
    ),
  ).toBe(false);
});

it("preserves getter expansion limits in semantic graph coverage", () => {
  const source = getterExpansionSource();
  const graph = graphFor(source, analyzeJavaScriptSemantics(source));
  const module = graph.nodes.find(({ kind }) => kind === "module");
  if (module === undefined) throw new Error("Expected module node");
  expect(
    graph.unknowns.filter(({ reason }) => reason === "resource-limit"),
  ).toEqual([
    expect.objectContaining({
      node_id: module.node_id,
      family: "data-flow",
      reason: "resource-limit",
      detail: expect.stringMatching(
        /getter expansion was conservatively bounded/i,
      ),
    }),
  ]);
  expect(graph.coverage.status).toBe("unknown");
});

it.each([
  "const value = consume(Promise.resolve(1));",
  "async function run() { await consume(Promise.resolve(1)); }",
  "function run() { return consume(Promise.resolve(1)); }",
  "const value = Promise.all([{ promise: Promise.resolve(1) }]);",
])(
  "does not claim direct Promise ownership through an enclosing expression: %s",
  (source) => {
    const graph = graphFor(source);
    const promise = graph.nodes.find(
      ({ kind, properties }) =>
        kind === "promise" && properties.method === "resolve",
    );
    expect(promise?.properties.ownership).toBe("unknown");
    expect(
      graph.relations.filter(
        ({ target_node_id, relation }) =>
          target_node_id === promise?.node_id &&
          ["owns", "awaits", "returns-task", "aggregates"].includes(relation),
      ),
    ).toEqual([]);
  },
);

it.each([
  "const routes = {'': 'HOME'}; const root = routes[''];",
  "const routes = {'': 'HOME'}; const {'': root} = routes;",
])(
  "preserves empty property identities with valid display labels: %s",
  (source) => {
    const graph = graphFor(source);
    expect(graph.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "property-slot",
          label: '""',
          properties: expect.objectContaining({ name: "" }),
        }),
      ]),
    );
    const root = graph.nodes.find(
      ({ kind, label }) => kind === "binding" && label === "root",
    );
    const literal = graph.nodes.find(
      ({ kind, identity, properties }) =>
        kind === "literal" &&
        properties.value === "HOME" &&
        identity.role_key.includes(":binding:root:"),
    );
    expect(literal).toBeDefined();
    expect(graph.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_node_id: literal?.node_id,
          target_node_id: root?.node_id,
          relation: "defines",
          resolution: "resolved",
        }),
      ]),
    );
  },
);
it("keeps exact empty environment keys distinct from dynamic keys", () => {
  const graph = graphFor(`
      const empty = process.env[''];
      const named = process.env.HOME;
      const dynamic = process.env[name];
    `);
  const sources = graph.nodes
    .filter(({ kind }) => kind === "config-source")
    .map(({ label, properties }) => ({ label, key: properties.key }));
  expect(sources).toEqual(
    expect.arrayContaining([
      { label: '""', key: "" },
      { label: "HOME", key: "HOME" },
      { label: "environment", key: null },
    ]),
  );
  expect(sources).toHaveLength(3);
});

it("labels exact empty method names without inventing computed names", () => {
  const graph = graphFor(`
      const target = {
        ['']() { return 42; },
        ['""']() { return 2; },
        [key]() { return 1; },
      };
    `);
  const functions = graph.nodes
    .filter(({ kind }) => kind === "function")
    .map(({ label, properties }) => ({ label, name: properties.name }));
  expect(functions).toEqual(
    expect.arrayContaining([
      { label: '""', name: "" },
      { label: '""', name: '""' },
    ]),
  );
  expect(
    functions.filter(({ label }) => label?.startsWith("[computed@")),
  ).toHaveLength(1);
});

it.each([
  "Promise.resolve(1)",
  "(Promise.resolve(1) as Promise<number>)",
  "(Promise.resolve(1) satisfies Promise<number>)",
  "Promise.resolve(1)!",
  "((Promise.resolve(1) as Promise<number>)!)",
  "(new Promise(resolve => resolve(1)) as Promise<number>)",
  "(Promise.all([Promise.resolve(1)]) as Promise<number[]>)",
  "(Promise.resolve(1).then(value => value) as Promise<number>)",
])("projects a traversable returned-task link for %s", (expression) => {
  const graph = graphFor(`const run = () => ${expression};`);
  const promise = graph.nodes.find(
    ({ kind, properties }) =>
      kind === "promise" && properties.ownership === "returned",
  );
  const relation = graph.relations.find(
    ({ relation: kind }) => kind === "returns-task",
  );
  expect(promise).toBeDefined();
  expect(relation).toMatchObject({
    target_node_id: promise?.node_id,
    resolution: "resolved",
  });
  const returnNode = graph.nodes.find(
    ({ node_id }) => node_id === relation?.source_node_id,
  );
  expect(returnNode?.kind).toBe("return-site");
  if (returnNode === undefined)
    throw new Error("Expected the linked return site");
  const query = queryFromNode(graph, returnNode.node_id, {
    direction: "forward-influence",
    allowed_relations: ["returns-task"],
  });
  expect(query.relations).toContainEqual(relation);
  expect(query.nodes.map(({ node_id }) => node_id)).toContain(promise?.node_id);
});

it("bounds semantic node projection and reports the ceiling in coverage", () => {
  const statements = Array.from(
    { length: 4_000 },
    (_, index) =>
      `const value${index} = { a: ${index}, b: [${index}, ${index + 1}] };`,
  ).join("\n");
  const graph = graphFor(statements);

  expect(graph.nodes.length).toBeLessThanOrEqual(
    JAVASCRIPT_ANALYSIS_RESOURCE_DEFAULTS.semanticNodes,
  );
  expect(graph.coverage.truncated).toBe(true);
  expect(graph.coverage.status).toBe("partial");
  expect(graph.coverage.omitted_nodes).toBeNull();
  expect(graph.coverage.omitted_relations).toBeNull();
  expect(
    graph.coverage.families.every(
      ({ omitted_relations }) => omitted_relations === null,
    ),
  ).toBe(true);
  expect(
    graph.coverage.limits.some(
      ({ name }) => name === "semantic_graph_node_ceiling",
    ),
  ).toBe(true);
  expect(graph.coverage.limits).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "max_semantic_nodes" }),
      expect.objectContaining({ name: "max_semantic_nodes_per_file" }),
    ]),
  );
  expect(graph.limitations.join("\n")).toContain(
    "max_semantic_nodes_per_file is 20000",
  );
  expect(graph.limitations.join("\n")).not.toContain(
    "max_semantic_nodes is 100000",
  );
  expect(graph.limitations.join("\n")).toContain("1 to 1000000");
  expect(graph.coverage.limits).toEqual(
    expect.arrayContaining([
      { name: "semantic_graph_node_ceiling", value: 100_000, unit: "items" },
      {
        name: "semantic_graph_file_node_ceiling",
        value: 20_000,
        unit: "items",
      },
      { name: "max_semantic_nodes", value: 100_000, unit: "items" },
      { name: "max_semantic_nodes_per_file", value: 20_000, unit: "items" },
    ]),
  );
});

const semanticApplication = {
  graph_id: `jag_${"b".repeat(64)}`,
  nodes: [],
};

const semanticFile = (path: string, value: string): JavaScriptArtifactFile => ({
  path,
  container_sha256: SHA256,
  sha256: SHA256,
  bytes: Buffer.byteLength(value),
  inventory_artifact_id: `art_${SHA256}`,
  kind: "javascript",
  unpacked: false,
  text: { included: true, value },
});

const finishSources = (
  limits: {
    readonly totalNodes: number;
    readonly fileNodes: number;
  },
  sources: readonly { readonly path: string; readonly text: string }[],
) => {
  const projection = createJavaScriptSemanticGraphProjection(limits);
  for (const source of sources)
    projection.projectFile(
      semanticFile(source.path, source.text),
      analyzeJavaScriptSemantics(source.text),
    );
  return projection.finish(SHA256, semanticApplication);
};

it("names only the node ceiling that stopped retention", () => {
  const references = (count: number) => "external;\n".repeat(count);
  const perFile = finishSources({ totalNodes: 10, fileNodes: 3 }, [
    { path: "only.js", text: references(5) },
  ]);
  expect(perFile.nodes).toHaveLength(3);
  expect(perFile.limitations.join("\n")).toContain(
    "max_semantic_nodes_per_file is 3",
  );
  expect(perFile.limitations.join("\n")).not.toContain(
    "max_semantic_nodes is 10",
  );
  expect(perFile.coverage.limits).toEqual(
    expect.arrayContaining([
      { name: "semantic_graph_node_ceiling", value: 10, unit: "items" },
      { name: "semantic_graph_file_node_ceiling", value: 3, unit: "items" },
      { name: "max_semantic_nodes", value: 10, unit: "items" },
      { name: "max_semantic_nodes_per_file", value: 3, unit: "items" },
    ]),
  );

  const skipped = finishSources({ totalNodes: 4, fileNodes: 10 }, [
    { path: "first.js", text: references(3) },
    { path: "second.js", text: references(3) },
  ]);
  expect(skipped.nodes).toHaveLength(4);
  expect(
    skipped.nodes.filter((node) => node.identity.module_path === "second.js"),
  ).toHaveLength(0);
  expect(skipped.limitations.join("\n")).toContain("max_semantic_nodes is 4");
  expect(skipped.limitations.join("\n")).not.toContain(
    "max_semantic_nodes_per_file is 10",
  );

  const remaining = finishSources({ totalNodes: 5, fileNodes: 4 }, [
    { path: "first.js", text: references(2) },
    { path: "second.js", text: references(3) },
  ]);
  expect(remaining.nodes).toHaveLength(5);
  expect(remaining.limitations.join("\n")).toContain("max_semantic_nodes is 5");
  expect(remaining.limitations.join("\n")).not.toContain(
    "max_semantic_nodes_per_file is 4",
  );

  const both = finishSources({ totalNodes: 5, fileNodes: 3 }, [
    { path: "first.js", text: references(5) },
    { path: "second.js", text: references(3) },
  ]);
  expect(both.nodes).toHaveLength(5);
  expect(both.limitations.join("\n")).toContain("max_semantic_nodes is 5");
  expect(both.limitations.join("\n")).toContain(
    "max_semantic_nodes_per_file is 3",
  );
  expect(both.limitations.join("\n")).toContain(
    "Set max_semantic_nodes and max_semantic_nodes_per_file",
  );
});

it("attributes an adopted file to the ceiling that bounded its offer", () => {
  const text = "external;\n".repeat(5);
  const projection = createJavaScriptSemanticGraphProjection({
    totalNodes: 10,
    fileNodes: 3,
  });
  const steps = projectJavaScriptSemanticFileSteps(
    semanticFile("adopted.js", text),
    analyzeJavaScriptSemantics(text),
    projection.remainingFileCapacity(),
  );
  projection.adoptFileProjection(completeSteps(steps));
  const finished = projection.finish(SHA256, semanticApplication);
  expect(finished.coverage.controls).toEqual([
    expect.objectContaining({
      parameter: "max_semantic_nodes_per_file",
      effective_value: 3,
      applies_at: "next_call",
    }),
  ]);
});

it("reports truncation only when a file exceeds its exact node budget", () => {
  const sources = [{ path: "exact.js", text: "first;\nsecond;\nthird;" }];
  const exact = finishSources({ totalNodes: 10, fileNodes: 4 }, sources);
  expect(exact.nodes).toHaveLength(4);
  expect(exact.coverage).toMatchObject({
    status: "unknown",
    truncated: false,
    omitted_nodes: 0,
    omitted_relations: 0,
    limits: [],
  });
  const exceeded = finishSources({ totalNodes: 10, fileNodes: 3 }, sources);
  const dropped = exact.nodes.filter(
    ({ identity }) => identity.source_range?.start.line === 3,
  );
  expect(dropped).toHaveLength(1);
  expect(exceeded.nodes.map(({ node_id }) => node_id)).toEqual(
    exact.nodes
      .filter((node) => node !== dropped[0])
      .map(({ node_id }) => node_id),
  );
  expect(exceeded.coverage).toMatchObject({
    status: "partial",
    truncated: true,
  });
  expect(exceeded.limitations.join("\n")).toContain(
    "max_semantic_nodes_per_file is 3",
  );
});

it("keeps full static property identities distinct through backward provenance", () => {
  const graph = graphFor(`
    const root = { a: { id: 'left' }, b: { id: 'right' }, 'a.id': 'dotted', '': { 'a/b~c': 'escaped' } };
    const left = root.a.id;
    const right = root['b']['id'];
    const missing = root.id;
    const dotted = root['a.id'];
    const escaped = root['']['a/b~c'];
  `);
  const slots = graph.nodes.filter(({ kind }) => kind === "property-slot");
  for (const [pointer, literal] of [
    ["/a/id", "left"],
    ["/b/id", "right"],
    ["/a.id", "dotted"],
    ["//a~1b~0c", "escaped"],
    ["/id", null],
  ]) {
    const slot = slots.find(
      ({ properties }) => properties.property_pointer === pointer,
    );
    if (slot === undefined) throw new Error(`Missing slot ${pointer}`);
    expect(slot.properties.presence).toBe(
      literal === null ? "absent" : "present",
    );
    const trace = queryFromNode(graph, slot.node_id, {
      direction: "backward-provenance",
      allowed_relations: ["defines"],
    });
    expect(
      trace.nodes
        .filter(({ kind }) => kind === "literal")
        .map(({ properties }) => properties.value),
    ).toEqual(literal === null ? [] : [literal]);
    const reads = graph.relations.filter(
      ({ source_node_id, relation }) =>
        source_node_id === slot.node_id && relation === "reads-property",
    );
    expect(reads).toHaveLength(1);
    expect(reads[0]?.resolution).toBe(
      literal === null ? "candidate" : "resolved",
    );
  }
});

it("targets nested writes and destructuring without inventing leaf-level root slots", () => {
  const graph = graphFor(`
    const root = { left: { id: 'before' }, right: { id: 'untouched' } };
    root.left.id = produce();
    const { right: { id: selected } } = root;
    const [first, missing] = [1, , 3];
  `);
  const rootSlots = graph.nodes.filter(
    ({ kind, properties }) =>
      kind === "property-slot" && properties.name === "id",
  );
  expect(
    rootSlots.map(({ properties }) => properties.property_pointer).sort(),
  ).toEqual(["/left/id", "/right/id"]);
  const left = rootSlots.find(
    ({ properties }) => properties.property_pointer === "/left/id",
  );
  const right = rootSlots.find(
    ({ properties }) => properties.property_pointer === "/right/id",
  );
  expect(left?.properties.presence).toBe("unknown-coverage");
  const write = graph.nodes.find(
    ({ kind, properties }) =>
      kind === "expression" && properties.operation_kind === "write",
  );
  expect(graph.relations).toContainEqual(
    expect.objectContaining({
      source_node_id: write?.node_id,
      target_node_id: left?.node_id,
      relation: "writes-property",
      resolution: "resolved",
    }),
  );
  const selected = graph.nodes.find(
    ({ kind, label }) => kind === "binding" && label === "selected",
  );
  expect(graph.relations).toContainEqual(
    expect.objectContaining({
      source_node_id: right?.node_id,
      target_node_id: selected?.node_id,
      relation: "destructures",
      resolution: "resolved",
    }),
  );
});

it("keeps dynamic intermediate receivers unresolved instead of selecting a static leaf", () => {
  const graph = graphFor(`
    const root = { id: 'root', a: { id: 'nested' } };
    const selected = root[key].id;
  `);
  expect(
    graph.relations.filter(({ relation }) => relation === "reads-property"),
  ).toEqual([]);
  expect(graph.unknowns).toContainEqual(
    expect.objectContaining({
      family: "object-flow",
      relation_kinds: ["reads-property"],
    }),
  );
  const selected = graph.nodes.find(
    ({ kind, label }) => kind === "binding" && label === "selected",
  );
  if (selected === undefined) throw new Error("Missing selected binding");
  const trace = queryFromNode(graph, selected.node_id, {
    direction: "backward-provenance",
    allowed_relations: ["defines"],
  });
  expect(trace.nodes.filter(({ kind }) => kind === "literal")).toEqual([]);
});

it.each([
  {
    initializer: "{}",
    path: "missing.id",
    pointer: "/missing/id",
    resolved: false,
  },
  {
    initializer: "{ a: null }",
    path: "a.id",
    pointer: "/a/id",
    resolved: false,
  },
  { initializer: "{ a: 1 }", path: "a.id", pointer: "/a/id", resolved: false },
  { initializer: "{ a: {} }", path: "a.id", pointer: "/a/id", resolved: true },
  { initializer: "{ a: [] }", path: "a[0]", pointer: "/a/0", resolved: true },
])(
  "admits a write only through a retained container receiver: $initializer.$path",
  ({ initializer, path, pointer, resolved }) => {
    const graph = graphFor(
      `const root = ${initializer}; root.${path} = produce();`,
    );
    const write = graph.nodes.find(
      ({ kind, properties }) =>
        kind === "expression" && properties.operation_kind === "write",
    );
    const slot = graph.nodes.find(
      ({ kind, properties }) =>
        kind === "property-slot" && properties.property_pointer === pointer,
    );
    if (write === undefined || slot === undefined)
      throw new Error("Expected write and target slot");
    expect(graph.relations).toContainEqual(
      expect.objectContaining({
        source_node_id: write.node_id,
        target_node_id: slot.node_id,
        relation: "writes-property",
        resolution: resolved ? "resolved" : "candidate",
      }),
    );
    const trace = queryFromNode(graph, write.node_id, {
      direction: "forward-influence",
      allowed_relations: ["writes-property"],
    });
    expect(trace.nodes.some(({ node_id }) => node_id === slot.node_id)).toBe(
      resolved,
    );
    if (!resolved)
      expect(graph.unknowns).toContainEqual(
        expect.objectContaining({
          node_id: slot.node_id,
          relation_kinds: ["writes-property"],
          detail: expect.stringContaining(
            "receiver is unresolved or not a retained container",
          ),
        }),
      );
  },
);

it.each(["", "root.length = 0;", "root.length = query(); root[0] = 9;"])(
  "retains array length presence without inventing an exact length after %s",
  (mutation) => {
    const graph = graphFor(
      `const root = [, 1]; ${mutation} const length = root.length;`,
    );
    const slot = graph.nodes.find(
      ({ kind, properties }) =>
        kind === "property-slot" && properties.property_pointer === "/length",
    );
    expect(slot?.properties).toMatchObject({
      name: "length",
      presence: "present",
      value_status: "unknown",
    });
    const trace = queryJavaScriptSemanticGraph(
      graph,
      javaScriptSemanticQueryInputSchema.parse({
        seed: { kind: "property", name: "length" },
        direction: "forward-influence",
        allowed_relations: ["reads-property"],
      }),
    );
    expect(trace.seed_node_ids).toEqual([slot?.node_id]);
    expect(trace.relations).toContainEqual(
      expect.objectContaining({
        source_node_id: slot?.node_id,
        relation: "reads-property",
        resolution: "resolved",
      }),
    );
    expect(
      graph.relations.some(
        ({ target_node_id, relation }) =>
          target_node_id === slot?.node_id && relation === "defines",
      ),
    ).toBe(false);
  },
);

it.each([
  ["object spread", 'const root = { known: "value", ...dynamic };'],
  ["array spread", 'const root = ["value", ...dynamic];'],
])(
  "keeps omitted initializer coverage on the owning binding: %s",
  (_label, source) => {
    const graph = graphFor(source);
    const root = graph.nodes.find(
      ({ kind, label }) => kind === "binding" && label === "root",
    );
    if (root === undefined) throw new Error("Expected root binding");
    const result = queryFromNode(graph, root.node_id, {
      direction: "forward-influence",
    });

    expect(result.coverage.status).toBe("partial");
    expect(result.unknowns).toContainEqual(
      expect.objectContaining({
        node_id: root.node_id,
        family: "object-flow",
        reason: "ambiguous-target",
        detail: expect.stringContaining("Initializer container has unknown"),
      }),
    );
  },
);

it.each([
  ["bare if", 'if (flag) alias = { mode: "other" }; alias.mode = "updated";'],
  [
    "logical expression",
    'flag && (alias = { mode: "other" }); alias.mode = "updated";',
  ],
  [
    "logical assignment",
    'flag ||= (alias = { mode: "other" }); alias.mode = "updated";',
  ],
  ["or assignment", 'alias ||= { mode: "other" }; alias.mode = "updated";'],
  [
    "nullish assignment",
    'alias ??= { mode: "other" }; alias.mode = "updated";',
  ],
  [
    "conditional mutation",
    'alias = { mode: "other" }; if (flag) alias.mode = "updated";',
  ],
  [
    "short-circuit mutation",
    'alias = { mode: "other" }; flag && (alias.mode = "updated");',
  ],
])(
  "preserves possible alias mutation uncertainty in queries: %s",
  (_label, body) => {
    const graph = graphFor(`
    const shared = { mode: "initial" };
    let alias = shared;
    ${body}
  `);
    const sharedMode = graph.nodes.find(
      ({ kind, identity, properties }) =>
        kind === "property-slot" &&
        properties.property_pointer === "/mode" &&
        identity.role_key.includes("binding:shared"),
    );
    if (sharedMode === undefined) throw new Error("Expected shared mode slot");
    const result = queryFromNode(graph, sharedMode.node_id, {
      direction: "backward-provenance",
    });

    expect(sharedMode.properties.presence).toBe("unknown-coverage");
    expect(result.nodes).toContainEqual(
      expect.objectContaining({ node_id: sharedMode.node_id }),
    );
    expect(result.coverage.status).toBe("partial");
  },
);

it.each(["{}", "unknownRoot", "{ a: null }"])(
  "preserves the requested deep leaf name after a blocked prefix: %s",
  (initializer) => {
    const graph = graphFor(
      `const root = ${initializer}; const selected = root.a.b.c;`,
    );
    const slot = graph.nodes.find(
      ({ kind, properties }) =>
        kind === "property-slot" && properties.property_pointer === "/a/b/c",
    );
    expect(slot).toMatchObject({
      label: "c",
      properties: {
        name: "c",
        property_path: ["a", "b", "c"],
        presence: "unknown-coverage",
        value_status: "unknown",
      },
    });
    const trace = queryJavaScriptSemanticGraph(
      graph,
      javaScriptSemanticQueryInputSchema.parse({
        seed: { kind: "property", name: "c" },
        direction: "backward-provenance",
        allowed_relations: ["defines"],
      }),
    );
    expect(trace.seed_node_ids).toEqual([slot?.node_id]);
    expect(trace.nodes.filter(({ kind }) => kind === "literal")).toEqual([]);
  },
);

it("projects and adopts more than the default per-file capacity when explicitly offered", () => {
  const text = "external;\n".repeat(20_001);
  const file: JavaScriptArtifactFile = {
    path: "large.js",
    container_sha256: SHA256,
    sha256: SHA256,
    bytes: Buffer.byteLength(text),
    inventory_artifact_id: `art_${SHA256}`,
    kind: "javascript",
    unpacked: false,
    text: { included: true, value: text },
  };
  const steps = projectJavaScriptSemanticFileSteps(
    file,
    analyzeJavaScriptSemantics(text),
    { nodes: 20_002, unknowns: 20_002 },
  );
  const result = completeSteps(steps);
  expect(result.nodes).toHaveLength(20_002);
  expect(result.nodesTruncated).toBe(false);
  const projection = createJavaScriptSemanticGraphProjection({
    totalNodes: 20_010,
    fileNodes: 20_002,
  });
  projection.adoptFileProjection(result);
  expect(projection.remainingFileCapacity().nodes).toBe(8);
  const graph = projection.finish(SHA256, {
    graph_id: `jag_${"b".repeat(64)}`,
    nodes: [],
  });
  expect(graph.coverage).toMatchObject({
    truncated: false,
    omitted_nodes: 0,
    omitted_relations: 0,
  });
  const bounded = createJavaScriptSemanticGraphProjection({
    totalNodes: 20_001,
    fileNodes: 20_002,
  });
  expect(() => bounded.adoptFileProjection(result)).toThrow(
    "exceed the offered tree capacity",
  );
});

it("resolves pure sequence call targets without spurious unknown frontiers", () => {
  for (const callSource of [
    "(0, localFn)(1);",
    "const aliasFn = localFn; (0, aliasFn)(1);",
    "(0, 0, localFn)(1);",
  ]) {
    const graph = graphFor(`
      function localFn(x) { return x; }
      ${callSource}
    `);
    expect(
      graph.unknowns.filter(
        ({ reason, detail }) =>
          reason === "dynamic-call" ||
          detail.includes("operator operand") ||
          detail.includes("operator result"),
      ),
    ).toEqual([]);
    const localNode = graph.nodes.find(
      ({ kind, label }) => kind === "function" && label === "localFn",
    );
    const callNode = graph.nodes.find(({ kind }) => kind === "call-site");
    expect(localNode).toBeDefined();
    expect(callNode).toBeDefined();
    expect(graph.relations).toContainEqual(
      expect.objectContaining({
        source_node_id: callNode?.node_id,
        target_node_id: localNode?.node_id,
        relation: "calls",
        resolution: "resolved",
      }),
    );
  }
});

it("projects conditional, side-effectful, and member sequence call targets accurately", () => {
  const conditional = graphFor(`
    function a() { return 1; }
    function b() { return 2; }
    (0, cond ? a : b)();
  `);
  const callNode = conditional.nodes.find(({ kind }) => kind === "call-site");
  const candidateTargets = conditional.relations
    .filter(
      ({ source_node_id, relation }) =>
        source_node_id === callNode?.node_id && relation === "calls",
    )
    .map(({ target_node_id, resolution }) => ({
      label: conditional.nodes.find(({ node_id }) => node_id === target_node_id)
        ?.label,
      resolution,
    }))
    .sort((left, right) =>
      String(left.label).localeCompare(String(right.label)),
    );
  expect(candidateTargets).toEqual([
    { label: "a", resolution: "candidate" },
    { label: "b", resolution: "candidate" },
  ]);
  expect(
    conditional.unknowns.filter(({ reason }) => reason === "dynamic-call"),
  ).toHaveLength(1);

  const sideEffectful = graphFor(`
    function sideEffect() {}
    function localFn() {}
    (sideEffect(), localFn)();
  `);
  expect(
    sideEffectful.unknowns.filter(({ reason }) => reason === "dynamic-call"),
  ).toEqual([
    expect.objectContaining({
      detail: "Unsupported SequenceExpression call target.",
    }),
  ]);

  const member = graphFor(`
    const obj = { method() { return 1; } };
    (0, obj.method)();
  `);
  expect(
    member.unknowns.filter(({ reason }) => reason === "dynamic-call"),
  ).toEqual([
    expect.objectContaining({
      detail: "Member receiver obj is not constructed with new.",
    }),
  ]);
  expect(
    member.unknowns.filter(({ detail }) => detail.includes("operator operand")),
  ).toEqual([]);
});

describe("fitAndAdoptFileProjection", () => {
  const SHA256 = "c".repeat(64);
  const SHA256_B = "d".repeat(64);
  const APPLICATION = {
    graph_id: `jag_${"e".repeat(64)}`,
    nodes: [],
  };
  const makeSource = (path: string, sha256: string, text: string) => ({
    path,
    container_sha256: "f".repeat(64),
    sha256,
    bytes: Buffer.byteLength(text),
    inventory_artifact_id: `art_${sha256}`,
    kind: "javascript" as const,
    unpacked: false,
    text: { included: true as const, value: text },
  });

  it("matches adoptFileProjection bit-for-bit when the projection fits in remaining application capacity", () => {
    const code = [
      "export function alpha(v) { return beta(v); }",
      "export function beta(x) { return eval(x); }",
    ].join("\n");
    const file = makeSource("fit.mjs", SHA256, code);
    const ir = analyzeJavaScriptSemantics(code);

    const legacy = createJavaScriptSemanticGraphProjection({
      totalNodes: 200,
      fileNodes: 100,
      totalUnknowns: 200,
      fileUnknowns: 100,
    });
    const perFileLegacy = completeSteps(
      projectJavaScriptSemanticFileSteps(
        file,
        ir,
        legacy.remainingFileCapacity(),
      ),
    );
    legacy.adoptFileProjection(perFileLegacy);
    const legacyGraph = legacy.finish(SHA256, APPLICATION);

    const decoupled = createJavaScriptSemanticGraphProjection({
      totalNodes: 200,
      fileNodes: 100,
      totalUnknowns: 200,
      fileUnknowns: 100,
    });
    const perFile = completeSteps(
      projectJavaScriptSemanticFileSteps(file, ir, decoupled.perFileCapacity()),
    );
    decoupled.fitAndAdoptFileProjection(perFile);
    const decoupledGraph = decoupled.finish(SHA256, APPLICATION);

    expect(decoupledGraph.graph_id).toBe(legacyGraph.graph_id);
    expect(decoupledGraph.nodes).toHaveLength(legacyGraph.nodes.length);
    expect(decoupledGraph.relations).toHaveLength(legacyGraph.relations.length);
    expect(decoupledGraph.unknowns).toHaveLength(legacyGraph.unknowns.length);
    expect(decoupledGraph.coverage).toEqual(legacyGraph.coverage);
  });

  it("deterministically trims nodes, unknowns, dangling edges, and unreferenced contexts at the application ceiling", () => {
    const codeA = Array.from(
      { length: 8 },
      (_, idx) =>
        `export function a${String(idx)}(x) { return x + ${String(idx)}; }`,
    ).join("\n");
    const codeB = Array.from(
      { length: 8 },
      (_, idx) =>
        `export function b${String(idx)}(x) { return eval(x) + ${String(idx)}; }`,
    ).join("\n");
    const fileA = makeSource("a.mjs", SHA256, codeA);
    const fileB = makeSource("b.mjs", SHA256_B, codeB);
    const projA = completeSteps(
      projectJavaScriptSemanticFileSteps(
        fileA,
        analyzeJavaScriptSemantics(codeA),
        {
          nodes: 100,
          unknowns: 100,
        },
      ),
    );
    const projB = completeSteps(
      projectJavaScriptSemanticFileSteps(
        fileB,
        analyzeJavaScriptSemantics(codeB),
        {
          nodes: 100,
          unknowns: 100,
        },
      ),
    );

    const builder = createJavaScriptSemanticGraphProjection({
      totalNodes: projA.nodes.length + 3,
      fileNodes: 100,
      totalUnknowns: projA.unknowns.length + 1,
      fileUnknowns: 100,
    });
    builder.fitAndAdoptFileProjection(projA);
    builder.fitAndAdoptFileProjection(projB);
    const graph = builder.finish(SHA256, APPLICATION);

    expect(graph.nodes.length).toBeLessThanOrEqual(projA.nodes.length + 3);
    expect(graph.unknowns.length).toBeLessThanOrEqual(
      projA.unknowns.length + 1,
    );
    expect(graph.coverage.truncated).toBe(true);
    expect(
      graph.coverage.limits.some(
        (limit) => limit.name === "max_semantic_nodes",
      ),
    ).toBe(true);
    const nodeIds = new Set(graph.nodes.map((node) => node.node_id));
    for (const rel of graph.relations) {
      expect(nodeIds.has(rel.source_node_id)).toBe(true);
      expect(nodeIds.has(rel.target_node_id)).toBe(true);
    }
    for (const fp of graph.fingerprints)
      expect(
        graph.nodes.find((node) => node.node_id === fp.function_node_id)?.kind,
      ).toBe("function");
    const contextIds = new Set<string>([
      ...graph.nodes.map((node) => node.evidence.context_id),
      ...graph.relations.map((rel) => rel.evidence.context_id),
      ...graph.unknowns.map((unk) => unk.evidence.context_id),
      ...graph.fingerprints.map((fp) => fp.evidence.context_id),
    ]);
    expect(
      graph.evidence_contexts.every((ctx) => contextIds.has(ctx.context_id)),
    ).toBe(true);
  });

  it.each([false, true])(
    "preserves source omissions through a worker fit (no node room: %s)",
    (fillNodes) => {
      const code = Array.from(
        { length: 8 },
        (_, i) =>
          "export function f" + i + "(x) { return eval(x) + " + i + "; }",
      ).join("\n");
      const file = makeSource("fitted.mjs", SHA256_B, code);
      const full = completeSteps(
        projectJavaScriptSemanticFileSteps(
          file,
          analyzeJavaScriptSemantics(code),
          { nodes: 100, unknowns: 2 },
        ),
      );
      expect(full.omittedUnknownOccurrences?.length).toBeGreaterThan(0);
      const options = {
        totalNodes: fillNodes ? 1 : 3,
        fileNodes: 100,
        totalUnknowns: 1,
        fileUnknowns: 2,
      };
      const warm = createJavaScriptSemanticGraphProjection(options);
      const cold = createJavaScriptSemanticGraphProjection(options);
      if (fillNodes) {
        const prefixCode = "export const prefix = 1;";
        const prefix = completeSteps(
          projectJavaScriptSemanticFileSteps(
            makeSource("prefix.mjs", SHA256, prefixCode),
            analyzeJavaScriptSemantics(prefixCode),
            { nodes: 1, unknowns: 1 },
          ),
        );
        warm.fitAndAdoptFileProjection(prefix);
        cold.fitAndAdoptFileProjection(prefix);
      }
      const fit = fitJavaScriptSemanticFileProjection(
        full,
        cold.remainingFileCapacity(),
      );
      if (fillNodes) expect(fit.projection.nodes).toHaveLength(0);
      warm.prepareFileProjection(full).adopt();
      cold
        .prepareFileProjection(fit.projection, {
          nodes: full.nodesTruncated,
          unknowns: (full.omittedUnknownOccurrences?.length ?? 0) > 0,
          applicationNodes: fit.nodesDropped,
          applicationUnknowns: fit.unknownsDropped,
        })
        .adopt();
      expect(cold.finish(SHA256, APPLICATION)).toEqual(
        warm.finish(SHA256, APPLICATION),
      );
    },
  );

  it.each([
    {
      name: "node tie",
      totalNodes: 50,
      fileNodes: 50,
      totalUnknowns: 1,
      fileUnknowns: 100,
    },
    {
      name: "unknown tie",
      totalNodes: 3,
      fileNodes: 100,
      totalUnknowns: 1,
      fileUnknowns: 1,
    },
    {
      name: "spare nodes",
      totalNodes: 60,
      fileNodes: 50,
      totalUnknowns: 1,
      fileUnknowns: 100,
    },
    {
      name: "spare unknowns",
      totalNodes: 3,
      fileNodes: 100,
      totalUnknowns: 5,
      fileUnknowns: 1,
    },
  ])("keeps cold/warm ceiling attribution for $name", (limits) => {
    const code = Array.from(
      { length: 8 },
      (_, i) => "export function f" + i + "(x) { return eval(x) + " + i + "; }",
    ).join("\n");
    const full = completeSteps(
      projectJavaScriptSemanticFileSteps(
        makeSource("ceilings.mjs", SHA256, code),
        analyzeJavaScriptSemantics(code),
        { nodes: limits.fileNodes, unknowns: limits.fileUnknowns },
      ),
    );
    const warm = createJavaScriptSemanticGraphProjection(limits);
    const cold = createJavaScriptSemanticGraphProjection(limits);
    const fit = fitJavaScriptSemanticFileProjection(
      full,
      cold.remainingFileCapacity(),
    );
    expect(fit.trimmed).toBe(true);
    if (limits.name.includes("node")) expect(fit.nodesDropped).toBe(false);
    else expect(fit.unknownsDropped).toBe(false);
    warm.prepareFileProjection(full).adopt();
    cold
      .prepareFileProjection(fit.projection, {
        nodes: full.nodesTruncated,
        unknowns: (full.omittedUnknownOccurrences?.length ?? 0) > 0,
        applicationNodes: fit.nodesDropped,
        applicationUnknowns: fit.unknownsDropped,
      })
      .adopt();
    expect(cold.finish(SHA256, APPLICATION)).toEqual(
      warm.finish(SHA256, APPLICATION),
    );
  });

  it("prepares repeatable fits without mutation and adopts a plan once", () => {
    const a = "export function a(x) { return x + 1; }";
    const b = "export function b(x) { return eval(x); }";
    const fileA = makeSource("a.mjs", SHA256, a);
    const fileB = makeSource("b.mjs", SHA256_B, b);
    const capacity = { nodes: 100, unknowns: 100 };
    const first = completeSteps(
      projectJavaScriptSemanticFileSteps(
        fileA,
        analyzeJavaScriptSemantics(a),
        capacity,
      ),
    );
    const second = completeSteps(
      projectJavaScriptSemanticFileSteps(
        fileB,
        analyzeJavaScriptSemantics(b),
        capacity,
      ),
    );
    const options = {
      totalNodes: first.nodes.length + 3,
      fileNodes: 100,
      totalUnknowns: first.unknowns.length + 1,
      fileUnknowns: 100,
    };
    const expected = createJavaScriptSemanticGraphProjection(options);
    expected.fitAndAdoptFileProjection(first);
    expected.fitAndAdoptFileProjection(second);
    const staged = createJavaScriptSemanticGraphProjection(options);
    staged.fitAndAdoptFileProjection(first);
    const discarded = staged.prepareFileProjection(second);
    const retained = staged.prepareFileProjection(second);
    expect(retained.retainedProjection).toEqual(discarded.retainedProjection);
    const unknown = second.unknowns[0]!;
    expect(unknown).toBeDefined();
    expect(() =>
      staged.prepareFileProjection({
        ...second,
        omittedUnknownOccurrences: [
          {
            family: unknown.family,
            reason: unknown.reason,
            occurrences: Number.MAX_SAFE_INTEGER,
          },
          { family: unknown.family, reason: unknown.reason, occurrences: 1 },
        ],
      }),
    ).toThrow("overflow");
    retained.adopt();
    expect(() => retained.adopt()).toThrow("already adopted");
    expect(staged.finish(SHA256, APPLICATION)).toEqual(
      expected.finish(SHA256, APPLICATION),
    );
  });

  it("counts collapsed unknown emissions once when preparing a fit", () => {
    const code = "export function read(value) { return eval(value); }";
    const file = makeSource("unknown.mjs", SHA256, code);
    const projected = completeSteps(
      projectJavaScriptSemanticFileSteps(
        file,
        analyzeJavaScriptSemantics(code),
        { nodes: 100, unknowns: 100 },
      ),
    );
    const unknown = projected.unknowns[0]!;
    expect(unknown).toBeDefined();
    const firstId = "jsrg_unknown_" + "1".repeat(64);
    const secondId = "jsrg_unknown_" + "2".repeat(64);
    const input = {
      unknowns: [
        {
          ...unknown,
          unknown_id: firstId,
          node_id: "jsrg_node_" + "a".repeat(64),
          candidate_node_ids: [],
        },
        {
          ...unknown,
          unknown_id: secondId,
          node_id: "jsrg_node_" + "b".repeat(64),
          candidate_node_ids: [],
        },
      ],
      unknownEmissionCounts: { [firstId]: 2, [secondId]: 3 },
    };
    const noNodes = { has: () => false };
    const kept = prepareFittedSemanticUnknowns(noNodes, noNodes, input, 1);
    expect(kept.retained).toHaveLength(1);
    expect(Object.values(kept.emissionCounts)).toEqual([5]);
    expect(kept.omissions).toEqual([]);
    const dropped = prepareFittedSemanticUnknowns(noNodes, noNodes, input, 0);
    expect(dropped.omissions).toEqual([
      { family: unknown.family, reason: unknown.reason, occurrences: 5 },
    ]);
    const existing = prepareFittedSemanticUnknowns(
      noNodes,
      {
        has: (id) => id === kept.retained[0]!.unknown_id,
      },
      input,
      0,
    );
    expect(existing.retained).toEqual([]);
    expect(existing.omissions).toEqual([]);
  });

  it("still throws RangeError when a projection exceeds per-file capacity", () => {
    const code = "export function solo(x) { return x + 1; }";
    const file = makeSource("over.mjs", SHA256, code);
    const perFile = completeSteps(
      projectJavaScriptSemanticFileSteps(
        file,
        analyzeJavaScriptSemantics(code),
        {
          nodes: 50,
          unknowns: 50,
        },
      ),
    );
    const builder = createJavaScriptSemanticGraphProjection({
      totalNodes: 50,
      fileNodes: 1,
      totalUnknowns: 50,
      fileUnknowns: 50,
    });
    expect(() => builder.fitAndAdoptFileProjection(perFile)).toThrow(
      RangeError,
    );
  });

  it("preserves unknown frontiers with rebound null node_id when max_semantic_nodes trims referenced expression nodes", () => {
    const code = [
      "export function readMissing(input) {",
      "  const candidate = input ?? globalThis.dynamicHost;",
      "  return candidate.missingProperty;",
      "}",
    ].join("\n");
    const file = makeSource("frontier.mjs", SHA256, code);
    const ir = analyzeJavaScriptSemantics(code);

    const legacy = createJavaScriptSemanticGraphProjection({
      totalNodes: 1,
      fileNodes: 1,
      totalUnknowns: 50,
      fileUnknowns: 50,
    });
    const legacyPerFile = completeSteps(
      projectJavaScriptSemanticFileSteps(file, ir, legacy.perFileCapacity()),
    );
    legacy.fitAndAdoptFileProjection(legacyPerFile);
    const legacyGraph = legacy.finish(SHA256, APPLICATION);

    const decoupled = createJavaScriptSemanticGraphProjection({
      totalNodes: 1,
      fileNodes: 100,
      totalUnknowns: 50,
      fileUnknowns: 50,
    });
    const decoupledPerFile = completeSteps(
      projectJavaScriptSemanticFileSteps(file, ir, decoupled.perFileCapacity()),
    );
    expect(decoupledPerFile.unknowns.length).toBeGreaterThan(0);
    decoupled.fitAndAdoptFileProjection(decoupledPerFile);
    const decoupledGraph = decoupled.finish(SHA256, APPLICATION);

    const retainedNodeIds = new Set(
      decoupledGraph.nodes.map((node) => node.node_id),
    );
    expect(decoupledGraph.nodes.length).toBeLessThanOrEqual(1);
    expect(decoupledGraph.unknowns.length).toBeGreaterThanOrEqual(
      legacyGraph.unknowns.length,
    );
    expect(decoupledGraph.unknowns.length).toBeLessThanOrEqual(
      decoupledPerFile.unknowns.length,
    );
    expect(decoupledGraph.unknowns.some((u) => u.node_id === null)).toBe(true);
    for (const unknown of decoupledGraph.unknowns) {
      expect(
        unknown.node_id === null || retainedNodeIds.has(unknown.node_id),
      ).toBe(true);
      expect(
        unknown.candidate_node_ids.every((id) => retainedNodeIds.has(id)),
      ).toBe(true);
    }
    expect(decoupledGraph.coverage.omitted_unknown_occurrences).toBeUndefined();
  });
});

it("links direct logical defaults and actual argv elements only", () => {
  const graph = graphFor(
    [
      `const chained = process.env.CHAINED ?? "fallback" ?? "unreachable";
       const wrapped = ((process.env.WRAPPED)) ?? "wrapped";
       const argument = process.argv[2];
       const argumentLength = process.argv.length;
       const namedArgument = process.argv["02"];
       const negativeArgument = process.argv["-1"];
       const method = process.argv.map;
       const lastArrayIndex = process.argv[4294967294];
       const outOfRangeArgument = process.argv[4294967295];
       const dynamicArgument = process.argv[process.env.ARGV_INDEX];
       function shadowed(process) { return process.argv[3]; }`,
      ...Array.from(
        { length: 400 },
        (_, index) =>
          `const value${index} = process.env.KEY_${index} ?? "fallback-${index}";`,
      ),
    ].join("\n"),
  );
  const sources = (kind: string) =>
    graph.nodes.filter(
      ({ kind: node, properties }) =>
        node === "config-source" && properties.source_kind === kind,
    );
  expect(
    sources("default").map(({ properties }) => [
      properties.key,
      properties.value,
    ]),
  ).toEqual(
    expect.arrayContaining([
      ["CHAINED", "fallback"],
      ["WRAPPED", "wrapped"],
      ...Array.from({ length: 400 }, (_, index) => [
        `KEY_${index}`,
        `fallback-${index}`,
      ]),
    ]),
  );
  expect(sources("default")).toHaveLength(402);
  expect(
    new Set(sources("argv").map(({ properties }) => properties.key)),
  ).toEqual(new Set(["2", "4294967294", null]));
  expect(sources("argv")).toHaveLength(3);
  expect(
    new Set(
      graph.relations
        .filter(({ relation }) => relation === "reads-argv")
        .map(({ resolution }) => resolution),
    ),
  ).toEqual(new Set(["resolved", "candidate"]));
  const keys = new Map(
    graph.nodes.map(({ node_id, properties }) => [node_id, properties.key]),
  );
  expect(
    graph.relations.filter(
      ({ relation, source_node_id, target_node_id }) =>
        relation === "overrides" &&
        keys.get(source_node_id) === "CHAINED" &&
        keys.get(target_node_id) === "CHAINED",
    ),
  ).toHaveLength(1);
});
