import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { readEffectiveClientRegistrationConfiguration } from "../../../src/application/ClientConfigurationFiles.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { resolveMcpRegistrationClients } from "../../../src/application/McpRegistrationCatalog.js";
import {
  resolveSupportedClients,
  supportedClients,
} from "../../../src/application/SupportedClients.js";
import {
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import { prepareRegistration } from "../../../src/application/McpRegistrationConfiguration.js";
import {
  runUninstall,
  systemUninstallHost,
} from "../../../src/application/Uninstall.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const platform = process.platform;
const command = currentClientRegistrationCommand({ platform });

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const mimoRow = async (home: string, environment: NodeJS.ProcessEnv = {}) =>
  (await resolveSupportedClients(home, platform, environment)).find(
    ({ name }) => name === "mimo_code",
  );

const uninstallMimo = async (
  home: string,
  environment: NodeJS.ProcessEnv = {},
) => {
  const result = await runUninstall(
    false,
    systemUninstallHost(home, undefined, environment, platform),
  );
  return result.items.find(({ name }) => name === "mimo_code");
};

it("selects mimocode.jsonc under the XDG config home and honors MIMOCODE_HOME", async () => {
  const home = await createTestTempDirectory("rea-mimo-default-");
  const root = join(home, ".config", "mimocode");
  expect(
    supportedClients(home, platform, {}).find(
      ({ name }) => name === "mimo_code",
    ),
  ).toMatchObject({
    configPath: join(root, "mimocode.jsonc"),
    markerPath: root,
    configPaths: [
      join(root, "config.json"),
      join(root, "mimocode.json"),
      join(root, "mimocode.jsonc"),
    ],
  });
  const mimoHome = join(home, "mimo-home");
  expect(await mimoRow(home, { MIMOCODE_HOME: mimoHome })).toMatchObject({
    configPath: join(mimoHome, "config", "mimocode.jsonc"),
    markerPath: join(mimoHome, "config"),
  });
  const relative = await mimoRow(home, { MIMOCODE_HOME: "relative" });
  expect(relative?.configPathError).toContain("MIMOCODE_HOME");
});

it("preserves comments and unrelated settings, and a second setup leaves one entry", async () => {
  const home = await createTestTempDirectory("rea-mimo-jsonc-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  const target = join(root, "mimocode.jsonc");
  await writeFile(
    target,
    `{
  // keep me
  "theme": "dark",
  "mcp": { "other": { "type": "local", "command": ["x"] } }
}
`,
  );
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  expect(row.configPath).toBe(target);
  expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
    status: "configured",
  });
  const again = await mimoRow(home);
  if (again === undefined) throw new Error("MiMo Code row is missing");
  expect(await configureClientConfiguration(again, {}, command)).toMatchObject({
    status: "unchanged",
  });
  const text = await readFile(target, "utf8");
  expect(text).toContain("// keep me");
  const parsed = parseJsonc(text) as {
    theme?: string;
    mcp: Record<string, unknown>;
  };
  expect(parsed.theme).toBe("dark");
  expect(parsed.mcp.other).toEqual({ type: "local", command: ["x"] });
  expect(parsed.mcp.rea).toMatchObject({
    type: "local",
    command,
    enabled: true,
  });
  expect(Object.keys(parsed.mcp).sort()).toEqual(["other", "rea"]);
});

it("reads a project entry that disables the user registration", async () => {
  const home = await createTestTempDirectory("rea-mimo-project-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "mimocode.jsonc"),
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    }),
  );
  const project = join(home, "project");
  await mkdir(join(project, ".mimocode"), { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const override = join(project, ".mimocode", "mimocode.jsonc");
  await writeFile(
    override,
    JSON.stringify({ mcp: { rea: { enabled: false } } }),
  );
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
    { projectDirectory: project },
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(effective.value.activationConfigPath).toBe(override);
  expect(effective.value.document?.servers.rea).toMatchObject({
    disabled: true,
  });
});

it("identifies a Claude Code import and refuses to shadow a foreign one", async () => {
  const home = await createTestTempDirectory("rea-mimo-import-");
  const claudePath = join(home, ".claude.json");
  await writeFile(
    claudePath,
    JSON.stringify({
      mcpServers: { rea: { command: "other-server", args: ["serve"] } },
    }),
  );
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(effective.value.configPath).toBe(claudePath);
  expect(effective.value.document?.servers.rea).toMatchObject({
    type: "local",
    command: ["other-server", "serve"],
  });
  const configured = await configureClientConfiguration(row, {}, command);
  expect(configured.status).toBe("failed");
  if (
    configured.status === "failed" &&
    configured.reason === "registration_ownership"
  )
    expect(configured.detail).toContain(claudePath);
});

