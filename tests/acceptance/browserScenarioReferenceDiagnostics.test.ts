import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { browserScenarioReferences } from "../fixtures/browserScenarioReferences.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";

cliTest.for([
  ["CLI", "query"],
  ["stdio MCP", "cookie"],
] as const)(
  "reports undeclared references through %s for a wide %s list",
  async ([surface, placement], { cli }) => {
    const home = await createTestTempDirectory("rea-scenario-reference-");
    const input = browserScenarioReferences(placement, 130_000);
    input.browser.executable_path = join(home, "missing-chromium");
    input.secrets = [];
    const expected = {
      code: "invalid_request",
      category: "invalid_input",
      retryable: false,
      details: {
        operation: "capture_browser_scenario",
        issues: [
          {
            path: ["secrets"],
            reason: "invalid_value",
            message: "Secret reference token is not declared",
          },
        ],
      },
    };
    if (surface === "CLI") {
      const path = join(home, "scenario.json");
      await writeFile(path, JSON.stringify(input));
      const result = await cli.run({
        arguments: ["capture-browser-scenario", path, "--json"],
        environment: { HOME: home, REA_LOG_LEVEL: "silent" },
      });
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject(expected);
      return;
    }
    const { client, call } = await connectLocalToolsMcp({
      REA_MCP_MAX_INPUT_ELEMENTS: "1000000",
    });
    const result = await call("capture_browser_scenario", input);
    expect(result.isError).toBe(true);
    expect(parseMcpToolError(result).error).toMatchObject(expected);
    await expect(client.ping()).resolves.toEqual({});
  },
);
