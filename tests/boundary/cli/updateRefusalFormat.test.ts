import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

import { cliTest } from "../../support/cli/cliFixture.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";

cliTest(
  "an --update refusal degrades csv output to json instead of failing delimited rendering",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-update-refusal-");
    const environment = await registrationEnvironment(home);
    const run = (arguments_: readonly string[]) =>
      cli.run({
        arguments: arguments_,
        cwd: home,
        environment,
      });

    const reply = await run([
      "providers",
      "--update",
      "--format",
      "csv",
      "--filter-output",
      "rows",
      "--columns",
      "id",
    ]);

    expect(reply.exitCode).toBe(1);
    const payload = JSON.parse(reply.stdout) as {
      code?: string;
      message?: string;
      category?: string;
    };
    expect(payload.code).toBe("UPDATE_FAILED");
    expect(payload.message).toContain("rea update");
    // The unrelated delimited-table error must not replace the refusal.
    expect(payload.category).not.toBe("invalid_input");
    expect(reply.stdout).not.toContain("does not contain a row array");
  },
);
