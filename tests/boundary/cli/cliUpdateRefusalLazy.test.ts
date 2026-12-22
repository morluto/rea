import { join } from "node:path";

import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  processTest,
  type TestProcesses,
} from "../../support/process/processFixture.js";

const COMPLETE_CLI_IMPORT = "REA_TEST_CLI_ENTRY_RESOLVED";
const HOOK = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  if (resolved.url.endsWith("/dist/cli-runtime/cli.js")) process.stderr.write(${JSON.stringify(`${COMPLETE_CLI_IMPORT}\n`)});
  return resolved;
} });`)}`;

const runCli = (
  processes: TestProcesses,
  home: string,
  arguments_: readonly string[],
) =>
  processes.run(
    process.execPath,
    [`--import=${HOOK}`, join("scripts", "rea.mjs"), ...arguments_],
    { env: { PATH: process.env.PATH, HOME: home } },
  );

processTest(
  "answers mixed --update refusals without loading the complete CLI",
  async ({ processes }) => {
    const home = await createTestTempDirectory("rea-cli-update-");
    const message =
      "Use 'rea update' to update the identified installation. The '--update' alias accepts only global output flags.";
    const expected: readonly (readonly [readonly string[], string])[] = [
      [["doctor", "--update"], `code: UPDATE_FAILED\nmessage: ${message}\n`],
      [
        ["doctor", "--update", "--json"],
        `${JSON.stringify({ code: "UPDATE_FAILED", message })}\n`,
      ],
    ];
    for (const [arguments_, stdout] of expected) {
      const result = await runCli(processes, home, arguments_);
      expect(result.exitCode, result.stderr).toBe(1);
      expect(result.stdout).toBe(stdout);
      expect(result.stderr).not.toContain(COMPLETE_CLI_IMPORT);
    }
  },
);
