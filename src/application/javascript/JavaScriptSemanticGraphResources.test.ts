import { javaScriptSemanticQueryInputSchema } from "../../domain/javascript/javascriptSemanticQuerySchemas.js";
import { expect, it } from "vitest";

import { graphForJavaScript as graphFor } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import { createJavaScriptSemanticGraphProjection } from "./JavaScriptSemanticGraphBuilder.js";
import { queryJavaScriptSemanticGraph } from "../../domain/javascript/javascriptSemanticQuery.js";
import { resolveJavaScriptSemanticEvidence } from "../../../tests/support/javascriptSemanticGraphFixture.js";

const SHA256 = "a".repeat(64);
const GRAPH_ID = `jag_${"b".repeat(64)}`;

it("retains an uncertain stream acquisition and release as candidates", () => {
  const graph = graphFor(`
    const fs = require("node:fs");
    Object.defineProperty(fs, "ReadStream", { value: Custom });
    const stream = fs.createReadStream("input", { start: -1 });
    stream.close();
  `);
  const resource = graph.nodes.find((node) => node.kind === "resource");
  expect(resource?.label).toBe("createReadStream");
  for (const relation of ["acquires", "releases"] as const) {
    const edge = graph.relations.find((item) => item.relation === relation);
    expect(edge).toMatchObject({
      target_node_id: resource?.node_id,
      resolution: "candidate",
    });
    expect(graph.unknowns).toContainEqual(
      expect.objectContaining({
        family: "resource-lifecycle",
        relation_kinds: [relation],
        node_id: edge?.source_node_id,
        candidate_node_ids: [resource?.node_id],
      }),
    );
  }
});

it("keeps literal event links and dynamic event uncertainty", () => {
  const graph = graphFor(`
      function run(bus, dynamicName) {
        bus.on("ready", handler);
        bus.once(dynamicName, handler);
        bus.emit("ready");
        bus.removeListener("ready", handler);
      }
    `);

  const ready = graph.nodes.find(
    (node) => node.kind === "event" && node.properties.event_name === "ready",
  );
  if (!ready) throw new Error("Missing ready event");
  expect(graph.relations).toContainEqual(
    expect.objectContaining({
      relation: "dispatches-candidate",
      target_node_id: ready.node_id,
    }),
  );
  for (const relation of ["registers-listener", "removes-listener"])
    expect(graph.relations).toContainEqual(
      expect.objectContaining({ relation, source_node_id: ready.node_id }),
    );
  expect(
    graph.unknowns.some(
      ({ family, detail }) =>
        family === "event" && detail.includes("Dynamic once event name"),
    ),
  ).toBe(true);
  expect(
    graph.coverage.families.find(({ family }) => family === "event"),
  ).toMatchObject({ status: "partial" });
});

it("projects child-process creation, I/O, listeners, and signals", () => {
  const graph = graphFor(`
      import { spawn } from "node:child_process";
      function run(command) {
        const child = spawn(
          command,
          ["--mode", "fast"],
          { env: process.env, stdio: "pipe" },
        );
        child.on("exit", onExit);
        child.once("error", onError);
        child.kill("SIGTERM");
      }
    `);

  const child = graph.nodes.find(({ kind }) => kind === "child-process");
  if (child === undefined) throw new Error("Expected the spawned child");
  expect(child.properties).toMatchObject({
    method: "spawn",
    command: null,
    argv_count: 2,
    environment_supplied: true,
    stdio_mode: "pipe",
  });
  expect(
    graph.relations
      .filter(({ target_node_id }) => target_node_id === child.node_id)
      .map(({ relation }) => relation),
  ).toEqual(
    expect.arrayContaining([
      "forwards-signal",
      "spawns",
      "supplies-argv",
      "supplies-env",
    ]),
  );
  expect(
    graph.relations
      .filter(({ source_node_id }) => source_node_id === child.node_id)
      .map(({ relation }) => relation),
  ).toEqual(
    expect.arrayContaining(["connects-stdio", "listens-error", "listens-exit"]),
  );
  expect(graph.unknowns).toContainEqual(
    expect.objectContaining({
      node_id: child.node_id,
      family: "child-process",
      detail: expect.stringContaining("command remains unresolved"),
    }),
  );
  expect(
    graph.coverage.families.find(({ family }) => family === "child-process"),
  ).toMatchObject({ status: "partial" });
});

