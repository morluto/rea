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

/**
 * Muse Code reads `settings.json` with a required numeric `schema_version`, so
 * setup has to persist it. Reporting success while the saved file lacks the field
 * would leave a registration Muse Code refuses.
 */
cliTest(
  "writes the schema version Muse Code requires into an existing settings file",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-muse-schema-version-");
    const directory = join(home, ".config", "muse");
    await mkdir(directory, { recursive: true });
    const settings = join(directory, "settings.json");
    await writeFile(settings, "{}\n");

    const run = runIn(cli, home);
    const result = await run([
      "setup",
      "--client",
      "muse",
      "--skill=false",
      "--yes",
      "--json",
    ]);
    expect(result.exitCode, result.stderr).toBe(0);

    const saved = JSON.parse(await readFile(settings, "utf8")) as {
      schema_version?: number;
      mcpServers?: Record<string, { type?: string }>;
    };
    expect(saved.schema_version).toBe(1);
    expect(saved.mcpServers?.rea?.type).toBe("stdio");
  },
);

/**
 * `mcp add` is a separate writer from setup, with its own path list, so the root
 * field has to be written there too or the client refuses the file it produced.
 */
cliTest(
  "writes the schema version Muse Code requires when mcp add registers it",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-muse-mcp-add-");
    const directory = join(home, ".config", "muse");
    await mkdir(directory, { recursive: true });
    const settings = join(directory, "settings.json");
    await writeFile(settings, "{}\n");

    const result = await runIn(
      cli,
      home,
    )(["mcp", "add", "--agent", "muse-code", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);

    const saved = JSON.parse(await readFile(settings, "utf8")) as {
      schema_version?: number;
      mcpServers?: Record<string, { type?: string }>;
    };
    expect(saved.schema_version).toBe(1);
    expect(saved.mcpServers?.rea?.type).toBe("stdio");
  },
);
