import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";
import {
  findChunkNode,
  findGraphEdge,
  writeFixtureFiles,
} from "../../support/javascriptApplicationFixture.js";

const analyzeBundle = async (
  prefix: string,
  files: Readonly<Record<string, string>>,
) => {
  const root = await createTestTempDirectory(prefix);
  await writeFixtureFiles(root, files);
  const result = await analyzeJavaScriptFixtureResult(root);
  expect(
    result.graph.edges.filter(
      (edge) => edge.source_node_id === edge.target_node_id,
    ),
  ).toEqual([]);
  expect(result.limitations).toEqual(
    expect.arrayContaining(result.graph.limitations),
  );
  return result.graph;
};

for (const scenario of [
  { runtime: "webpackChunkdemo", keys: [1], omitted: 1 },
  { runtime: "rspackChunkdemo", keys: [1, 2, 3], omitted: 3 },
] as const) {
  it(`preserves ${scenario.runtime} evidence when a chunk requests its own IDs`, async () => {
    const graph = await analyzeBundle("rea-bundler-self-", {
      "runtime.js": `
          (self.${scenario.runtime} = self.${scenario.runtime} || []).push([
            ${JSON.stringify(scenario.keys)},
            {10(e,t,r){
              ${scenario.keys.map((key) => `r.e(${String(key)});`).join("\n")}
              r.e(4); r.e(99);
            }}
          ]);
          (self.${scenario.runtime} = self.${scenario.runtime} || []).push([
            [4], {40(e,t,r){r.r(t)}}
          ]);
        `,
    });
    expect(graph.limitations).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^${String(scenario.omitted)} bundler async-chunk references? .*omitted;`,
          "u",
        ),
      ),
    );
    const source = findChunkNode(graph, scenario.runtime, "1");
    expect(source?.observations[0]?.properties.async_chunk_keys).toEqual(
      expect.arrayContaining([...scenario.keys.map(String), "4", "99"]),
    );
    expect(source?.observations[0]?.evidence.location).toMatchObject({
      available: true,
      value: { kind: "source-range", source: "runtime.js" },
    });
    expect(
      findGraphEdge(
        graph,
        source,
        findChunkNode(graph, scenario.runtime, "4"),
        "imports",
      )?.properties,
    ).toMatchObject({
      kind: "bundler-async-chunk",
      chunk_key: "4",
      resolution_status: "resolved",
    });
    expect(
      graph.edges.find(
        (edge) =>
          edge.source_node_id === source?.node_id &&
          edge.properties.chunk_key === "99",
      )?.properties,
    ).toMatchObject({
      kind: "bundler-async-chunk",
      resolution_status: "not-found",
    });
  });
}

it("preserves bundle evidence when a module requires its own key", async () => {
  const graph = await analyzeBundle("rea-bundler-self-require-", {
    "runtime.js": `
        (self.webpackChunkdemo = self.webpackChunkdemo || []).push([
          [5], {50(e,t,r){r(50); r(51)}, 51(e,t,r){r.r(t)}}
        ]);
      `,
  });
  expect(graph.limitations).toContainEqual(
    expect.stringMatching(
      /^1 static reference resolved back to the referencing module itself and was omitted;/u,
    ),
  );
  expect(
    graph.edges.filter(
      ({ relation, properties }) =>
        relation === "imports" &&
        properties.kind === "require" &&
        ["50", "51"].includes(String(properties.specifier)),
    ),
  ).toEqual([
    expect.objectContaining({
      properties: expect.objectContaining({ specifier: "51" }),
    }),
  ]);
});