it("keeps destructured request, spawn, and timer results as projections", () => {
  const graph = graphFor(`
      import { spawn } from "node:child_process";
      async function run() {
        const { data } = await fetch("https://example.test");
        const [ child ] = spawn("worker", []);
        child.on("exit", done);
        const { handle } = setTimeout(done, 5);
        clearTimeout(handle);
        return data.json();
      }
    `);
  const projections = graph.relations.filter(
    ({ relation }) => relation === "destructures",
  );
  expect(
    projections.map(({ properties }) => properties.projection_path),
  ).toEqual(expect.arrayContaining([["data"], [0], ["handle"]]));
  expect(
    projections.every(
      ({ properties }) => properties.projection_resolution === "complete",
    ),
  ).toBe(true);
  for (const kind of ["consumed-by", "listens-exit", "cancels-timer"]) {
    const edges = graph.relations.filter((edge) => edge.relation === kind);
    expect(new Set(edges.map((edge) => edge.resolution))).toEqual(
      new Set(["candidate"]),
    );
    if (kind === "consumed-by")
      expect(edges.map((edge) => edge.properties.method)).toContain("json");
  }
});

it("does not alias nested call arguments to an outer assigned result", () => {
  const graph = graphFor(`
      import { spawn } from "node:child_process";
      function run() {
        const child = wrap(spawn("worker", []));
        child.on("exit", done);
        const handle = String(setTimeout(done, 5));
        clearTimeout(handle);
      }
    `);
  expect(
    graph.relations.some(({ relation }) =>
      ["listens-exit", "cancels-timer", "destructures"].includes(relation),
    ),
  ).toBe(false);
});

it("projects config precedence, request fields, and boundaries", () => {
  const graph = graphFor(`
      import { readFileSync } from "node:fs";
      async function run(schema) {
        const endpoint = process.env.API_URL ?? "https://fallback.test";
        const raw = readFileSync("./config.json", "utf8");
        const parsed = JSON.parse(raw);
        const port = Number(process.argv[2]);
        const validated = schema.parse(parsed);
        const response = await fetch(endpoint, {
          method: "POST",
          body: validated,
        });
        return response.json();
      }
    `);

  expect(graph.relations.map((edge) => edge.relation)).toEqual(
    expect.arrayContaining([
      "coerces",
      "constructs-request",
      "consumed-by",
      "defaults",
      "overrides",
      "parses",
      "reads-argv",
      "reads-config",
      "reads-environment",
      "supplies-request-field",
    ]),
  );
  expect(
    graph.nodes.find(
      ({ kind, properties }) =>
        kind === "request" && properties.method === "fetch",
    ),
  ).toBeDefined();
  expect(
    graph.nodes.filter(({ kind }) => kind === "boundary"),
  ).not.toHaveLength(0);
  for (const name of ["configuration", "request", "boundary"])
    expect(
      graph.coverage.families.find((item) => item.family === name)?.status,
    ).toBe("partial");
});

