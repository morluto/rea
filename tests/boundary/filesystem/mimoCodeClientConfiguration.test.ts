import {
  mkdir,
  open,
  readFile,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { effectiveClientServer } from "../../../src/application/ClientConfigurationDocument.js";
import { readEffectiveClientRegistrationConfiguration } from "../../../src/application/ClientConfigurationFiles.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { readMimoCodeClaudeImport } from "../../../src/application/MimoCodeClaudeImport.js";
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
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  runUninstall,
  systemUninstallHost,
} from "../../../src/application/Uninstall.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { RetainedRegularFileCleanupFailure } from "../../../src/process/RegularFileRead.js";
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
      join(home, ".mimocode", "mimocode.json"),
      join(home, ".mimocode", "mimocode.jsonc"),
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
  const document = effective.value.document;
  if (document === undefined) throw new Error("MiMo Code entry is missing");
  expect(effectiveClientServer(document, "rea")).toMatchObject({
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

it("uninstall reports a project import that removal would expose", async () => {
  const home = await createTestTempDirectory("rea-mimo-uninstall-project-");
  const root = join(home, ".config", "mimocode");
  const project = join(home, "project");
  await mkdir(root, { recursive: true });
  await mkdir(project, { recursive: true });
  const target = join(root, "mimocode.jsonc");
  await writeFile(
    target,
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    }),
  );
  const projectImport = join(project, ".claude.json");
  await writeFile(
    projectImport,
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const exposed = await uninstallMimo(home);
    expect(exposed?.status).toBe("failed");
    expect(exposed?.detail).toContain(projectImport);
  } finally {
    cwd.mockRestore();
  }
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

it("refuses to shadow a foreign project import in setup and mcp add", async () => {
  const home = await createTestTempDirectory("rea-mimo-project-import-");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const projectImport = join(project, ".claude.json");
  await writeFile(
    projectImport,
    JSON.stringify({
      mcpServers: { rea: { command: "other-server", args: ["serve"] } },
    }),
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const configured = await configureClientConfiguration(row, {}, command);
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    )
      expect(configured.detail).toContain(projectImport);

    const selected = await resolveMcpRegistrationClients(
      {
        agents: ["mimo-code"],
        global: true,
        cwd: project,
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
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.error.message).toContain(projectImport);
  } finally {
    cwd.mockRestore();
  }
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

it("preserves owned project import settings when setup and mcp add shadow it", async () => {
  const entry = {
    command: command[0],
    args: command.slice(1),
    env: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
    timeout: 12345,
    disabled: true,
  };
  const home = await createTestTempDirectory("rea-mimo-owned-project-import-");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, ".claude.json"),
    JSON.stringify({ mcpServers: { rea: entry } }),
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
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
    expect(written.mcp.rea.enabled).toBe(true);
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory(
    "rea-mimo-owned-project-import-add-",
  );
  const addProject = join(addHome, "project");
  await mkdir(addProject, { recursive: true });
  await writeFile(
    join(addProject, ".claude.json"),
    JSON.stringify({ mcpServers: { rea: entry } }),
  );
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: addProject,
      home: addHome,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  const client = selected.value[0];
  if (client === undefined) throw new Error("MiMo Code client is missing");
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(addProject);
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
  }
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea.environment).toEqual({
    GHIDRA_INSTALL_DIR: "/opt/ghidra",
  });
  expect(candidate.mcp.rea.timeout).toBe(12345);
  expect(candidate.mcp.rea.enabled).toBe(false);
});

it("does not consult a project import a native project row suppresses", async () => {
  const writeProject = async (home: string) => {
    const project = join(home, "project");
    await mkdir(join(project, ".mimocode"), { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    await writeFile(
      join(project, ".mimocode", "mimocode.jsonc"),
      JSON.stringify({
        mcp: {
          rea: { type: "local", command: ["mine"], enabled: true },
        },
      }),
    );
    await writeFile(join(project, ".claude.json"), "{ malformed");
    return project;
  };

  const home = await createTestTempDirectory("rea-mimo-suppressed-import-");
  const project = await writeProject(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory(
    "rea-mimo-suppressed-import-add-",
  );
  const addProject = await writeProject(addHome);
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: addProject,
      home: addHome,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  const client = selected.value[0];
  if (client === undefined) throw new Error("MiMo Code client is missing");
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(addProject);
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
  }
  if (!prepared.ok) throw prepared.error;
});

it("does not treat a malformed native project file as absent", async () => {
  const writeProject = async (home: string) => {
    const project = join(home, "project");
    await mkdir(join(project, ".mimocode"), { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    const native = join(project, ".mimocode", "mimocode.jsonc");
    await writeFile(native, "{ malformed");
    await writeFile(
      join(project, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          rea: {
            command: command[0],
            args: command.slice(1),
            env: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
          },
        },
      }),
    );
    return { project, native };
  };

  const home = await createTestTempDirectory("rea-mimo-malformed-native-");
  const { project, native } = await writeProject(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const result = await configureClientConfiguration(row, {}, command);
    expect(result).toMatchObject({ status: "failed" });
    if (result.status === "failed" && "detail" in result)
      expect(result.detail).toContain(native);
    await expect(readFile(row.configPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory(
    "rea-mimo-malformed-native-add-",
  );
  const add = await writeProject(addHome);
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: add.project,
      home: addHome,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  const client = selected.value[0];
  if (client === undefined) throw new Error("MiMo Code client is missing");
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(add.project);
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
  }
  expect(prepared.ok).toBe(false);
  if (!prepared.ok) expect(prepared.error.message).toContain(add.native);
});

it("recommends setup for a repairable owned project import", async () => {
  const home = await createTestTempDirectory("rea-mimo-import-doctor-");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const projectImport = join(project, ".claude.json");
  const inspect = async (entry: Record<string, unknown>) => {
    await writeFile(
      projectImport,
      JSON.stringify({ mcpServers: { rea: entry } }),
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      return (
        await readClientRegistrationStatuses(home, undefined, {
          platform,
          environment: {},
          selectedClientIds: ["mimo_code"],
        })
      ).find(({ client }) => client === "mimo_code");
    } finally {
      cwd.mockRestore();
    }
  };

  const disabled = await inspect({
    command: command[0],
    args: command.slice(1),
    disabled: true,
  });
  expect(disabled).toMatchObject({
    state: "stale",
    scope: "project",
    config_path: projectImport,
  });
  expect(disabled?.remediation).toContain("rea setup");
  expect(disabled?.remediation).not.toContain("Update or remove");

  const stale = await inspect({
    command: "npx",
    args: ["-y", "rea-agents@1.0.0", "mcp"],
  });
  expect(stale).toMatchObject({
    state: "stale",
    scope: "project",
    config_path: projectImport,
  });
  expect(stale?.remediation).toContain("rea setup");
  expect(stale?.remediation).not.toContain("Update or remove");
  expect(stale?.remediation).not.toContain("Replace the launcher in");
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

it.each([
  { files: ["mimocode.jsonc"] },
  { files: ["mimocode.json", "mimocode.jsonc"] },
])(
  "keeps a native lower-layer disable when mcp add writes above $files",
  async ({ files }) => {
    const home = await createTestTempDirectory("rea-mimo-native-disabled-");
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        mcp: { rea: { type: "local", command, enabled: false } },
      }),
    );
    for (const file of files) await writeFile(join(root, file), "{}");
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
  },
);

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

it.each([
  [{ MIMOCODE_MIMO_ONLY: "1" }, true],
  [{ MIMOCODE_DISABLE_CLAUDE_CODE_MCP: "false" }, true],
  [{ MIMOCODE_DISABLE_CLAUDE_CODE: "0" }, true],
  [{ MIMOCODE_DISABLE_CLAUDE_CODE_MCP: "TRUE" }, false],
  [{ MIMOCODE_DISABLE_CLAUDE_CODE: "1" }, false],
])("follows MiMo Code's import flags for %j", async (environment, imports) => {
  const home = await createTestTempDirectory("rea-mimo-import-flags-");
  const row = await mimoRow(home, environment);
  expect(row?.claudeImportPaths).toEqual(
    imports ? [join(home, ".claude.json")] : undefined,
  );
});

it("orders project, home and override files the way MiMo Code loads them", async () => {
  const home = await createTestTempDirectory("rea-mimo-load-order-");
  const outer = join(home, "outer");
  const inner = join(outer, "inner");
  const override = join(home, "override");
  const files = [
    join(inner, "mimocode.json"),
    join(inner, ".mimocode", "mimocode.json"),
    join(outer, ".mimocode", "mimocode.json"),
    join(home, ".mimocode", "mimocode.json"),
    join(override, "mimocode.json"),
  ];
  await mkdir(inner, { recursive: true });
  await writeFile(join(outer, ".git"), "gitdir: elsewhere\n");
  for (const path of files) {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        mcp: { rea: { type: "local", command, enabled: true } },
      }),
    );
    const row = await mimoRow(home, { MIMOCODE_CONFIG_DIR: override });
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const effective = await readEffectiveClientRegistrationConfiguration(
      row,
      undefined,
      platform,
      { projectDirectory: inner },
    );
    if (!effective.ok) throw new Error(effective.error.detail);
    expect(effective.value.configPath).toBe(path);
  }
});

it("setup repairs a disabled row in the home .mimocode file", async () => {
  const home = await createTestTempDirectory("rea-mimo-home-directory-");
  const path = join(home, ".mimocode", "mimocode.json");
  await mkdir(join(home, ".mimocode"), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: false } },
    }),
  );
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  expect(row.configPath).toBe(path);
  await configureClientConfiguration(row, {}, command);
  const removed = await uninstallMimo(home);
  expect(removed?.status).toBe("removed");
  expect(await readFile(path, "utf8")).not.toContain('"rea"');
});

