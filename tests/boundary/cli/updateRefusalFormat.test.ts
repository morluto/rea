import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

import { cliTest } from "../../support/cli/cliFixture.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";

cliTest.for(["csv", "tsv"])(
  "an --update refusal remains structured JSON when %s output is requested",
  async (format, { cli }) => {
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
      format,
      "--filter-output",
      "rows",
      "--columns",
      "id",
    ]);

    expect(reply.exitCode).toBe(1);
    expect(JSON.parse(reply.stdout)).toMatchObject({
      code: "UPDATE_FAILED",
      message: expect.stringContaining("rea update"),
    });
  },
);
