import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { APPLICATION_TOOL_CONTRACTS } from "../../../src/contracts/applicationToolContracts.js";
import { JAVASCRIPT_APPLICATION_CONTRACT } from "../../../src/contracts/javascript/javascriptApplicationContract.js";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { javaScriptSemanticTraceResultSchema } from "../../../src/domain/javascript/javascriptSemanticTraceSchemas.js";
import {
  analyzeJavaScriptDirectoryWithMcpEvidence,
  javascriptDirectoryCliArguments,
} from "../../support/cli/javascriptApplication.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const traceOutput = contractNamed(
  APPLICATION_TOOL_CONTRACTS,
  "trace_javascript_semantics",
).outputSchema;

cliTest(
  "retains large event names and emitter-scoped listener ownership through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-event-payload-");
    const name = "payload/ğ".repeat(80_000);
    const lookalike = `value-sha256:${createHash("sha256").update(JSON.stringify(name)).digest("hex")}`;
    const source = [
      'import {EventEmitter} from "node:events";',
      "const bus = new EventEmitter(); const other = new EventEmitter(); const handler = () => {};",
      `bus.on(${JSON.stringify(name)}, handler);`,
      `bus.emit(${JSON.stringify(name)});`,
      `bus.off(${JSON.stringify(name)}, handler);`,
      `bus.on(${JSON.stringify(lookalike)}, handler); bus.emit(${JSON.stringify(lookalike)});`,
      'bus.on("ok", handler); bus.emit("ok"); other.on("ok", handler); other.emit("ok");',
      "bus.on(getEventName(), handler);",
    ].join("\n");
    await writeFile(join(root, "main.js"), source);
    const { client, evidence } =
      await analyzeJavaScriptDirectoryWithMcpEvidence(cli, root);
    const graph = javascriptApplicationAnalysisResultSchema.parse(
      evidence.normalized_result,
    ).semantic_graph;
    const events = graph.nodes.filter((node) => node.kind === "event");
    const selected = events.filter(
      (node) => node.properties.event_name === name,
    );
    expect(selected).toHaveLength(1);
    const event = selected[0];
    if (event === undefined) throw new Error("Complete event was lost");
    const listeners = graph.nodes.filter(
      (node) => node.kind === "listener" && node.properties.event_name === name,
    );
    expect(new Set(listeners.map((node) => node.properties.method))).toEqual(
      new Set(["on", "off"]),
    );
    const listenerIds = new Set(listeners.map((node) => node.node_id));
    expect(
      graph.relations
        .filter(
          (relation) =>
            relation.source_node_id === event.node_id &&
            listenerIds.has(relation.target_node_id),
        )
        .map((relation) => relation.relation),
    ).toEqual(
      expect.arrayContaining(["registers-listener", "removes-listener"]),
    );
    const lookalikeEvent = events.find(
      (node) => node.properties.event_name === lookalike,
    );
    expect(lookalikeEvent).toBeDefined();
    expect(lookalikeEvent?.node_id).not.toBe(event.node_id);
    const shortEvents = events.filter(
      (node) => node.properties.event_name === "ok",
    );
    expect(shortEvents).toHaveLength(2);
    expect(
      new Set(shortEvents.map((node) => node.properties.emitter_key)).size,
    ).toBe(2);
    expect(
      shortEvents.every(
        (node) =>
          node.label === "ok" && node.identity.role_key.endsWith("\0ok"),
      ),
    ).toBe(true);
    const dynamic = events.find((node) => node.properties.event_name === null);
    expect(dynamic?.label).toBeNull();
    expect(
      graph.unknowns.some(
        (unknown) =>
          unknown.node_id === dynamic?.node_id && unknown.family === "event",
      ),
    ).toBe(true);
    const traceResponse = await client.callTool({
      name: "trace_javascript_semantics",
      arguments: {
        application: {
          kind: "retained-evidence",
          evidence_id: evidence.evidence_id,
        },
        query: {
          seed: { kind: "event", name },
          direction: "forward-influence",
        },
      },
    });
    expect(traceResponse.isError).not.toBe(true);
    const traceEvidence = traceOutput.parse(traceResponse.structuredContent);
    const trace = javaScriptSemanticTraceResultSchema.parse(
      traceEvidence.normalized_result,
    );
    expect(new Set(trace.seed_node_ids)).toEqual(
      new Set([event.node_id, ...listenerIds]),
    );
    expect(
      trace.nodes
        .filter((node) => listenerIds.has(node.node_id))
        .map((node) => node.properties.event_name),
    ).toEqual(listeners.map(() => name));
    await client.ping();
  },
);

cliTest(
  "traces a retained empty literal endpoint by its preserved value",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-empty-endpoint-seed-");
    await writeFile(
      join(root, "main.js"),
      'export const load = async () => (await fetch("")).json();\n',
    );
    const analyzed = await cli.run({
      arguments: javascriptDirectoryCliArguments(root),
    });
    expect(analyzed.exitCode, analyzed.stderr).toBe(0);
    const application = JAVASCRIPT_APPLICATION_CONTRACT.outputSchema.parse(
      analyzed.json,
    );
    const graph = javascriptApplicationAnalysisResultSchema.parse(
      application.normalized_result,
    ).semantic_graph;
    const retained = new Set(
      graph.nodes
        .filter(
          (node) =>
            (node.kind === "request" || node.kind === "response") &&
            node.properties.endpoint === "",
        )
        .map((node) => node.node_id),
    );
    expect(retained.size).toBeGreaterThan(0);
    const request = join(root, "endpoint-query.json");
    await writeFile(
      request,
      JSON.stringify({
        application,
        query: {
          seed: { kind: "endpoint", value: "" },
          direction: "forward-influence",
        },
      }),
    );
    const traced = await cli.run({
      arguments: ["trace-javascript-semantics", request, "--json"],
    });
    expect(traced.exitCode, traced.stdout).toBe(0);
    const trace = javaScriptSemanticTraceResultSchema.parse(
      traceOutput.parse(traced.json).normalized_result,
    );
    expect(new Set(trace.seed_node_ids)).toEqual(retained);
  },
);
