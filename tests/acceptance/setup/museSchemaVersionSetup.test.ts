import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";

const runIn = (cli: TestCli, home: string) => (arguments_: readonly string[]) =>
  cli.run({
    arguments: arguments_,
    cwd: home,
    environment: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
    },
  });

for (const command of ["setup", "mcp add"] as const) {
  for (const version of [undefined, 1, 3, "1"] as const) {
    cliTest(
      `${command} validates Muse settings version ${String(version)}`,
      async ({ cli }) => {
        const home = await createTestTempDirectory("rea-muse-version-");
        const directory = join(home, ".config", "muse");
        await mkdir(directory, { recursive: true });
        const settings = join(directory, "settings.json");
        const original =
          JSON.stringify({
            ...(version === undefined ? {} : { schema_version: version }),
            theme: "dark",
            mcpServers: { peer: { command: "peer" } },
          }) + "\n";
        await writeFile(settings, original);
        const result = await runIn(
          cli,
          home,
        )(
          command === "setup"
            ? ["setup", "--client", "muse", "--skill=false", "--yes", "--json"]
            : ["mcp", "add", "--agent", "muse-code", "--json"],
        );
        if (version === 3 || version === "1") {
          expect(result.exitCode, result.stdout + result.stderr).toBe(1);
          expect(await readFile(settings, "utf8")).toBe(original);
        } else {
          expect(result.exitCode, result.stdout + result.stderr).toBe(0);
          expect(JSON.parse(await readFile(settings, "utf8"))).toMatchObject({
            schema_version: 1,
            theme: "dark",
            mcpServers: { peer: { command: "peer" }, rea: { type: "stdio" } },
          });
        }
      },
    );
  }
}