it("projects built-in resource acquisition and release", () => {
  const source = `
      import { open } from "node:fs/promises";
      import { connect } from "node:net";
      async function run(path) {
        const file = await open(path);
        const socket = connect({ port: 9000 });
        await file.close();
        socket.end();
      }
    `;

  const graph = graphFor(source);
  const nodes = new Map(graph.nodes.map((node) => [node.node_id, node]));
  expect(graph.nodes.filter((node) => node.kind === "resource")).toHaveLength(
    2,
  );
  const lines = source.split("\n");
  const links = graph.relations
    .filter(
      (edge) => edge.relation === "acquires" || edge.relation === "releases",
    )
    .map((edge) => {
      const site = nodes.get(edge.source_node_id);
      const range = site?.identity.source_range;
      if (site?.kind !== "call-site" || !range)
        throw new Error("Expected a located resource call");
      const call = lines[range.start.line - 1]?.slice(
        range.start.column,
        range.end.column,
      );
      const target = nodes.get(edge.target_node_id);
      expect(target?.kind).toBe("resource");
      expect(edge.resolution).toBe("resolved");
      return [call, edge.relation, target?.label];
    });
  expect(links).toHaveLength(4);
  expect(links).toEqual(
    expect.arrayContaining([
      ["open(path)", "acquires", "open"],
      ["connect({ port: 9000 })", "acquires", "connect"],
      ["file.close()", "releases", "open"],
      ["socket.end()", "releases", "connect"],
    ]),
  );
  expect(
    graph.coverage.families.find(
      ({ family }) => family === "resource-lifecycle",
    ),
  ).toMatchObject({ status: "partial" });
});

it("links the read and write of each update to the same property slot", () => {
  const graph = graphFor(`
    const source = { count: 1, total: 2 };
    source.count += 1;
    source.total++;
  `);
  for (const path of ["count", "total"]) {
    const slot = graph.nodes.find(
      ({ kind, properties }) =>
        kind === "property-slot" && properties.property_pointer === `/${path}`,
    );
    if (slot === undefined) throw new Error(`Expected the ${path} slot`);
    for (const [kind, relation] of [
      ["read", "reads-property"],
      ["write", "writes-property"],
    ] as const) {
      const operation = graph.nodes.find(
        ({ properties }) =>
          properties.operation_kind === kind &&
          Array.isArray(properties.property_path) &&
          properties.property_path[0] === path,
      );
      expect(graph.relations).toContainEqual(
        expect.objectContaining({
          relation,
          source_node_id: kind === "read" ? slot.node_id : operation?.node_id,
          target_node_id: kind === "write" ? slot.node_id : operation?.node_id,
        }),
      );
    }
  }
});

it("does not project a literal property slot for dynamic destructuring", () => {
  const graph = graphFor(`
    const source = { token: "TOKEN" };
    const key = getKey();
    const { [key]: value } = source;
  `);

  expect(
    graph.relations.filter(({ relation }) => relation === "destructures"),
  ).toEqual([]);
  expect(
    graph.nodes.find(
      ({ kind, properties }) =>
        kind === "property-slot" && properties.name === "key",
    ),
  ).toBeUndefined();
});

it("projects literal seeds and static object flow", () => {
  const graph = graphFor(`
      const source = { token: "TOKEN", count: 1 };
      const { token } = source;
      const copy = { ...source };
      source.count = 2;
      const read = source.token;
    `);

  expect(graph.relations.map((edge) => edge.relation)).toEqual(
    expect.arrayContaining([
      "destructures",
      "reads-property",
      "spreads",
      "writes-property",
    ]),
  );
  expect(
    graph.nodes.find(
      ({ kind, properties }) =>
        kind === "property-slot" && properties.name === "token",
    ),
  ).toBeDefined();
  const trace = (
    seed:
      | { kind: "literal"; value: string }
      | { kind: "property"; name: string },
  ) =>
    queryJavaScriptSemanticGraph(
      graph,
      javaScriptSemanticQueryInputSchema.parse({
        seed,
        direction: "forward-influence",
      }),
    );
  const literal = trace({ kind: "literal", value: "TOKEN" });
  expect(literal.status).toBe("ambiguous");
  const targetName = (targetId: string): string => {
    const target = graph.nodes.find(({ node_id }) => node_id === targetId);
    if (target === undefined) throw new Error("Missing value target");
    if (target.kind === "binding" && target.label !== null) return target.label;
    const owner = graph.relations.find(
      ({ relation, target_node_id }) =>
        relation === "writes-property" && target_node_id === target.node_id,
    );
    const binding = graph.nodes.find(
      ({ node_id }) => node_id === owner?.source_node_id,
    );
    if (binding === undefined) throw new Error("Missing property owner");
    return `${binding.label}.${String(target.properties.name)}`;
  };
  const literalTargets = graph.relations
    .filter(
      ({ relation, source_node_id }) =>
        relation === "defines" &&
        literal.seed_node_ids.includes(source_node_id),
    )
    .map(({ target_node_id }) => targetName(target_node_id));
  expect(literalTargets.sort()).toEqual([
    "copy.token",
    "read",
    "source.token",
    "token",
  ]);
  expect(literal.summary.total_seed_matches).toBe(literalTargets.length);
  const property = trace({ kind: "property", name: "token" });
  expect(property.status).toBe("ambiguous");
  expect(property.seed_node_ids.map(targetName).sort()).toEqual([
    "copy.token",
    "source.token",
  ]);
  expect(property.unknowns).toEqual([]);
  expect(property.relations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relation: "destructures",
        resolution: "resolved",
      }),
      expect.objectContaining({
        relation: "reads-property",
        resolution: "resolved",
      }),
    ]),
  );
});

