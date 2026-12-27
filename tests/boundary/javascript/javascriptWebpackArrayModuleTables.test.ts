import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  findGraphEdge,
  findModuleNodeByKey,
} from "../../support/javascriptApplicationFixture.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";

it("recovers exact sparse-array module identities and their dependency", async () => {
  const root = await createTestTempDirectory("rea-webpack-array-");
  await writeFile(
    join(root, "chunk.js"),
    `globalThis.webpackChunkFixture.push([[5], Array(7).concat([
function (module, exports, require) { exports.greet = require(9).greet; },
,
function (module, exports) { exports.greet = () => "hello"; }
])]);`,
  );
  const { graph } = await analyzeJavaScriptFixtureResult(root);
  const modules = graph.nodes.filter(
    (node) =>
      node.kind === "javascript-module" &&
      node.observations.some(
        (o) => typeof o.properties.module_key === "string",
      ),
  );
  expect(
    modules.map((node) => node.observations[0]?.properties.module_key).sort(),
  ).toEqual(["7", "9"]);
  const first = findModuleNodeByKey(graph, "7");
  const second = findModuleNodeByKey(graph, "9");
  expect(first?.observations[0]).toMatchObject({
    properties: { exports: ["greet"] },
    evidence: {
      location: { value: { source: "chunk.js", start: { line: 2 } } },
    },
  });
  expect(second?.observations[0]).toMatchObject({
    properties: { exports: ["greet"] },
  });
  expect(findGraphEdge(graph, first, second, "imports")).toBeDefined();
});
