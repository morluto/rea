import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";

it.each([
  [
    "callback",
    `const task = function execute(execute) {
    return execute();
  }; task(() => 'CALLBACK');`,
    2,
    null,
  ],
  [
    "body-local",
    `const task = function execute() {
    var execute = () => 'LOCAL';
    return execute();
  }; task();`,
    3,
    2,
  ],
])(
  "keeps named expression %s calls distinct",
  async (name, source, callLine, targetLine) => {
    const root = await createTestTempDirectory("rea-function-name-cli-");
    await writeFile(join(root, "app.js"), source);
    const result = await analyzeJavaScriptFixtureResult(root);
    const graph = result.semantic_graph;
    const calls = graph.nodes.filter(
      ({ kind, identity }) =>
        kind === "call-site" && identity.source_range?.start.line === callLine,
    );
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const targets = graph.relations
      .filter(
        ({ relation, source_node_id }) =>
          relation === "calls" && source_node_id === call.node_id,
      )
      .map(
        ({ target_node_id }) =>
          graph.nodes.find(({ node_id }) => node_id === target_node_id)
            ?.identity.source_range?.start.line,
      );
    expect(targets).toEqual(targetLine === null ? [] : [targetLine]);
  },
);