it("does not promote transformed return expressions to resolved aliases", () => {
  const graph = graphFor(`
      function increment(value) { return value + 1; }
      const input = 1;
      const output = increment(input);
    `);
  const returnNode = graph.nodes.find(({ kind }) => kind === "return-site");
  if (returnNode === undefined) throw new Error("Expected return site");
  const incoming = graph.relations.filter(
    (edge) => edge.target_node_id === returnNode.node_id,
  );
  expect(incoming.filter((edge) => edge.relation === "aliases")).toEqual([]);
  expect(incoming.filter((edge) => edge.relation === "influences")).toEqual([
    expect.objectContaining({ resolution: "resolved" }),
  ]);
  const output = graph.nodes.find(
    ({ kind, label }) => kind === "binding" && label === "output",
  );
  const input = graph.nodes.find(
    ({ kind, label }) => kind === "binding" && label === "input",
  );
  if (output === undefined || input === undefined)
    throw new Error("Expected caller bindings");
  const strict = queryJavaScriptSemanticGraph(
    graph,
    javaScriptSemanticQueryInputSchema.parse({
      seed: { kind: "semantic-node", node_id: output.node_id },
      direction: "backward-provenance",
    }),
  );
  expect(strict.nodes.map(({ node_id }) => node_id)).toContain(input.node_id);
  expect(strict.status).toBe("partial");
});

it("uses unavailable evidence when no source produced semantic IR", () => {
  const graph = createJavaScriptSemanticGraphProjection().finish(SHA256, {
    graph_id: GRAPH_ID,
    nodes: [],
  });
  const root = graph.nodes[0];
  if (root === undefined) throw new Error("Expected unavailable semantic root");
  expect(resolveJavaScriptSemanticEvidence(graph, root.evidence)).toMatchObject(
    {
      authority: "unknown",
      state: "unavailable",
      location: { available: false, reason: "not-observed" },
    },
  );
});

it("retains conditional Node timer and child effects without proving a loader", () => {
  const graph = graphFor(`
    const { spawn } = require('child_process');
    const { setTimeout } = require('timers');
    const child = spawn('tool', []); child.kill();
    setTimeout(() => {}, 1);
  `);
  const child = graph.nodes.find((node) => node.kind === "child-process");
  const timer = graph.nodes.find((node) => node.kind === "timer");
  for (const node of [child, timer]) {
    expect(node?.properties.builtin_authority).toBe("candidate");
    if (node === undefined) throw new Error("Expected candidate node");
    expect(
      resolveJavaScriptSemanticEvidence(graph, node.evidence),
    ).toMatchObject({ state: "inferred", confidence: "low" });
  }
  for (const kind of [
    "spawns",
    "schedules-timer",
    "forwards-signal",
  ] as const) {
    const relation = graph.relations.find((item) => item.relation === kind);
    expect(relation).toMatchObject({ resolution: "candidate" });
    if (relation === undefined) throw new Error(`Expected ${kind} relation`);
    expect(
      resolveJavaScriptSemanticEvidence(graph, relation.evidence),
    ).toMatchObject({ state: "inferred", confidence: "low" });
  }
});
