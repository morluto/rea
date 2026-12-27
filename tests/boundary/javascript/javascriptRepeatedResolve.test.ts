import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../support/javascriptApplicationFixture.js";
import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";

it("retains consecutive native resolver relationships", async () => {
  const root = await createTestTempDirectory("rea-repeat-resolve-");
  await writeFixtureFiles(root, {
    "main.cjs": 'require.resolve("./first.js");require.resolve("./second.js");',
    "first.js": "module.exports=1;",
    "second.js": "module.exports=2;",
  });
  const result = await analyzeJavaScriptFixtureResult(root);
  const edges = result.graph.edges.filter(
    (edge) => edge.properties.operation === "resolve",
  );
  expect(
    edges.map((edge) => [
      edge.properties.specifier,
      edge.properties.resolved_path,
    ]),
  ).toEqual(
    expect.arrayContaining([
      ["./first.js", "first.js"],
      ["./second.js", "second.js"],
    ]),
  );
});
