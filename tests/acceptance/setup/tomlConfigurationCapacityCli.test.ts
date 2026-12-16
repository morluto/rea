import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { tomlSetupCli } from "./tomlSetupCli.js";

for (const scenario of [
  { client: "codex", path: ".codex/config.toml", line: "\n" },
  { client: "grok_build", path: ".grok/config.toml", line: "# retained\n" },
] as const)
  cliTest(
    `${scenario.client} setup and uninstall preserve large valid TOML documents`,
    async ({ cli }) => {
      const home = await createTestTempDirectory("rea-toml-capacity-");
      const config = join(home, scenario.path);
      const original =
        'model = "local-control"\n' +
        scenario.line.repeat(140_000) +
        '[mcp_servers.other]\ncommand = "other-local-control"\n';
      await mkdir(dirname(config), { recursive: true });
      await writeFile(config, original);
      const setup = tomlSetupCli(cli, home, [scenario.client], {
        GROK_HOME: join(home, ".grok"),
      });
      await setup.expectPreview();
      expect(await readFile(config, "utf8")).toBe(original);

      const applied = await setup.apply();
      expect(applied.exitCode, applied.stdout).toBe(0);
      expect(applied.json).toMatchObject({
        status: "ready",
        clients: { [scenario.client]: { status: "configured" } },
      });
      expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
      const configured = await readFile(config, "utf8");
      expect(configured.startsWith(original.trimEnd())).toBe(true);
      expect(parseToml(configured)).toMatchObject({
        mcp_servers: { other: { command: "other-local-control" }, rea: {} },
      });

      await setup.expectNoNewActions();
      expect(await readFile(config, "utf8")).toBe(configured);

      await setup.expectUninstallComplete();
      const remaining = await readFile(config, "utf8");
      expect(remaining.startsWith(original.trimEnd())).toBe(true);
      expect(parseToml(remaining)).toEqual(parseToml(original));
      expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
    },
  );
