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

for (const repairCommand of ["setup", "mcp add"] as const)
  cliTest(
    `doctor keeps an unversioned Muse registration owned until ${repairCommand} repairs it`,
    async ({ cli }) => {
      const home = await createTestTempDirectory("rea-muse-readiness-");
      const directory = join(home, ".config", "muse");
      await mkdir(directory, { recursive: true });
      const settings = join(directory, "settings.json");
      await writeFile(
        settings,
        JSON.stringify({
          theme: "dark",
          mcpServers: { peer: { command: "peer" } },
        }) + "\n",
      );
      const run = runIn(cli, home);
      const setup = () =>
        run(["setup", "--client", "muse", "--skill=false", "--yes", "--json"]);
      const initial = await setup();
      expect(initial.exitCode, initial.stdout + initial.stderr).toBe(0);
      const withoutVersion = JSON.parse(await readFile(settings, "utf8"));
      delete withoutVersion.schema_version;
      const original = JSON.stringify(withoutVersion) + "\n";
      await writeFile(settings, original);

      const stale = await run([
        "doctor",
        "--client",
        "muse",
        "--skill=false",
        "--json",
      ]);
      expect(stale.json).toMatchObject({
        identity: {
          registrations: expect.arrayContaining([
            expect.objectContaining({
              client: "muse",
              state: "stale",
              command_identity: "owned",
              remediation: expect.stringContaining("setup"),
            }),
          ]),
        },
      });
      expect(await readFile(settings, "utf8")).toBe(original);

      const repaired =
        repairCommand === "setup"
          ? await setup()
          : await run(["mcp", "add", "--agent", "muse-code", "--json"]);
      expect(repaired.exitCode, repaired.stdout + repaired.stderr).toBe(0);
      expect(JSON.parse(await readFile(settings, "utf8"))).toMatchObject({
        schema_version: 1,
        theme: "dark",
        mcpServers: { peer: { command: "peer" } },
      });
      const aligned = await run([
        "doctor",
        "--client",
        "muse",
        "--skill=false",
        "--json",
      ]);
      expect(aligned.json).toMatchObject({
        identity: {
          registrations: expect.arrayContaining([
            expect.objectContaining({
              client: "muse",
              state: "aligned",
              command_identity: "owned",
            }),
          ]),
        },
      });

      const beforeRemoval = JSON.parse(await readFile(settings, "utf8"));
      delete beforeRemoval.schema_version;
      await writeFile(settings, JSON.stringify(beforeRemoval) + "\n");
      const removed = await run(["uninstall", "--json"]);
      expect(removed.json).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ name: "muse", status: "removed" }),
        ]),
      });
      expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({
        theme: "dark",
        mcpServers: { peer: { command: "peer" } },
      });
    },
  );
