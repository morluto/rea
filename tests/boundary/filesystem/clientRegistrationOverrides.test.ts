import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import { readConfigurationFile } from "../../../src/application/ClientConfigurationFiles.js";
import { readClientPolicyBlock } from "../../../src/application/GeminiClientSettings.js";
import { readClientRegistrationInspections } from "../../../src/application/ClientRegistrationStatus.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import type { SetupClient } from "../../../src/application/SupportedClients.js";
import { supportedClientRegistrationProfile } from "../../fixtures/clientRegistrationProfile.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const client = (
  name: string,
  configPath: string,
  format: NonNullable<SetupClient["format"]>,
  settings: Partial<SetupClient> = {},
): SetupClient => ({
  name,
  registrationProfile: supportedClientRegistrationProfile(
    name as Parameters<typeof supportedClientRegistrationProfile>[0],
  ),
  configPath,
  format,
  ...settings,
});

const readUser = async (path: string, format: "json" | "toml") => {
  const read = await readConfigurationFile(path, format);
  if (!read.ok) throw read.error;
  return read.value;
};

it("reports a Qwen system exclusion instead of the user row", async () => {
  const home = await createTestTempDirectory("rea-qwen-exclude-");
  const system = join(home, "system.json");
  const project = join(home, "project", ".qwen", "settings.json");
  await writeFile(system, JSON.stringify({ mcp: { excluded: ["*"] } }));
  const qwen = client("qwen_code", join(home, "settings.json"), "json", {
    qwenSettings: {
      defaultsPath: join(home, "defaults.json"),
      systemPath: system,
      projectPath: project,
      platform: process.platform,
    },
  });
  expect(await readClientPolicyBlock(qwen, undefined)).toMatchObject({
    ok: true,
    value: expect.stringContaining(system),
  });
});

it("reports a Qwen project server that replaces the user entry", async () => {
  const home = await createTestTempDirectory("rea-qwen-project-");
  const configPath = join(home, "settings.json");
  const project = join(home, ".qwen", "settings.json");
  await mkdir(dirname(project), { recursive: true });
  const entry = (command: string) => ({
    mcpServers: { rea: { command, args: ["rea.mjs", "mcp"] } },
  });
  await writeFile(configPath, JSON.stringify(entry("/user/node")));
  await writeFile(project, JSON.stringify(entry("/project/node")));
  const user = await readUser(configPath, "json");
  const qwen = client("qwen_code", configPath, "json", {
    qwenSettings: {
      defaultsPath: join(home, "defaults.json"),
      systemPath: join(home, "system.json"),
      projectPath: project,
      platform: process.platform,
    },
  });
  expect(await readClientPolicyBlock(qwen, user)).toMatchObject({
    ok: true,
    value: expect.stringContaining(project),
  });
  await writeFile(project, JSON.stringify(entry("/user/node")));
  expect(await readClientPolicyBlock(qwen, user)).toEqual({
    ok: true,
    value: undefined,
  });
});

it("reports Claude Code exclusive control when managed-mcp.json is readable", async () => {
  const home = await createTestTempDirectory("rea-claude-managed-");
  const managed = join(home, "managed-mcp.json");
  await writeFile(managed, JSON.stringify({ mcpServers: {} }));
  const claude = client(
    "claude_code",
    join(home, ".claude.json"),
    "claude_code",
    {
      claudeManagedSettings: {
        managedMcpPath: managed,
        managedSettingsPath: join(home, "managed-settings.json"),
        platform: process.platform,
      },
    },
  );
  expect(await readClientPolicyBlock(claude, undefined)).toMatchObject({
    ok: true,
    value: expect.stringContaining("exclusive control"),
  });
});

it("reports a managed Claude server that replaces the user entry", async () => {
  const home = await createTestTempDirectory("rea-claude-provided-");
  const settings = join(home, "managed-settings.json");
  await writeFile(
    settings,
    JSON.stringify({
      managedMcpServers: {
        rea: { command: "/managed/node", args: ["rea.mjs", "mcp"] },
      },
    }),
  );
  const claude = client(
    "claude_code",
    join(home, ".claude.json"),
    "claude_code",
    {
      claudeManagedSettings: {
        managedMcpPath: join(home, "absent-managed-mcp.json"),
        managedSettingsPath: settings,
        platform: process.platform,
      },
    },
  );
  expect(await readClientPolicyBlock(claude, undefined)).toMatchObject({
    ok: true,
    value: expect.stringContaining(settings),
  });
});