it("keeps the home import user-scoped when doctor runs from the home directory", async () => {
  const home = await createTestTempDirectory("rea-mimo-home-cwd-");
  const path = join(home, ".claude.json");
  await writeFile(
    path,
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
    { projectDirectory: home },
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(effective.value).toMatchObject({ configPath: path, scope: "user" });
  expect(effective.value).not.toHaveProperty("activationScope");
});

it.each([true, "false"])(
  "ignores the disabled key %j that MiMo Code strips",
  async (disabled) => {
    const home = await createTestTempDirectory("rea-mimo-stripped-key-");
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "mimocode.jsonc"),
      JSON.stringify({ mcp: { rea: { type: "local", command, disabled } } }),
    );
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const effective = await readEffectiveClientRegistrationConfiguration(
      row,
      undefined,
      platform,
    );
    if (!effective.ok) throw new Error(effective.error.detail);
    const document = effective.value.document;
    if (document === undefined) throw new Error("MiMo Code entry is missing");
    expect(effectiveClientServer(document, "rea")).not.toHaveProperty(
      "disabled",
    );
  },
);

it.skipIf(platform === "win32")(
  "refuses a Claude Code import that is not a regular file",
  async () => {
    const home = await createTestTempDirectory("rea-mimo-special-import-");
    const path = join(home, ".claude.json");
    await symlink("/dev/null", path);
    expect(await readMimoCodeClaudeImport([path])).toMatchObject({
      ok: false,
      error: { path, detail: expect.stringContaining("could not be read") },
    });
  },
);

