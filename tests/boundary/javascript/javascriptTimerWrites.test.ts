import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../support/javascriptApplicationFixture.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";

it("links cancellation to the timer handle reaching its read", async () => {
  const root = await createTestTempDirectory("rea-timer-reaching-write-");
  await writeFixtureFiles(root, {
    "app.mjs": `
      function cleared() {
        let handle = setTimeout(work, 10);
        handle = null;
        clearTimeout(handle);
      }
      function latest() {
        let handle = setInterval(work, 20);
        handle = setInterval(work, 30);
        clearInterval(handle);
      }
      function conditional() {
        let handle = setTimeout(work, 40);
        if (condition) handle = null;
        clearTimeout(handle);
      }
    `,
  });
  const result = await analyzeJavaScriptFixtureResult(root);
  expect(result.statistics.parse_failures).toBe(0);
  const graph = result.semantic_graph;
  if (graph === null) throw new Error("Expected a semantic graph");
  const cancellationTargets = graph.relations
    .filter(({ relation }) => relation === "cancels-timer")
    .map(({ resolution, target_node_id }) => ({
      resolution,
      delay: graph.nodes.find(({ node_id }) => node_id === target_node_id)
        ?.properties.delay_milliseconds,
    }))
    .sort((left, right) => Number(left.delay) - Number(right.delay));
  expect(cancellationTargets).toEqual([
    { resolution: "resolved", delay: 30 },
    { resolution: "candidate", delay: 40 },
  ]);
  const scheduled = graph.relations
    .filter(({ relation }) => relation === "schedules-timer")
    .map(
      ({ target_node_id }) =>
        graph.nodes.find(({ node_id }) => node_id === target_node_id)
          ?.properties.delay_milliseconds,
    );
  expect(scheduled.map(Number).sort((left, right) => left - right)).toEqual([
    10, 20, 30, 40,
  ]);
  expect(
    graph.unknowns.filter(({ family }) => family === "timer"),
  ).toHaveLength(2);
});
