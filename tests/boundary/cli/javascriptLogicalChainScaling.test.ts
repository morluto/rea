import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseApplicationResult } from "../../support/cli/javascriptApplication.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const operands = 38;

cliTest(
  "analyzes a long short-circuit dispatch chain within the source deadline",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-js-logical-chain-");
    const chain = Array.from(
      { length: operands },
      (unused, index) => `f${String(index)}(s)`,
    ).join(" || ");
    await writeFile(
      join(root, "index.js"),
      `function next(s) {\n  var tok = ${chain};\n  return tok;\n}\nmodule.exports = next;\n`,
    );
    await writeFile(
      join(root, "package.json"),
      '{"name":"chain","version":"1.0.0","main":"index.js"}\n',
    );
    const output = await cli.run({
      arguments: [
        "analyze-javascript-application",
        root,
        "--analysis-timeout-ms",
        "15000",
        "--json",
      ],
    });
    expect(output.exitCode).toBe(0);
    const result = parseApplicationResult(output.json);
    expect(result.statistics).toMatchObject({
      parsed_javascript_files: 1,
      parse_failures: 0,
    });
    expect(
      result.semantic_graph.nodes.filter(({ kind }) => kind === "call-site"),
    ).toHaveLength(operands);
  },
);