it("retains ownership when closing a Claude Code import fails", async () => {
  const home = await createTestTempDirectory("rea-mimo-import-close-");
  const path = join(home, ".claude.json");
  await writeFile(
    path,
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const sample = await open(path, "r");
  const prototype = Object.getPrototypeOf(sample) as Pick<FileHandle, "stat">;
  await sample.close();
  const original = prototype.stat;
  const cleanupFailure = new Error("descriptor close failed");
  let restoreClose = () => {};
  const stat = vi
    .spyOn(prototype, "stat")
    .mockImplementationOnce(async function (this: FileHandle, ...args) {
      const close = vi
        .spyOn(this, "close")
        .mockRejectedValueOnce(cleanupFailure);
      restoreClose = () => close.mockRestore();
      return original.call(this, ...args);
    });
  try {
    const result = await readMimoCodeClaudeImport([path]);
    if (result.ok) throw new Error("Expected a retained cleanup failure");
    expect(result.error.cleanupFailure).toBeInstanceOf(
      RetainedRegularFileCleanupFailure,
    );
    const retained = result.error
      .cleanupFailure as RetainedRegularFileCleanupFailure;
    expect(retained.cleanupCause).toBe(cleanupFailure);
    await retained.cleanupLease.release();
  } finally {
    stat.mockRestore();
    restoreClose();
  }
});

it("binds a failed Claude Code import close to the workflow cleanup scope", async () => {
  const home = await createTestTempDirectory("rea-mimo-import-scope-");
  const path = join(home, ".claude.json");
  await writeFile(
    path,
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const sample = await open(path, "r");
  const prototype = Object.getPrototypeOf(sample) as Pick<FileHandle, "stat">;
  await sample.close();
  const original = prototype.stat;
  const cleanupFailure = new Error("descriptor close failed");
  let restoreClose = () => {};
  const stat = vi
    .spyOn(prototype, "stat")
    .mockImplementationOnce(async function (this: FileHandle, ...args) {
      const close = vi
        .spyOn(this, "close")
        .mockRejectedValueOnce(cleanupFailure)
        .mockRejectedValueOnce(cleanupFailure);
      restoreClose = () => close.mockRestore();
      return original.call(this, ...args);
    });
  const resources = new ArtifactResourceScope();
  try {
    const result = await readMimoCodeClaudeImport([path], resources);
    if (result.ok) throw new Error("Expected a retained cleanup failure");
    expect(result.error.cleanupFailure).toBeInstanceOf(
      RetainedRegularFileCleanupFailure,
    );
    expect(resources.hasPending).toBe(true);
    expect(resources.cleanupResources).toContain(path);
    await resources.close();
    expect(resources.hasPending).toBe(false);
  } finally {
    stat.mockRestore();
    restoreClose();
  }
});

it("validates merged MiMo Code layers instead of overridden values", async () => {
  const home = await createTestTempDirectory("rea-mimo-layered-env-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  const entry = (profile: string) =>
    JSON.stringify({
      mcp: {
        rea: {
          type: "local",
          command,
          enabled: true,
          environment: { REA_MCP_INPUT_SCHEMA_PROFILE: profile },
        },
      },
    });
  await writeFile(join(root, "config.json"), entry("full"));
  await writeFile(join(root, "mimocode.jsonc"), entry("compact"));
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(
    (await configureClientConfiguration(row, {}, command)).status,
  ).not.toBe("failed");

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
  expect(candidate.mcp.rea.environment).toEqual({
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  });
});

it("checks the home import when a native project row suppresses the project import", async () => {
  const writeProject = async (home: string) => {
    const project = join(home, "project");
    await mkdir(join(project, ".mimocode"), { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    await writeFile(
      join(project, ".mimocode", "mimocode.jsonc"),
      JSON.stringify({
        mcp: { rea: { type: "local", command: ["mine"], enabled: true } },
      }),
    );
    await writeFile(join(project, ".claude.json"), "{ malformed");
    const homeImport = join(home, ".claude.json");
    await writeFile(
      homeImport,
      JSON.stringify({
        mcpServers: { rea: { command: "other-server", args: ["serve"] } },
      }),
    );
    return { project, homeImport };
  };

  const home = await createTestTempDirectory("rea-mimo-home-import-");
  const { project, homeImport } = await writeProject(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const configured = await configureClientConfiguration(row, {}, command);
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    )
      expect(configured.detail).toContain(homeImport);
    await expect(readFile(row.configPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory("rea-mimo-home-import-add-");
  const add = await writeProject(addHome);
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: add.project,
      home: addHome,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  const client = selected.value[0];
  if (client === undefined) throw new Error("MiMo Code client is missing");
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(add.project);
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
  }
  expect(prepared.ok).toBe(false);
  if (!prepared.ok) expect(prepared.error.message).toContain(add.homeImport);
});

it("uninstalls past a project import a native project row suppresses", async () => {
  const home = await createTestTempDirectory("rea-mimo-uninstall-suppressed-");
  const root = join(home, ".config", "mimocode");
  const project = join(home, "project");
  await mkdir(root, { recursive: true });
  await mkdir(join(project, ".mimocode"), { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const target = join(root, "mimocode.jsonc");
  await writeFile(
    target,
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    }),
  );
  await writeFile(
    join(project, ".mimocode", "mimocode.jsonc"),
    JSON.stringify({
      mcp: { rea: { type: "local", command: ["mine"], enabled: true } },
    }),
  );
  await writeFile(join(project, ".claude.json"), "{ malformed");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    expect((await uninstallMimo(home))?.status).toBe("removed");
  } finally {
    cwd.mockRestore();
  }
  const after = parseJsonc(await readFile(target, "utf8")) as {
    mcp: Record<string, unknown>;
  };
  expect(after.mcp).not.toHaveProperty("rea");
});

it("uninstall checks the home import independently of a disabled project import", async () => {
  const home = await createTestTempDirectory("rea-mimo-uninstall-home-");
  const root = join(home, ".config", "mimocode");
  const project = join(home, "project");
  await mkdir(root, { recursive: true });
  await mkdir(project, { recursive: true });
  const target = join(root, "mimocode.jsonc");
  await writeFile(
    target,
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    }),
  );
  const homeImport = join(home, ".claude.json");
  await writeFile(
    homeImport,
    JSON.stringify({
      mcpServers: { rea: { command: "mine", args: ["serve"] } },
    }),
  );
  await writeFile(
    join(project, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: { command: "mine", args: ["serve"], disabled: true },
      },
    }),
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const exposed = await uninstallMimo(home);
    expect(exposed?.status).toBe("failed");
    expect(exposed?.detail).toContain(homeImport);
  } finally {
    cwd.mockRestore();
  }
  const retained = parseJsonc(await readFile(target, "utf8")) as {
    mcp: Record<string, unknown>;
  };
  expect(retained.mcp).toHaveProperty("rea");
});

it("keeps the home import launcher under a native project disable in doctor", async () => {
  const home = await createTestTempDirectory(
    "rea-mimo-import-project-disable-",
  );
  const project = join(home, "project");
  await mkdir(join(project, ".mimocode"), { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const homeImport = join(home, ".claude.json");
  await writeFile(
    homeImport,
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" },
          timeout: 12345,
        },
      },
    }),
  );
  const projectFile = join(project, ".mimocode", "mimocode.jsonc");
  await writeFile(
    projectFile,
    JSON.stringify({ mcp: { rea: { enabled: false } } }),
  );
  await writeFile(join(project, ".claude.json"), "{ malformed");
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
    { projectDirectory: project },
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(effective.value).toMatchObject({
    configPath: projectFile,
    scope: "project",
    launcherScope: "user",
    launcherConfigPath: homeImport,
    activationScope: "project",
    activationConfigPath: projectFile,
    importedRegistration: true,
  });
  const document = effective.value.document;
  if (document === undefined) throw new Error("MiMo Code entry is missing");
  expect(effectiveClientServer(document, "rea")).toMatchObject({
    command,
    disabled: true,
    environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" },
    timeout: 12345,
  });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const status = (
      await readClientRegistrationStatuses(home, undefined, {
        platform,
        environment: {},
        selectedClientIds: ["mimo_code"],
      })
    ).find(({ client }) => client === "mimo_code");
    expect(status).toMatchObject({
      state: "stale",
      scope: "project",
      config_path: projectFile,
      launcher_scope: "user",
    });
    expect(status?.remediation).toContain(projectFile);
  } finally {
    cwd.mockRestore();
  }
});