it("reports Mastra MCP as disabled and reads the higher project file", async () => {
  const home = await createTestTempDirectory("rea-mastra-override-");
  const disabled = client("mastracode", join(home, "mcp.json"), "json", {
    mastraSettings: {
      mcpDisabled: true,
      projectPaths: [],
      platform: process.platform,
    },
  });
  expect(await readClientPolicyBlock(disabled, undefined)).toMatchObject({
    ok: true,
    value: expect.stringContaining("MASTRACODE_DISABLE_MCP"),
  });

  const global = join(home, "mcp.json");
  const project = join(home, ".mastracode", "mcp.json");
  const generic = join(home, ".mcp.json");
  await mkdir(dirname(project), { recursive: true });
  const entry = (command: string) => ({
    mcpServers: { rea: { command, args: ["rea.mjs", "mcp"] } },
  });
  await writeFile(global, JSON.stringify(entry("/global/node")));
  await writeFile(generic, JSON.stringify(entry("/generic/node")));
  await writeFile(project, JSON.stringify(entry("/project/node")));
  const user = await readUser(global, "json");
  const mastra = client("mastracode", global, "json", {
    mastraSettings: {
      mcpDisabled: false,
      projectPaths: [project, generic],
      platform: process.platform,
    },
  });
  expect(await readClientPolicyBlock(mastra, user)).toMatchObject({
    ok: true,
    value: expect.stringContaining(project),
  });
});

it("reports an Antigravity workspace server", async () => {
  const home = await createTestTempDirectory("rea-antigravity-project-");
  const project = join(home, ".agents", "mcp_config.json");
  await mkdir(dirname(project), { recursive: true });
  await writeFile(
    project,
    JSON.stringify({
      mcpServers: {
        rea: { command: "/workspace/node", args: ["rea.mjs", "mcp"] },
      },
    }),
  );
  const antigravity = client(
    "antigravity",
    join(home, "mcp_config.json"),
    "json",
    { antigravityProject: { path: project, platform: process.platform } },
  );
  expect(await readClientPolicyBlock(antigravity, undefined)).toMatchObject({
    ok: true,
    value: expect.stringContaining(project),
  });
});

it("uses a Codex project server only when its directory is trusted", async () => {
  const home = await createTestTempDirectory("rea-codex-trust-");
  const project = join(home, "work");
  const userPath = join(home, "config.toml");
  const projectPath = join(project, ".codex", "config.toml");
  await mkdir(dirname(projectPath), { recursive: true });
  const userToml = (trust: string) =>
    `[projects.${JSON.stringify(project)}]\ntrust_level = ${JSON.stringify(trust)}\n\n[mcp_servers.rea]\ncommand = "/user/node"\nargs = ["rea.mjs", "mcp"]\n`;
  await writeFile(
    projectPath,
    `[mcp_servers.rea]\ncommand = "/project/node"\nargs = ["rea.mjs", "mcp"]\n`,
  );
  const codex = client("codex", userPath, "toml", {
    codexProject: { directory: project, platform: process.platform },
  });
  await writeFile(userPath, userToml("untrusted"));
  expect(
    await readClientPolicyBlock(codex, await readUser(userPath, "toml")),
  ).toEqual({
    ok: true,
    value: undefined,
  });
  await writeFile(userPath, userToml("trusted"));
  expect(
    await readClientPolicyBlock(codex, await readUser(userPath, "toml")),
  ).toMatchObject({
    ok: true,
    value: expect.stringContaining(projectPath),
  });
});

it("doctor reports Qwen's system exclusion for the selected client", async () => {
  const home = await createTestTempDirectory("rea-qwen-doctor-");
  const system = join(home, "system.json");
  await writeFile(system, JSON.stringify({ mcp: { excluded: ["rea"] } }));
  const inspections = await readClientRegistrationInspections(home, undefined, {
    platform: process.platform,
    environment: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: join(home, "qwen-home"),
      QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(home, "defaults.json"),
    },
    selectedClientIds: ["qwen_code"],
  });
  expect(inspections.map(({ status }) => status)).toContainEqual(
    expect.objectContaining({
      client: "qwen_code",
      state: "manual",
      remediation: expect.stringContaining("mcp.excluded"),
    }),
  );
});

it("points Windsurf setup at the Cortex file Devin already owns", () => {
  const home = "/tmp/rea-windsurf-home";
  const rows = supportedClients(home, "linux", {});
  const windsurf = rows.find(({ name }) => name === "windsurf");
  const devin = rows.find(({ name }) => name === "devin");
  expect(windsurf?.configPath).toBe(devin?.configPath);
  expect(windsurf?.configPath).not.toContain(".codeium");
  expect(windsurf?.markerPath).toContain(".codeium");
});