it("uninstall removes the owned entry, preserves a user-managed one, and reports an exposed import", async () => {
  const home = await createTestTempDirectory("rea-mimo-uninstall-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  const target = join(root, "mimocode.jsonc");
  await writeFile(
    target,
    JSON.stringify({
      mcp: {
        rea: { type: "local", command, enabled: true },
        other: { type: "local", command: ["x"] },
      },
    }),
  );
  expect((await uninstallMimo(home))?.status).toBe("removed");
  const after = parseJsonc(await readFile(target, "utf8")) as {
    mcp: Record<string, unknown>;
  };
  expect(after.mcp).not.toHaveProperty("rea");
  expect(after.mcp.other).toEqual({ type: "local", command: ["x"] });

  await writeFile(
    target,
    JSON.stringify({
      mcp: { rea: { type: "local", command: ["mine"], enabled: true } },
    }),
  );
  expect((await uninstallMimo(home))?.status).not.toBe("removed");
  const preserved = parseJsonc(await readFile(target, "utf8")) as {
    mcp: Record<string, unknown>;
  };
  expect(preserved.mcp.rea).toMatchObject({ command: ["mine"] });

  await writeFile(
    target,
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    }),
  );
  const claudePath = join(home, ".claude.json");
  await writeFile(
    claudePath,
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const exposed = await uninstallMimo(home);
  expect(exposed?.status).toBe("failed");
  expect(exposed?.detail).toContain(claudePath);
  const retained = parseJsonc(await readFile(target, "utf8")) as {
    mcp: Record<string, unknown>;
  };
  expect(retained.mcp).toHaveProperty("rea");
});

it("is selectable through rea mcp add as mimo-code", async () => {
  const home = await createTestTempDirectory("rea-mimo-add-");
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: home,
      home,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  expect(selected.value[0]?.configPath).toBe(
    join(home, ".config", "mimocode", "mimocode.jsonc"),
  );
});

it("does not edit project files during project uninstall", async () => {
  const home = await createTestTempDirectory("rea-mimo-project-uninstall-");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const target = join(project, "mimocode.jsonc");
  const original = JSON.stringify({
    mcp: { rea: { type: "local", command, enabled: true } },
  });
  await writeFile(target, original);
  const result = await runUninstall(
    false,
    systemUninstallHost(home, undefined, {}, platform, {}, project),
  );
  expect(
    result.items.find(({ name }) => name === "mimo_code")?.status,
  ).not.toBe("removed");
  expect(await readFile(target, "utf8")).toBe(original);
});

it("reports a project-only Claude import and honors the disable flag", async () => {
  const home = await createTestTempDirectory("rea-mimo-project-import-");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const claudePath = join(project, ".claude.json");
  await writeFile(
    claudePath,
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
    { projectDirectory: project },
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(effective.value.configPath).toBe(claudePath);
  expect(effective.value.scope).toBe("project");

  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "mimocode.jsonc"), "{}");
  const disabled = await mimoRow(home, {
    MIMOCODE_DISABLE_CLAUDE_CODE_MCP: "1",
  });
  if (disabled === undefined) throw new Error("MiMo Code row is missing");
  const hidden = await readEffectiveClientRegistrationConfiguration(
    disabled,
    undefined,
    platform,
    { projectDirectory: project },
  );
  if (!hidden.ok) throw new Error(hidden.error.detail);
  expect(hidden.value.declarations).toHaveLength(0);
});

it("fails closed when the Claude import cannot be read", async () => {
  const home = await createTestTempDirectory("rea-mimo-unreadable-import-");
  await mkdir(join(home, ".claude.json"));
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
  );
  expect(effective.ok).toBe(false);
  expect(await inspectClientConfiguration(row, {}, command)).toMatchObject({
    status: "invalid",
  });
  expect((await configureClientConfiguration(row, {}, command)).status).toBe(
    "failed",
  );
});

it("rejects a foreign import during inspection", async () => {
  const home = await createTestTempDirectory("rea-mimo-inspect-import-");
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: { rea: { command: "other-server", args: ["serve"] } },
    }),
  );
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  expect(await inspectClientConfiguration(row, {}, command)).toMatchObject({
    status: "invalid",
  });
});

it("preserves owned import settings when setup and mcp add shadow it", async () => {
  const home = await createTestTempDirectory("rea-mimo-owned-import-");
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
          timeout: 12345,
        },
      },
    }),
  );
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
    status: "configured",
  });
  const written = parseJsonc(await readFile(row.configPath, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(written.mcp.rea.environment).toEqual({
    GHIDRA_INSTALL_DIR: "/opt/ghidra",
  });
  expect(written.mcp.rea.timeout).toBe(12345);

  const addHome = await createTestTempDirectory("rea-mimo-owned-import-add-");
  await writeFile(
    join(addHome, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
          timeout: 12345,
        },
      },
    }),
  );
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: addHome,
      home: addHome,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  const client = selected.value[0];
  if (client === undefined) throw new Error("MiMo Code client is missing");
  const prepared = await prepareRegistration(
    client.configPath,
    client,
    { command: command[0] ?? "", args: command.slice(1) },
    platform,
    {},
  );
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea.environment).toEqual({
    GHIDRA_INSTALL_DIR: "/opt/ghidra",
  });
  expect(candidate.mcp.rea.timeout).toBe(12345);
});