it("refuses a post-project write that would shadow a foreign project row", async () => {
  const writeProject = async (home: string) => {
    const project = join(home, "project");
    await mkdir(join(project, ".mimocode"), { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    const projectFile = join(project, ".mimocode", "mimocode.jsonc");
    await writeFile(
      projectFile,
      JSON.stringify({
        mcp: { rea: { type: "local", command: ["mine"], enabled: true } },
      }),
    );
    const override = join(home, ".mimocode", "mimocode.jsonc");
    await mkdir(join(home, ".mimocode"), { recursive: true });
    const original = JSON.stringify({ theme: "dark" });
    await writeFile(override, original);
    return { project, projectFile, override, original };
  };

  const home = await createTestTempDirectory("rea-mimo-post-project-");
  const { project, projectFile, override, original } = await writeProject(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(override);
    const configured = await configureClientConfiguration(row, {}, command);
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    )
      expect(configured.detail).toContain(projectFile);
    expect(await inspectClientConfiguration(row, {}, command)).toMatchObject({
      status: "invalid",
    });
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(override, "utf8")).toBe(original);

  const addHome = await createTestTempDirectory("rea-mimo-post-project-add-");
  const add = await writeProject(addHome);
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["mimo-code"],
      global: true,
      cwd: add.project,
      home: addHome,
      platform,
      environment: {},
    },
    new ArtifactResourceScope(),
  );
  if (!selected.ok) throw selected.error;
  const client = selected.value[0];
  if (client === undefined) throw new Error("MiMo Code client is missing");
  expect(client.configPath).toBe(add.override);
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(add.project);
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
  }
  expect(prepared.ok).toBe(false);
  if (!prepared.ok) expect(prepared.error.message).toContain(add.projectFile);
  expect(await readFile(add.override, "utf8")).toBe(add.original);
});
