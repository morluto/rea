import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { unrelatedValues } from "../../fixtures/unrelatedTomlValues.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { tomlSetupCli } from "./tomlSetupCli.js";

const scenarios = [
  {
    client: "grok_build",
    path: ".grok/config.toml",
    unrelated: { model: "x", mcp_servers: { other: { command: "other" } } },
    original: [
      "# root explanation",
      'model = "x" # inline model note',
      "",
      "# about rea",
      "[mcp_servers.rea]",
      "# inside the rea table",
      'command = "npx"',
      'args = ["-y", "rea-agents@6.1.0", "mcp"]',
      "",
      "# between rea and its environment",
      "[mcp_servers.rea.env]",
      'OLD = "value"',
      "# after the rea environment",
      "",
      "# about the other server",
      "[mcp_servers.other]",
      'command = "other" # other inline note',
      "",
      "# trailing note about the file",
      "",
    ].join("\n"),
    comments: [
      "# root explanation",
      'model = "x" # inline model note',
      "# about rea",
      "# inside the rea table",
      "# between rea and its environment",
      "# after the rea environment",
      "# about the other server",
      'command = "other" # other inline note',
      "# trailing note about the file",
    ],
  },
  {
    client: "codex",
    path: ".codex/config.toml",
    unrelated: {},
    original: [
      "# about rea",
      "[mcp_servers.rea]",
      'command = "npx"',
      'args = ["-y", "rea-agents@6.1.0", "mcp"]',
      "# trailing note without a line break",
    ].join("\n"),
    comments: ["# about rea", "# trailing note without a line break"],
  },
] as const;

cliTest(
  "TOML setup and uninstall keep comments around middle and final registrations",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-toml-comments-");
    const configs = scenarios.map((scenario) => ({
      ...scenario,
      path: join(home, scenario.path),
    }));
    for (const config of configs) {
      await mkdir(dirname(config.path), { recursive: true });
      await writeFile(config.path, config.original);
    }
    const setup = tomlSetupCli(
      cli,
      home,
      configs.map(({ client }) => client),
      { GROK_HOME: join(home, ".grok") },
    );
    await setup.expectPreview();
    for (const { path, original } of configs)
      expect(await readFile(path, "utf8"), path).toBe(original);

    const applied = await setup.apply();
    expect(applied.exitCode, applied.stdout).toBe(0);
    expect(applied.json).toMatchObject({
      status: "ready",
      clients: {
        codex: { status: "configured" },
        grok_build: { status: "configured" },
      },
    });
    const configured = [];
    for (const { path, original, comments, unrelated } of configs) {
      const text = await readFile(path, "utf8");
      configured.push({ path, text });
      for (const comment of comments) expect(text, path).toContain(comment);
      expect(text, path).not.toContain("rea-agents@6.1.0");
      expect(unrelatedValues(text), path).toEqual(unrelated);
      expect(parseToml(text), path).toHaveProperty("mcp_servers.rea.command");
      expect(await readFile(`${path}.rea.backup`, "utf8"), path).toBe(original);
    }

    await setup.expectNoNewActions();
    for (const { path, text } of configured)
      expect(await readFile(path, "utf8"), path).toBe(text);

    await setup.expectUninstallComplete();
    for (const { path, comments, unrelated } of configs) {
      const text = await readFile(path, "utf8");
      for (const comment of comments) expect(text, path).toContain(comment);
      expect(parseToml(text), path).not.toHaveProperty("mcp_servers.rea");
      expect(unrelatedValues(text), path).toEqual(unrelated);
      expect(text.endsWith("\n"), path).toBe(true);
    }
  },
);

cliTest(
  "mcp add preserves the Grok disable list and its comments until explicit setup",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-grok-disabled-");
    const grok = join(home, ".grok");
    await mkdir(grok);
    const path = join(grok, "config.toml");
    const policy = 'disabled_mcp_servers = ["other", "rea"] # paused';
    const original = [
      policy,
      "[mcp_servers.rea]",
      'command = "npx"',
      'args = ["-y", "rea-agents@6.1.0", "mcp"]',
      "startup_timeout_sec = 30",
      "",
    ].join("\n");
    await writeFile(path, original);
    const add = () =>
      cli.run({
        arguments: ["mcp", "add", "--agent", "grok-build", "--json"],
        cwd: home,
        environment: { HOME: home, USERPROFILE: home, GROK_HOME: grok },
      });

    const added = await add();
    expect(added.exitCode, added.stdout).toBe(0);
    expect(added.json).toMatchObject({ clients: [{ status: "configured" }] });
    const refreshed = await readFile(path, "utf8");
    expect(refreshed).toContain(policy);
    expect(refreshed).not.toContain("rea-agents@6.1.0");
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    expect((await add()).json).toMatchObject({
      clients: [{ status: "unchanged" }],
    });
    expect(await readFile(path, "utf8")).toBe(refreshed);

    const setup = tomlSetupCli(cli, home, ["grok_build"], { GROK_HOME: grok });
    const applied = await setup.apply();
    expect(applied.exitCode, applied.stdout).toBe(0);
    expect(parseToml(await readFile(path, "utf8"))).toMatchObject({
      disabled_mcp_servers: ["other"],
    });
  },
);
