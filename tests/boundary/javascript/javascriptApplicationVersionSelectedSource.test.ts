import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { compareApplicationVersions } from "../../support/javascriptApplicationVersions.js";
import { analyzeJavaScriptFixture } from "../../support/javascriptApplicationScope.js";

it("keeps unexamined identical sources unknown in both comparison directions", async () => {
  const root = await createTestTempDirectory("rea-version-selected-");
  await writeFile(join(root, "main.js"), "export const name = 'one';\n");
  await writeFile(
    join(root, "lib.js"),
    "export function shared() { return 1; }\n",
  );
  const complete = await analyzeJavaScriptFixture(root);
  const selected = await analyzeJavaScriptFixture(root, {
    source_paths: ["main.js"],
  });
  const graph = javascriptApplicationAnalysisResultSchema.parse(
    complete.normalized_result,
  ).graph;
  const asset = graph.nodes.find(
    (node) =>
      node.kind === "javascript-asset" &&
      node.observations.some(({ properties }) => properties.path === "lib.js"),
  );
  expect(asset).toBeDefined();
  for (const [left, right] of [
    [complete, selected],
    [selected, complete],
  ] as const) {
    const result = compareApplicationVersions({
      left,
      right,
    });
    const item = result.items.find(
      (entry) =>
        entry.left_node_id === asset?.node_id ||
        entry.right_node_id === asset?.node_id,
    );
    expect(item).toMatchObject({
      status: "unknown",
      match: { basis: "exact-content-digest" },
      dimensions: expect.arrayContaining(["coverage"]),
    });
    expect(item?.dimensions).not.toContain("properties");
    expect(item?.limitations.join(" ")).toContain(
      "Source file analysis was not complete",
    );
  }
});
