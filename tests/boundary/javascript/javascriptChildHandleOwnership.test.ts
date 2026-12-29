import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";

const analyzeSource = async (source: string) => {
  const root = await createTestTempDirectory("rea-child-ownership-");
  await writeFile(join(root, "main.mjs"), source);
  return analyzeJavaScriptFixtureResult(root);
};

it("preserves child ownership uncertainty after replacement", async () => {
  const { semantic_graph: graph } = await analyzeSource(
    `import { spawn } from 'node:child_process';
let child = spawn('program');
child = { kill() {}, on() {} };
child.kill();
child.on('exit', () => {});
const stable = spawn('program');
stable.kill();
`,
  );
  const nodes = new Map(graph.nodes.map((node) => [node.node_id, node]));
  const ownership = graph.relations.filter(({ relation }) =>
    ["forwards-signal", "listens-exit"].includes(relation),
  );
  expect(
    ownership.map((relation) => ({
      relation: relation.relation,
      resolution: relation.resolution,
      sourceLine: nodes.get(relation.source_node_id)?.identity.source_range
        ?.start.line,
      targetLine: nodes.get(relation.target_node_id)?.identity.source_range
        ?.start.line,
    })),
  ).toEqual(
    expect.arrayContaining([
      {
        relation: "forwards-signal",
        resolution: "candidate",
        sourceLine: 4,
        targetLine: 2,
      },
      {
        relation: "listens-exit",
        resolution: "candidate",
        sourceLine: 2,
        targetLine: 5,
      },
      {
        relation: "forwards-signal",
        resolution: "resolved",
        sourceLine: 7,
        targetLine: 6,
      },
    ]),
  );
  expect(ownership).toHaveLength(3);
  expect(
    graph.unknowns.filter(
      ({ family, reason }) =>
        family === "child-process" && reason === "ambiguous-target",
    ),
  ).toHaveLength(2);
});

it("keeps deferred instance field child ownership uncertain", async () => {
  const { semantic_graph: graph } = await analyzeSource(
    `import { spawn } from 'node:child_process';
let child = spawn('old');
class Stop { field = child.kill(); }
child = spawn('new');
new Stop();
const stable = spawn('stable');
stable.kill();
`,
  );
  const nodes = new Map(graph.nodes.map((node) => [node.node_id, node]));
  const ownership = graph.relations.filter(
    ({ relation }) => relation === "forwards-signal",
  );
  expect(ownership).toHaveLength(3);
  expect(
    ownership.map((relation) => ({
      resolution: relation.resolution,
      sourceLine: nodes.get(relation.source_node_id)?.identity.source_range
        ?.start.line,
      targetLine: nodes.get(relation.target_node_id)?.identity.source_range
        ?.start.line,
    })),
  ).toEqual(
    expect.arrayContaining([
      { resolution: "candidate", sourceLine: 3, targetLine: 2 },
      { resolution: "candidate", sourceLine: 3, targetLine: 4 },
      { resolution: "resolved", sourceLine: 7, targetLine: 6 },
    ]),
  );
  expect(
    graph.unknowns.filter(
      ({ family, reason }) =>
        family === "child-process" && reason === "ambiguous-target",
    ),
  ).toHaveLength(1);
});
