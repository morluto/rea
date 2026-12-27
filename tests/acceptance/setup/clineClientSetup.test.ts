import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  cliTest,
  type CliResult,
  type TestCli,
} from "../../support/cli/cliFixture.js";

const [launcherCommand, ...launcherArgs] = currentClientRegistrationCommand({
  entrypointPath: resolve("scripts/rea.mjs"),
});

cliTest(
  "registers Cline at its documented path and preserves peers and backups",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-cline-home-");
    const config = join(
      home,
      ".cline",
      "data",
      "settings",
      "cline_mcp_settings.json",
    );
    const original = JSON.stringify({
      mcpServers: { peer: { command: "peer" } },
    });
    await mkdir(join(home, ".cline", "data", "settings"), { recursive: true });
    await writeFile(config, original);
    const first = await setupCline(cli, home);
    expect(first.exitCode, first.stdout).toBe(0);
    const configured = await readFile(config, "utf8");
    expect(JSON.parse(configured)).toEqual({
      mcpServers: {
        peer: { command: "peer" },
        rea: {
          command: launcherCommand,
          args: launcherArgs,
          env: {
            HOPPER_LAUNCHER_PATH: join(home, "missing-hopper"),
            GHIDRA_INSTALL_DIR: join(home, "missing-ghidra"),
            JAVA_HOME: join(home, "missing-java"),
          },
          timeout: 450,
        },
      },
    });
    expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
    const second = await setupCline(cli, home);
    expect(second.exitCode, second.stdout).toBe(0);
    expect(await readFile(config, "utf8")).toBe(configured);
    expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
    const skill = await cli.run({
      arguments: [
        "setup",
        "--skill-client",
        "cline",
        "--skill",
        "--dry-run",
        "--json",
      ],
      cwd: home,
      environment: clineEnvironment(home),
    });
    expect(skill.json).toMatchObject({
      plannedActions: [
        {
          id: "install_skill",
          target: join(home, ".agents", "skills", "reverse-engineer-anything"),
        },
      ],
    });
  },
);

cliTest(
  "honors CLINE_MCP_SETTINGS_PATH and leaves the default file absent",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-cline-override-");
    const override = join(home, "custom", "settings.json");
    const defaultPath = join(
      home,
      ".cline",
      "data",
      "settings",
      "cline_mcp_settings.json",
    );
    const result = await setupCline(cli, home, override);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(await readFile(override, "utf8"))).toEqual({
      mcpServers: {
        rea: {
          command: launcherCommand,
          args: launcherArgs,
          env: {
            HOPPER_LAUNCHER_PATH: join(home, "missing-hopper"),
            GHIDRA_INSTALL_DIR: join(home, "missing-ghidra"),
            JAVA_HOME: join(home, "missing-java"),
          },
          timeout: 450,
        },
      },
    });
    await expect(access(defaultPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

const clineEnvironment = (home: string, settingsPath?: string) => ({
  HOME: home,
  USERPROFILE: home,
  ...(settingsPath === undefined
    ? {}
    : { CLINE_MCP_SETTINGS_PATH: settingsPath }),
  HOPPER_LAUNCHER_PATH: join(home, "missing-hopper"),
  GHIDRA_INSTALL_DIR: join(home, "missing-ghidra"),
  JAVA_HOME: join(home, "missing-java"),
});

const setupCline = (
  cli: TestCli,
  home: string,
  settingsPath?: string,
): Promise<CliResult> =>
  cli.run({
    arguments: [
      "setup",
      "--client",
      "cline",
      "--skill=false",
      "--yes",
      "--json",
    ],
    cwd: home,
    environment: clineEnvironment(home, settingsPath),
  });

cliTest(
  "refreshes an owned nested Cline transport without losing its settings",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-cline-nested-");
    const config = join(
      home,
      ".cline",
      "data",
      "settings",
      "cline_mcp_settings.json",
    );
    expect((await setupCline(cli, home)).exitCode).toBe(0);
    const configured = JSON.parse(await readFile(config, "utf8"));
    const original = configured.mcpServers.rea;
    const transport = {
      type: "stdio",
      command: original.command,
      args: original.args,
      env: { ...original.env, CLINE_NESTED_VALUE: "caller selected" },
      cwd: home,
      metadata: { selected: "nested transport" },
    };
    const nested = {
      ...configured,
      mcpServers: {
        ...configured.mcpServers,
        peer: { command: "recorded-peer" },
        rea: {
          transport,
          env: { SHADOWED_OUTER_VALUE: "retained but not selected" },
          metadata: { selected: "outer registration" },
        },
      },
    };
    await writeFile(config, JSON.stringify(nested));
    const refreshed = await setupCline(cli, home);
    expect(refreshed.exitCode, refreshed.stdout).toBe(0);
    const after = await readFile(config, "utf8");
    expect(JSON.parse(after)).toEqual({
      ...nested,
      mcpServers: {
        ...nested.mcpServers,
        rea: { ...nested.mcpServers.rea, timeout: 450 },
      },
    });
    const doctor = await cli.run({
      arguments: ["doctor", "--client", "cline", "--json"],
      cwd: home,
      environment: clineEnvironment(home),
    });
    expect(doctor.json).toMatchObject({
      identity: {
        registrations: [
          expect.objectContaining({
            client: "cline",
            state: "aligned",
            command_identity: "owned",
          }),
        ],
      },
    });
    expect((await setupCline(cli, home)).exitCode).toBe(0);
    expect(await readFile(config, "utf8")).toBe(after);
    const removal = await cli.run({
      arguments: ["uninstall", "--json"],
      cwd: home,
      environment: clineEnvironment(home),
    });
    expect(removal.exitCode, removal.stdout).toBe(0);
    expect(JSON.parse(await readFile(config, "utf8"))).toEqual({
      ...nested,
      mcpServers: { peer: { command: "recorded-peer" } },
    });
  },
);
