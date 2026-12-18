import { createCommandCli } from "../../support/cli/commandCli.js";
import { expect, it } from "vitest";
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