it("writes the override file that loads last", async () => {
  const home = await createTestTempDirectory("rea-mimo-override-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "mimocode.jsonc"),
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    }),
  );
  const overrideDir = join(home, "override");
  await mkdir(overrideDir, { recursive: true });
  const override = join(overrideDir, "mimocode.jsonc");
  await writeFile(
    override,
    JSON.stringify({
      mcp: {
        rea: { type: "local", command, enabled: false },
      },
    }),
  );
  const row = await mimoRow(home, { MIMOCODE_CONFIG_DIR: overrideDir });
  if (row === undefined) throw new Error("MiMo Code row is missing");
  expect(row.configPath).toBe(override);
  expect(await inspectClientConfiguration(row, {}, command)).toMatchObject({
    status: "update",
  });
  expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
    status: "configured",
  });
  const written = parseJsonc(await readFile(override, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(written.mcp.rea).toMatchObject({ command, enabled: true });
});

it("uninstalls when a remaining native row still hides the import", async () => {
  const home = await createTestTempDirectory("rea-mimo-hidden-import-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "config.json"),
    JSON.stringify({
      mcp: { rea: { type: "local", command: ["mine"], enabled: true } },
    }),
  );
  await writeFile(
    join(root, "mimocode.jsonc"),
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    }),
  );
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const result = await uninstallMimo(home);
  expect(result?.detail ?? "").not.toContain(".claude.json");
});

it("keeps a disabled Claude import disabled when a lower file omits the row", async () => {
  const home = await createTestTempDirectory("rea-mimo-disabled-import-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "config.json"), JSON.stringify({ theme: "dark" }));
  await writeFile(join(root, "mimocode.jsonc"), "{}");
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          disabled: true,
        },
      },
    }),
  );
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: home,
      home,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  const client = selected.value[0];
  if (client === undefined) throw new Error("MiMo Code client is missing");
  const prepared = await prepareRegistration(
    client.configPath,
    client,
    { command: command[0] ?? "", args: command.slice(1) },
    platform,
    {},
  );
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea.enabled).toBe(false);
});

it("rejects an imported registration with an invalid environment", async () => {
  const home = await createTestTempDirectory("rea-mimo-invalid-import-env-");
  const invalid = JSON.stringify({
    mcpServers: {
      rea: {
        command: command[0],
        args: command.slice(1),
        env: { REA_MCP_INPUT_SCHEMA_PROFILE: "invalid" },
      },
    },
  });
  await writeFile(join(home, ".claude.json"), invalid);
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
  );
  expect(effective.ok).toBe(false);
  if (!effective.ok)
    expect(effective.error.detail).toContain("REA_MCP_INPUT_SCHEMA_PROFILE");

  const projectHome = await createTestTempDirectory(
    "rea-mimo-invalid-project-import-env-",
  );
  const project = join(projectHome, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  await writeFile(join(project, ".claude.json"), invalid);
  const projectRow = await mimoRow(projectHome);
  if (projectRow === undefined) throw new Error("MiMo Code row is missing");
  const projectEffective = await readEffectiveClientRegistrationConfiguration(
    projectRow,
    undefined,
    platform,
    { projectDirectory: project },
  );
  expect(projectEffective.ok).toBe(false);
  if (!projectEffective.ok)
    expect(projectEffective.error.detail).toContain(
      "REA_MCP_INPUT_SCHEMA_PROFILE",
    );
});

it("keeps a native lower-layer disable when mcp add writes a higher file", async () => {
  const home = await createTestTempDirectory("rea-mimo-native-disabled-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "config.json"),
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: false } },
    }),
  );
  await writeFile(join(root, "mimocode.jsonc"), "{}");
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: home,
      home,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  const client = selected.value[0];
  if (client === undefined) throw new Error("MiMo Code client is missing");
  const prepared = await prepareRegistration(
    client.configPath,
    client,
    { command: command[0] ?? "", args: command.slice(1) },
    platform,
    {},
  );
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea.command).toEqual(command);
  expect(candidate.mcp.rea.enabled).not.toBe(true);
});

it("validates the winning project import instead of the shadowed home import", async () => {
  const home = await createTestTempDirectory("rea-mimo-winning-import-");
  const entry = (profile: string) =>
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: { REA_MCP_INPUT_SCHEMA_PROFILE: profile },
        },
      },
    });
  await writeFile(join(home, ".claude.json"), entry("full"));
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const projectImport = join(project, ".claude.json");
  await writeFile(projectImport, entry("compact"));
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
    { projectDirectory: project },
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(effective.value.configPath).toBe(projectImport);
  expect(effective.value.scope).toBe("project");
});
