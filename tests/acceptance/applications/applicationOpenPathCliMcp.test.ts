import { Ajv2020 } from "ajv/dist/2020.js";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { javascriptApplicationAnalysisResultSchema } from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { canonicalInputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const moduleCases = (
  [
    ["false", 'false, "r"', 0],
    ["undefined", 'undefined, "r"', 0],
    ["NaN", 'NaN, "r"', 0],
    ["omitted", "", 0],
    ["valid string", '"input.txt", "r"', 1],
  ] as const
).map(
  ([label, argsText, count]) =>
    [
      label,
      `import { open as openFile } from "node:fs/promises";\nconst handle = await openFile(${argsText});\nawait handle.close();\n`,
      "main.js",
      count,
    ] as const,
);

cliTest.for([
  ...moduleCases,
  [
    "a rejected Promise reassignment",
    'import { open } from "node:fs/promises"; let h = open("input.txt", "r"); h = open(false, "r"); h.close();',
    "main.js",
    1,
    0,
  ],
  [
    "a name supplied by direct eval",
    `const { open } = require("node:fs/promises");
async function use() {
  eval("var undefined = 'input.txt'");
  const handle = await open(undefined, "r");
  await handle.close();
}
use();
`,
    "main.cjs",
    1,
  ],
] as const)(
  "checks fs path %s through CLI and named MCP without executing sources",
  async ([_label, source, entry, count, releaseCount = count], { cli }) => {
    const { client, call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "electron",
    });
    const definition = (await client.listTools()).tools.find(
      ({ name }) => name === "analyze_javascript_application",
    );
    if (definition === undefined)
      throw new Error("Missing JavaScript analysis definition");
    const validate = new Ajv2020({
      strict: false,
      validateFormats: false,
    }).compile(canonicalInputSchema(definition.name));
    const root = await createTestTempDirectory("rea-open-path-");
    const sha256 = createHash("sha256").update(source).digest("hex");
    await Promise.all([
      writeFile(
        join(root, "package.json"),
        JSON.stringify({ name: "open-path", type: "module", main: entry }),
      ),
      writeFile(join(root, entry), source),
    ]);
    const response = await cli.run({
      arguments: ["analyze-javascript-application", root, "--json"],
    });
    expect(response.exitCode, response.stdout).toBe(0);
    const args = { input_path: root };
    expect(validate(args), JSON.stringify(validate.errors)).toBe(true);
    const mcp = await call(definition.name, args);
    expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true);
    for (const evidence of [response.json, mcp.structuredContent]) {
      const result = javascriptApplicationAnalysisResultSchema.parse(
        parseEvidence(evidence).normalized_result,
      );
      expect(result.statistics.parsed_javascript_files).toBe(1);
      expect(result.statistics.parse_failures).toBe(0);
      const graph = result.semantic_graph;
      if (graph === undefined) throw new Error("Missing semantic graph");
      expect
        .soft(graph.nodes.filter(({ kind }) => kind === "resource"))
        .toHaveLength(count);
      expect
        .soft(graph.relations.filter(({ relation }) => relation === "acquires"))
        .toHaveLength(count);
      const releases = graph.relations.filter(
        ({ relation }) => relation === "releases",
      );
      expect.soft(releases).toHaveLength(releaseCount);
      if (entry === "main.cjs")
        expect(releases).toMatchObject([{ resolution: "candidate" }]);
      expect(
        graph.nodes.some(
          ({ identity }) =>
            identity.artifact_sha256 === sha256 &&
            identity.module_path === entry,
        ),
      ).toBe(true);
    }
  },
);
