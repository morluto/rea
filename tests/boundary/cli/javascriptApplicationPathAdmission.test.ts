import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";
import { registerJavaScriptApplicationCommand } from "../../../src/cli/javascriptApplicationAnalysis.js";
import { silentLogger } from "../../../src/logger.js";

const serve = async (argv: readonly string[]): Promise<unknown> => {
  const cli = createCommandCli();
  registerJavaScriptApplicationCommand(cli, silentLogger, {});
  const { stdout } = await serveInProcessCli(cli, [...argv, "--json"]);
  return JSON.parse(stdout);
};

it("rejects an empty or NUL analyze-javascript-application path before analysis", async () => {
  expect(await serve(["analyze-javascript-application", ""])).toMatchObject({
    code: "VALIDATION_ERROR",
    fieldErrors: [expect.objectContaining({ path: "path", code: "too_small" })],
  });
  expect(
    await serve(["analyze-javascript-application", "target\x00name"]),
  ).toMatchObject({
    code: "VALIDATION_ERROR",
    fieldErrors: [
      expect.objectContaining({ path: "path", code: "invalid_format" }),
    ],
  });
});

it("names the containing directory and --source-path for a single JavaScript file", async () => {
  const directory = await createTestTempDirectory("rea-javascript-cli-file-");
  const chunk = join(directory, "index.js");
  await writeFile(chunk, "module.exports = 1;\n");

  const refusal = await serve(["analyze-javascript-application", chunk]);

  expect(refusal).toMatchObject({
    code: "unsupported_target",
    remediation: {
      action: expect.stringContaining(
        `Select the containing directory ${JSON.stringify(directory)} and name this file in --source-path as "index.js" on the next `,
      ),
    },
    details: {
      diagnostics: {
        suggested_arguments: {
          input_path: directory,
          source_paths: ["index.js"],
        },
      },
    },
  });
  expect(JSON.stringify(refusal)).not.toContain(
    "Choose another operation or provider",
  );
});
