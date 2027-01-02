import {
  mkdir,
  open,
  readFile,
  stat as statPath,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { effectiveClientServer } from "../../../src/application/ClientConfigurationDocument.js";
import {
  readEffectiveClientRegistrationConfiguration,
  withoutMimoCodeProjectOverrides,
} from "../../../src/application/ClientConfigurationFiles.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { readMimoCodeClaudeImport } from "../../../src/application/MimoCodeClaudeImport.js";
import { resolveMcpRegistrationClients } from "../../../src/application/McpRegistrationCatalog.js";
import {
  resolveSupportedClients,
  supportedClients,
} from "../../../src/application/SupportedClients.js";
import {
  ClientConfigurationCleanupRollbackFailure,
  clientRefreshRefusal,
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import { prepareRegistration } from "../../../src/application/McpRegistrationConfiguration.js";
import { configureDetectedClients } from "../../../src/application/SetupClients.js";
import { registerMcpClient } from "../../../src/application/McpClientRegistration.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  runUninstall,
  systemUninstallHost,
} from "../../../src/application/Uninstall.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { RegularFileCleanupFailure } from "../../../src/filesystem/OwnedRegularFile.js";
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

const writeMimoProjectRow = async (
  home: string,
  projectEntry: Record<string, unknown>,
  homeImport = false,
) => {
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  if (homeImport)
    await writeFile(
      join(home, ".claude.json"),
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
  else
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        mcp: { rea: { type: "local", command, enabled: true } },
      }),
    );
  const project = join(home, "project");
  await mkdir(join(project, ".mimocode"), { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const projectFile = join(project, ".mimocode", "mimocode.jsonc");
  const projectText = JSON.stringify({ mcp: { rea: projectEntry } });
  await writeFile(projectFile, projectText);
  const override = join(home, ".mimocode", "mimocode.jsonc");
  await mkdir(join(home, ".mimocode"), { recursive: true });
  await writeFile(override, "{}");
  return { project, projectFile, projectText, override };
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

it("does not report a home import a native user row suppresses in doctor", async () => {
  const home = await createTestTempDirectory("rea-mimo-suppressed-home-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  const native = join(root, "mimocode.jsonc");
  await writeFile(native, JSON.stringify({ mcp: { rea: { enabled: true } } }));
  await writeFile(
    join(home, ".claude.json"),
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
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(effective.value.configPath).toBe(native);
  expect(effective.value.importedRegistration).toBeUndefined();
  const document = effective.value.document;
  if (document === undefined) throw new Error("MiMo Code entry is missing");
  expect(effectiveClientServer(document, "rea")).toEqual({
    disabled: false,
  });

  const project = join(home, "project");
  await mkdir(join(project, ".mimocode"), { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const projectFile = join(project, ".mimocode", "mimocode.jsonc");
  await writeFile(
    projectFile,
    JSON.stringify({
      mcp: {
        rea: {
          environment: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
          timeout: 12345,
        },
      },
    }),
  );
  const projectEffective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
    { projectDirectory: project },
  );
  if (!projectEffective.ok) throw new Error(projectEffective.error.detail);
  expect(projectEffective.value.configPath).toBe(projectFile);
  expect(projectEffective.value.importedRegistration).toBeUndefined();
  const projectDocument = projectEffective.value.document;
  if (projectDocument === undefined)
    throw new Error("MiMo Code entry is missing");
  expect(effectiveClientServer(projectDocument, "rea")).toEqual({
    disabled: false,
    environment: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
    timeout: 12345,
  });

  const importHome = await createTestTempDirectory(
    "rea-mimo-project-import-under-user-",
  );
  const importRoot = join(importHome, ".config", "mimocode");
  await mkdir(importRoot, { recursive: true });
  await writeFile(
    join(importRoot, "mimocode.jsonc"),
    JSON.stringify({ mcp: { rea: { enabled: true } } }),
  );
  const importProject = join(importHome, "project");
  await mkdir(importProject, { recursive: true });
  await writeFile(join(importProject, ".git"), "gitdir: elsewhere\n");
  const projectImport = join(importProject, ".claude.json");
  await writeFile(
    projectImport,
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const importRow = await mimoRow(importHome);
  if (importRow === undefined) throw new Error("MiMo Code row is missing");
  const imported = await readEffectiveClientRegistrationConfiguration(
    importRow,
    undefined,
    platform,
    { projectDirectory: importProject },
  );
  if (!imported.ok) throw new Error(imported.error.detail);
  expect(imported.value.configPath).toBe(projectImport);
  expect(imported.value.importedRegistration).toBe(true);
  const importedDocument = imported.value.document;
  if (importedDocument === undefined)
    throw new Error("MiMo Code entry is missing");
  expect(effectiveClientServer(importedDocument, "rea")).toMatchObject({
    command,
    disabled: false,
  });
});

it("writes above a settings-only project row over an owned lower launcher", async () => {
  const settings = {
    environment: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
    timeout: 12345,
  };

  const home = await createTestTempDirectory("rea-mimo-settings-project-");
  const { project, projectFile, projectText, override } =
    await writeMimoProjectRow(home, settings);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(override);
    expect(await inspectClientConfiguration(row, {}, command)).toMatchObject({
      status: "update",
    });
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    const effective = await readEffectiveClientRegistrationConfiguration(
      row,
      undefined,
      platform,
      { projectDirectory: project },
    );
    if (!effective.ok) throw new Error(effective.error.detail);
    const document = effective.value.document;
    if (document === undefined) throw new Error("MiMo Code entry is missing");
    expect(effectiveClientServer(document, "rea")).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
      timeout: 12345,
    });
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(projectFile, "utf8")).toBe(projectText);

  const addHome = await createTestTempDirectory(
    "rea-mimo-settings-project-add-",
  );
  const add = await writeMimoProjectRow(addHome, settings);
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
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea.command).toEqual(command);
  expect(await readFile(add.projectFile, "utf8")).toBe(add.projectText);

  const importHome = await createTestTempDirectory(
    "rea-mimo-settings-project-import-",
  );
  const imported = await writeMimoProjectRow(
    importHome,
    { timeout: 12345 },
    true,
  );
  const importCwd = vi.spyOn(process, "cwd").mockReturnValue(imported.project);
  try {
    const row = await mimoRow(importHome);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(imported.override);
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    const written = parseJsonc(await readFile(imported.override, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea.environment).toEqual({
      GHIDRA_INSTALL_DIR: "/opt/ghidra",
    });
  } finally {
    importCwd.mockRestore();
  }
  expect(await readFile(imported.projectFile, "utf8")).toBe(
    imported.projectText,
  );
});

it("still refuses a foreign project row over an owned lower launcher", async () => {
  const foreignHome = await createTestTempDirectory(
    "rea-mimo-foreign-project-over-owned-",
  );
  const foreign = await writeMimoProjectRow(foreignHome, {
    type: "local",
    command: ["mine"],
    enabled: true,
  });
  const foreignCwd = vi.spyOn(process, "cwd").mockReturnValue(foreign.project);
  try {
    const row = await mimoRow(foreignHome);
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
      expect(configured.detail).toContain(foreign.projectFile);
  } finally {
    foreignCwd.mockRestore();
  }
  expect(await readFile(foreign.override, "utf8")).toBe("{}");
});

it("checks the home import before a global write over a project import", async () => {
  const writeImports = async (home: string, homeCommand: string) => {
    const homeImport = join(home, ".claude.json");
    await writeFile(
      homeImport,
      JSON.stringify({
        mcpServers: { rea: { command: homeCommand, args: ["serve"] } },
      }),
    );
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(
      join(project, ".claude.json"),
      JSON.stringify({
        mcpServers: { rea: { command: command[0], args: command.slice(1) } },
      }),
    );
    return { homeImport, project };
  };

  const home = await createTestTempDirectory("rea-mimo-both-imports-");
  const { homeImport, project } = await writeImports(home, "other-server");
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

  const addHome = await createTestTempDirectory("rea-mimo-both-imports-add-");
  const add = await writeImports(addHome, "other-server");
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

  const ownedHome = await createTestTempDirectory(
    "rea-mimo-both-imports-owned-",
  );
  const owned = await writeImports(ownedHome, command[0] ?? "");
  await writeFile(
    owned.homeImport,
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const ownedCwd = vi.spyOn(process, "cwd").mockReturnValue(owned.project);
  try {
    const row = await mimoRow(ownedHome);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
  } finally {
    ownedCwd.mockRestore();
  }
});

it("refuses to collapse differing home and project import settings into one global row", async () => {
  const writeImports = async (home: string) => {
    const homeImport = join(home, ".claude.json");
    await writeFile(
      homeImport,
      JSON.stringify({
        mcpServers: {
          rea: {
            command: command[0],
            args: command.slice(1),
            env: { GHIDRA_INSTALL_DIR: "/home/ghidra" },
            timeout: 111,
          },
        },
      }),
    );
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    const projectImport = join(project, ".claude.json");
    await writeFile(
      projectImport,
      JSON.stringify({
        mcpServers: {
          rea: {
            command: command[0],
            args: command.slice(1),
            env: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
            timeout: 222,
          },
        },
      }),
    );
    return { homeImport, project, projectImport };
  };

  const home = await createTestTempDirectory("rea-mimo-import-scopes-");
  const fixture = await writeImports(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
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
    ) {
      expect(configured.detail).toContain(fixture.homeImport);
      expect(configured.detail).toContain(fixture.projectImport);
    }
    await expect(readFile(row.configPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory("rea-mimo-import-scopes-add-");
  const add = await writeImports(addHome);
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
  if (!prepared.ok) {
    expect(prepared.error.message).toContain(add.homeImport);
    expect(prepared.error.message).toContain(add.projectImport);
  }
});

it("refuses to drop home-only import settings when the project import omits them", async () => {
  const writeImports = async (home: string) => {
    const homeImport = join(home, ".claude.json");
    await writeFile(
      homeImport,
      JSON.stringify({
        mcpServers: {
          rea: {
            command: command[0],
            args: command.slice(1),
            env: { GHIDRA_INSTALL_DIR: "/home/ghidra" },
            timeout: 111,
          },
        },
      }),
    );
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    const projectImport = join(project, ".claude.json");
    await writeFile(
      projectImport,
      JSON.stringify({
        mcpServers: {
          rea: { command: command[0], args: command.slice(1) },
        },
      }),
    );
    return { homeImport, project, projectImport };
  };

  const home = await createTestTempDirectory("rea-mimo-import-home-only-");
  const fixture = await writeImports(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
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
    ) {
      expect(configured.detail).toContain(fixture.homeImport);
      expect(configured.detail).toContain(fixture.projectImport);
    }
    await expect(readFile(row.configPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory(
    "rea-mimo-import-home-only-add-",
  );
  const add = await writeImports(addHome);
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
  if (!prepared.ok) {
    expect(prepared.error.message).toContain(add.homeImport);
    expect(prepared.error.message).toContain(add.projectImport);
  }
});

it.each([
  { homeDisabled: true, projectDisabled: false },
  { homeDisabled: false, projectDisabled: true },
])(
  "refuses to collapse import scopes that differ only in activation ($homeDisabled/$projectDisabled)",
  async ({ homeDisabled, projectDisabled }) => {
    const writeImports = async (home: string) => {
      const entry = (disabled: boolean) =>
        JSON.stringify({
          mcpServers: {
            rea: {
              command: command[0],
              args: command.slice(1),
              env: { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
              timeout: 111,
              disabled,
            },
          },
        });
      const homeImport = join(home, ".claude.json");
      await writeFile(homeImport, entry(homeDisabled));
      const project = join(home, "project");
      await mkdir(project, { recursive: true });
      const projectImport = join(project, ".claude.json");
      await writeFile(projectImport, entry(projectDisabled));
      return { homeImport, project, projectImport };
    };

    const home = await createTestTempDirectory("rea-mimo-import-activation-");
    const fixture = await writeImports(home);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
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
      ) {
        expect(configured.detail).toContain(fixture.homeImport);
        expect(configured.detail).toContain(fixture.projectImport);
      }
      await expect(readFile(row.configPath, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      cwd.mockRestore();
    }

    const addHome = await createTestTempDirectory(
      "rea-mimo-import-activation-add-",
    );
    const add = await writeImports(addHome);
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
    if (!prepared.ok) {
      expect(prepared.error.message).toContain(add.homeImport);
      expect(prepared.error.message).toContain(add.projectImport);
    }
  },
);

it("validates the environment after the project import overrides a lower fragment", async () => {
  const writeFixture = async (home: string, imported: boolean) => {
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        mcp: {
          rea: {
            environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "full" },
          },
        },
      }),
    );
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    if (imported)
      await writeFile(
        join(project, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            rea: {
              command: command[0],
              args: command.slice(1),
              env: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" },
            },
          },
        }),
      );
    return { project };
  };

  const home = await createTestTempDirectory("rea-mimo-shadowed-fragment-");
  const { project } = await writeFixture(home, true);
  const row = await mimoRow(home);
  if (row === undefined) throw new Error("MiMo Code row is missing");
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
    { projectDirectory: project },
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  if (effective.value.document === undefined)
    throw new Error("Effective MiMo Code document is missing");
  expect(effectiveClientServer(effective.value.document, "rea")).toMatchObject({
    environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" },
  });

  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    expect(
      await inspectClientConfiguration(row, {}, command),
    ).not.toMatchObject({ status: "invalid" });
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
  } finally {
    cwd.mockRestore();
  }
  const written = parseJsonc(await readFile(row.configPath, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(written.mcp.rea).toMatchObject({
    command,
    environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" },
  });

  const addHome = await createTestTempDirectory(
    "rea-mimo-shadowed-fragment-add-",
  );
  const add = await writeFixture(addHome, true);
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
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea).toMatchObject({
    command,
    environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" },
  });

  const bareHome = await createTestTempDirectory(
    "rea-mimo-unshadowed-fragment-",
  );
  const bare = await writeFixture(bareHome, false);
  const bareRow = await mimoRow(bareHome);
  if (bareRow === undefined) throw new Error("MiMo Code row is missing");
  const bareEffective = await readEffectiveClientRegistrationConfiguration(
    bareRow,
    undefined,
    platform,
    { projectDirectory: bare.project },
  );
  expect(bareEffective.ok).toBe(false);
  if (!bareEffective.ok)
    expect(bareEffective.error.detail).toContain(
      "REA_MCP_INPUT_SCHEMA_PROFILE",
    );
});

it("lets an explicit provider path settle differing import scopes in setup", async () => {
  const home = await createTestTempDirectory("rea-mimo-import-explicit-");
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: { GHIDRA_INSTALL_DIR: "/home/ghidra" },
        },
      },
    }),
  );
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
        },
      },
    }),
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(
      await configureClientConfiguration(
        row,
        { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
        command,
      ),
    ).toMatchObject({ status: "configured" });
    const written = parseJsonc(await readFile(row.configPath, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea.environment).toEqual({
      GHIDRA_INSTALL_DIR: "/chosen/ghidra",
    });
  } finally {
    cwd.mockRestore();
  }
});

it("keeps project import settings above a launcher-less user fragment in mcp add", async () => {
  const home = await createTestTempDirectory("rea-mimo-fragment-precedence-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "mimocode.jsonc"),
    JSON.stringify({
      mcp: {
        rea: {
          environment: { GHIDRA_INSTALL_DIR: "/global/ghidra" },
          timeout: 111,
        },
      },
    }),
  );
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
          timeout: 222,
        },
      },
    }),
  );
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
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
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
    cwd.mockRestore();
  }
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea).toMatchObject({
    command,
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
    timeout: 222,
  });
});

it("keeps project settings above the home import baseline", async () => {
  const writeFixture = async (home: string) => {
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          rea: {
            command: command[0],
            args: command.slice(1),
            env: { GHIDRA_INSTALL_DIR: "/home/ghidra" },
            timeout: 999,
          },
        },
      }),
    );
    const project = join(home, "project");
    await mkdir(join(project, ".mimocode"), { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    const projectFile = join(project, ".mimocode", "mimocode.jsonc");
    const projectText = JSON.stringify({
      mcp: {
        rea: {
          environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
          timeout: 12345,
        },
      },
    });
    await writeFile(projectFile, projectText);
    const override = join(home, ".mimocode", "mimocode.jsonc");
    await mkdir(join(home, ".mimocode"), { recursive: true });
    await writeFile(override, "{}");
    return { project, projectFile, projectText, override };
  };
  const expectProjectSettings = (row: Record<string, unknown>) => {
    expect(row.command).toEqual(command);
    const environment = row.environment as Record<string, unknown> | undefined;
    expect(environment?.GHIDRA_INSTALL_DIR).not.toBe("/home/ghidra");
    expect(row.timeout).not.toBe(999);
  };

  const home = await createTestTempDirectory("rea-mimo-project-settings-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(fixture.override);
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    expect(await readFile(fixture.override, "utf8")).toBe("{}");
    const global = join(home, ".config", "mimocode", "mimocode.jsonc");
    const written = parseJsonc(await readFile(global, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/home/ghidra" },
      timeout: 999,
    });
    const effective = await readEffectiveClientRegistrationConfiguration(
      row,
      undefined,
      platform,
      { projectDirectory: fixture.project },
    );
    if (!effective.ok) throw new Error(effective.error.detail);
    const document = effective.value.document;
    if (document === undefined) throw new Error("MiMo Code entry is missing");
    expect(effectiveClientServer(document, "rea")).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
      timeout: 12345,
    });
    const outside = await readEffectiveClientRegistrationConfiguration(
      row,
      undefined,
      platform,
      { projectDirectory: home },
    );
    if (!outside.ok) throw new Error(outside.error.detail);
    if (outside.value.document === undefined)
      throw new Error("MiMo Code entry is missing");
    expect(effectiveClientServer(outside.value.document, "rea")).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/home/ghidra" },
      timeout: 999,
    });
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(fixture.projectFile, "utf8")).toBe(fixture.projectText);

  const addHome = await createTestTempDirectory(
    "rea-mimo-project-settings-add-",
  );
  const add = await writeFixture(addHome);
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
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expectProjectSettings(candidate.mcp.rea);
  expect(await readFile(add.projectFile, "utf8")).toBe(add.projectText);
});

it("does not re-enable a project-disabled registration from a post-project write", async () => {
  const home = await createTestTempDirectory("rea-mimo-project-disabled-");
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "config.json"),
    JSON.stringify({ mcp: { rea: { type: "local", command } } }),
  );
  const project = join(home, "project");
  await mkdir(join(project, ".mimocode"), { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  await writeFile(
    join(project, ".mimocode", "mimocode.jsonc"),
    JSON.stringify({ mcp: { rea: { enabled: false } } }),
  );
  const override = join(home, ".mimocode", "mimocode.jsonc");
  await mkdir(join(home, ".mimocode"), { recursive: true });
  await writeFile(override, "{}");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(override);
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    const written = parseJsonc(await readFile(override, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea.command).toEqual(command);
    expect(written.mcp.rea.enabled).not.toBe(true);
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory(
    "rea-mimo-project-disabled-add-",
  );
  const addProject = join(addHome, "project");
  await mkdir(join(addProject, ".mimocode"), { recursive: true });
  await writeFile(join(addProject, ".git"), "gitdir: elsewhere\n");
  await writeFile(
    join(addProject, ".mimocode", "mimocode.jsonc"),
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: false } },
    }),
  );
  const addOverride = join(addHome, ".mimocode", "mimocode.jsonc");
  await mkdir(join(addHome, ".mimocode"), { recursive: true });
  await writeFile(addOverride, "{}");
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
  expect(client.configPath).toBe(addOverride);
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
  expect(candidate.mcp.rea.command).toEqual(command);
  expect(candidate.mcp.rea.enabled).not.toBe(true);
});

it("checks a project import beneath a launcher-less user fragment", async () => {
  const writeFixture = async (home: string) => {
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "mimocode.jsonc"),
      JSON.stringify({ mcp: { rea: { enabled: true } } }),
    );
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    const projectImport = join(project, ".claude.json");
    await writeFile(
      projectImport,
      JSON.stringify({
        mcpServers: { rea: { command: "other-server", args: ["serve"] } },
      }),
    );
    return { project, projectImport };
  };

  const home = await createTestTempDirectory("rea-mimo-fragment-import-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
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
      expect(configured.detail).toContain(fixture.projectImport);
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory(
    "rea-mimo-fragment-import-add-",
  );
  const add = await writeFixture(addHome);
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
  if (!prepared.ok) expect(prepared.error.message).toContain(add.projectImport);

  const ownedHome = await createTestTempDirectory(
    "rea-mimo-fragment-import-owned-",
  );
  const owned = await writeFixture(ownedHome);
  await writeFile(
    owned.projectImport,
    JSON.stringify({
      mcpServers: { rea: { command: command[0], args: command.slice(1) } },
    }),
  );
  const ownedCwd = vi.spyOn(process, "cwd").mockReturnValue(owned.project);
  try {
    const row = await mimoRow(ownedHome);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    const written = parseJsonc(await readFile(row.configPath, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea.command).toEqual(command);
  } finally {
    ownedCwd.mockRestore();
  }
});

it("saves an explicit provider path below project settings in setup", async () => {
  const home = await createTestTempDirectory("rea-mimo-explicit-project-");
  const { project, projectFile, projectText, override } =
    await writeMimoProjectRow(home, {
      environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
    });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(override);
    expect(
      await configureClientConfiguration(
        row,
        { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
        command,
      ),
    ).toMatchObject({ status: "configured" });
    const global = join(home, ".config", "mimocode", "mimocode.jsonc");
    const written = parseJsonc(await readFile(global, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
    });
    expect(await readFile(override, "utf8")).toBe("{}");
    const inside = await readEffectiveClientRegistrationConfiguration(
      row,
      undefined,
      platform,
      { projectDirectory: project },
    );
    if (!inside.ok) throw new Error(inside.error.detail);
    if (inside.value.document === undefined)
      throw new Error("MiMo Code entry is missing");
    expect(effectiveClientServer(inside.value.document, "rea")).toMatchObject({
      environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
    });
    const outside = await readEffectiveClientRegistrationConfiguration(
      row,
      undefined,
      platform,
      { projectDirectory: home },
    );
    if (!outside.ok) throw new Error(outside.error.detail);
    if (outside.value.document === undefined)
      throw new Error("MiMo Code entry is missing");
    expect(effectiveClientServer(outside.value.document, "rea")).toMatchObject({
      environment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
    });
    expect(
      await configureClientConfiguration(
        row,
        { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
        command,
      ),
    ).toMatchObject({ status: "unchanged" });
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(projectFile, "utf8")).toBe(projectText);
});

it("persists the home import baseline below project settings in mcp add", async () => {
  const home = await createTestTempDirectory("rea-mimo-baseline-add-");
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: command[0],
          args: command.slice(1),
          env: { GHIDRA_INSTALL_DIR: "/home/ghidra" },
          timeout: 999,
        },
      },
    }),
  );
  const project = join(home, "project");
  await mkdir(join(project, ".mimocode"), { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const projectFile = join(project, ".mimocode", "mimocode.jsonc");
  const projectText = JSON.stringify({
    mcp: {
      rea: {
        environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
        timeout: 12345,
      },
    },
  });
  await writeFile(projectFile, projectText);
  const override = join(home, ".mimocode", "mimocode.jsonc");
  await mkdir(join(home, ".mimocode"), { recursive: true });
  await writeFile(override, "{}");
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
  expect(client.configPath).toBe(override);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  const resources = new ArtifactResourceScope();
  let registered;
  try {
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    cwd.mockRestore();
    await resources.close();
  }
  if (!registered.ok) throw registered.error;
  expect(registered.value.status).toBe("configured");
  const global = join(home, ".config", "mimocode", "mimocode.jsonc");
  expect(registered.value.configPath).toBe(global);
  const written = parseJsonc(await readFile(global, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(written.mcp.rea).toMatchObject({
    command,
    environment: { GHIDRA_INSTALL_DIR: "/home/ghidra" },
    timeout: 999,
  });
  expect(await readFile(override, "utf8")).toBe("{}");
  expect(await readFile(projectFile, "utf8")).toBe(projectText);
});

it("merges imported environment keys under a launcher-less user fragment", async () => {
  const writeFixture = async (home: string) => {
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    const target = join(root, "mimocode.jsonc");
    await writeFile(
      target,
      JSON.stringify({
        mcp: {
          rea: {
            environment: { JAVA_HOME: "/java", CUSTOM_VAR: "kept" },
          },
        },
      }),
    );
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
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
    return { project, target };
  };
  const expectedEnvironment = {
    GHIDRA_INSTALL_DIR: "/opt/ghidra",
    JAVA_HOME: "/java",
    CUSTOM_VAR: "kept",
  };

  const home = await createTestTempDirectory("rea-mimo-fragment-env-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(fixture.target);
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    const written = parseJsonc(await readFile(fixture.target, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea.environment).toEqual(expectedEnvironment);
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory("rea-mimo-fragment-env-add-");
  const add = await writeFixture(addHome);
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
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea.environment).toEqual(expectedEnvironment);
});

it("honors an earlier post-project owned row over a foreign project row", async () => {
  const writeFixture = async (home: string) => {
    const project = join(home, "project");
    await mkdir(join(project, ".mimocode"), { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    await writeFile(
      join(project, ".mimocode", "mimocode.jsonc"),
      JSON.stringify({
        mcp: { rea: { type: "local", command: ["mine"], enabled: true } },
      }),
    );
    const earlier = join(home, ".mimocode", "mimocode.json");
    const target = join(home, ".mimocode", "mimocode.jsonc");
    await mkdir(join(home, ".mimocode"), { recursive: true });
    await writeFile(
      earlier,
      JSON.stringify({ mcp: { rea: { type: "local", command } } }),
    );
    await writeFile(target, JSON.stringify({ theme: "dark" }));
    return { project, earlier, target };
  };

  const home = await createTestTempDirectory("rea-mimo-earlier-override-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(fixture.target);
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    const written = parseJsonc(await readFile(fixture.target, "utf8")) as {
      theme?: string;
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.theme).toBe("dark");
    expect(written.mcp.rea.command).toEqual(command);
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory(
    "rea-mimo-earlier-override-add-",
  );
  const add = await writeFixture(addHome);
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
  expect(client.configPath).toBe(add.target);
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
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea.command).toEqual(command);
});

it("refreshes a stale post-project row after saving the baseline below it", async () => {
  const stale = {
    type: "local",
    command: ["npx", "-y", "rea-agents@1.0.0", "mcp"],
    enabled: false,
  };
  const home = await createTestTempDirectory("rea-mimo-stale-baseline-");
  const { project, override } = await writeMimoProjectRow(home, {
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
  });
  await writeFile(override, JSON.stringify({ mcp: { rea: stale } }));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(override);
    expect(
      await configureClientConfiguration(
        row,
        { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
        command,
      ),
    ).toMatchObject({ status: "configured" });
    const refreshed = parseJsonc(await readFile(override, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(refreshed.mcp.rea).toMatchObject({ command, enabled: true });
    expect(refreshed.mcp.rea.environment).toBeUndefined();
    const global = join(home, ".config", "mimocode", "mimocode.jsonc");
    const baseline = parseJsonc(await readFile(global, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(baseline.mcp.rea).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
    });
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory("rea-mimo-stale-baseline-add-");
  const add = await writeMimoProjectRow(
    addHome,
    { environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" } },
    true,
  );
  await writeFile(add.override, JSON.stringify({ mcp: { rea: stale } }));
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
  const resources = new ArtifactResourceScope();
  let registered;
  try {
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
    await resources.close();
  }
  if (!registered.ok) throw registered.error;
  expect(registered.value).toMatchObject({
    status: "configured",
    configPath: add.override,
  });
  const refreshed = parseJsonc(await readFile(add.override, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(refreshed.mcp.rea).toMatchObject({ command, enabled: false });
});

it("repairs a saved environment value the selected setup overrides", async () => {
  const home = await createTestTempDirectory("rea-mimo-repair-env-");
  const { project, override } = await writeMimoProjectRow(home, {
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
  });
  await writeFile(
    override,
    JSON.stringify({
      mcp: {
        rea: {
          type: "local",
          command,
          enabled: true,
          environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "full" },
        },
      },
    }),
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(
      await configureClientConfiguration(
        row,
        {
          GHIDRA_INSTALL_DIR: "/chosen/ghidra",
          REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
        },
        command,
      ),
    ).toMatchObject({ status: "configured" });
    const refreshed = parseJsonc(await readFile(override, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(refreshed.mcp.rea.environment).toEqual({
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
    });
  } finally {
    cwd.mockRestore();
  }
});

it("uninstall evaluates a disabled home import under a project activation fragment", async () => {
  const home = await createTestTempDirectory("rea-mimo-uninstall-activation-");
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
  const homeImport = join(home, ".claude.json");
  await writeFile(
    homeImport,
    JSON.stringify({
      mcpServers: {
        rea: { command: "mine", args: ["serve"], disabled: true },
      },
    }),
  );
  await writeFile(
    join(project, ".mimocode", "mimocode.jsonc"),
    JSON.stringify({ mcp: { rea: { enabled: true } } }),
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

it.skipIf(platform === "win32")(
  "binds a failed project close during maintenance refresh to the cleanup scope",
  async () => {
    const home = await createTestTempDirectory("rea-mimo-refresh-scope-");
    const { project, projectFile } = await writeMimoProjectRow(home, {
      timeout: 12345,
    });
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const sample = await open(projectFile, "r");
    const prototype = Object.getPrototypeOf(sample) as Pick<FileHandle, "stat">;
    await sample.close();
    const projectIdentity = await statPath(projectFile);
    const original = prototype.stat;
    const cleanupFailure = new Error("descriptor close failed");
    let projectReads = 0;
    const projectHandles = new Set<FileHandle>();
    let restoreClose = () => {};
    const stat = vi.spyOn(prototype, "stat").mockImplementation(async function (
      this: FileHandle,
      ...args
    ) {
      const identity = await original.call(this).catch(() => undefined);
      if (
        identity !== undefined &&
        identity.dev === projectIdentity.dev &&
        identity.ino === projectIdentity.ino
      ) {
        projectReads += 1;
        if (projectReads === 5) {
          const close = vi
            .spyOn(this, "close")
            .mockRejectedValueOnce(cleanupFailure)
            .mockRejectedValueOnce(cleanupFailure);
          restoreClose = () => close.mockRestore();
        }
      }
      return original.call(this, ...args);
    });
    const resources = new ArtifactResourceScope();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const refusal = await clientRefreshRefusal(row, {}, command, {
        platform,
        currentCommandPath: command[0] ?? "",
        resources,
        launcherEnvironment: {},
      });
      expect(projectReads).toBeGreaterThanOrEqual(5);
      expect(refusal?.alignment).toBe("refused");
      expect(resources.hasPending).toBe(true);
      expect(resources.cleanupResources).toContain(projectFile);
      await resources.close();
      expect(resources.hasPending).toBe(false);
    } finally {
      cwd.mockRestore();
      stat.mockRestore();
      restoreClose();
    }
  },
);

it("does not disable an owned project import over a native disabled key", async () => {
  const writeFixture = async (home: string) => {
    const root = join(home, ".config", "mimocode");
    const project = join(home, "project");
    await mkdir(root, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    const target = join(root, "mimocode.jsonc");
    await writeFile(
      target,
      JSON.stringify({ mcp: { rea: { disabled: true } } }),
    );
    await writeFile(
      join(project, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          rea: { command: command[0], args: command.slice(1) },
        },
      }),
    );
    return { project, target };
  };

  const addHome = await createTestTempDirectory("rea-mimo-disabled-add-");
  const add = await writeFixture(addHome);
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
  const resources = new ArtifactResourceScope();
  let registered;
  try {
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
    await resources.close();
  }
  if (!registered.ok) throw registered.error;
  const added = parseJsonc(await readFile(add.target, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(added.mcp.rea).toMatchObject({ command, enabled: true });
  expect(added.mcp.rea).not.toHaveProperty("disabled");

  const setupHome = await createTestTempDirectory("rea-mimo-disabled-setup-");
  const setup = await writeFixture(setupHome);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(setup.project);
  try {
    const row = await mimoRow(setupHome);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
  } finally {
    cwd.mockRestore();
  }
  const configured = parseJsonc(await readFile(setup.target, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(configured.mcp.rea).toMatchObject({ command, enabled: true });
  expect(configured.mcp.rea).not.toHaveProperty("disabled");
});

it("uninstalls past a disabled home import a project launcher supersedes", async () => {
  const home = await createTestTempDirectory("rea-mimo-uninstall-project-");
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
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: { command: "mine", args: ["serve"], disabled: true },
      },
    }),
  );
  await writeFile(
    join(project, ".mimocode", "mimocode.jsonc"),
    JSON.stringify({
      mcp: { rea: { type: "local", command: ["mine"], enabled: true } },
    }),
  );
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

it("uninstalls past a disabled home import when the project row repeats its command", async () => {
  const home = await createTestTempDirectory("rea-mimo-uninstall-same-");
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
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: { command: "mine", args: ["serve"], disabled: true },
      },
    }),
  );
  await writeFile(
    join(project, ".mimocode", "mimocode.jsonc"),
    JSON.stringify({
      mcp: {
        rea: { type: "local", command: ["mine", "serve"], enabled: true },
      },
    }),
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    expect((await uninstallMimo(home))?.status).toBe("removed");
  } finally {
    cwd.mockRestore();
  }
});

it("uninstall checks the home import outside a project disable", async () => {
  const home = await createTestTempDirectory("rea-mimo-uninstall-outside-");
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
  const homeImport = join(home, ".claude.json");
  await writeFile(
    homeImport,
    JSON.stringify({
      mcpServers: { rea: { command: "mine", args: ["serve"] } },
    }),
  );
  await writeFile(
    join(project, ".mimocode", "mimocode.jsonc"),
    JSON.stringify({ mcp: { rea: { enabled: false } } }),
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

it("carries the baseline and post-project targets through setup inspection", async () => {
  const home = await createTestTempDirectory("rea-mimo-inspect-targets-");
  const { project, override } = await writeMimoProjectRow(home, {
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
  });
  const stale = {
    type: "local",
    command: ["npx", "-y", "rea-agents@1.0.0", "mcp"],
    enabled: false,
  };
  await writeFile(override, JSON.stringify({ mcp: { rea: stale } }));
  const baseline = join(home, ".config", "mimocode", "mimocode.jsonc");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const environment = { GHIDRA_INSTALL_DIR: "/chosen/ghidra" };
    const inspection = await inspectClientConfiguration(
      row,
      environment,
      command,
    );
    expect(inspection).toMatchObject({
      status: "update",
      targetClient: { configPath: override },
      additionalTargetPath: baseline,
      targets: [
        { path: baseline, operation: "create" },
        {
          path: override,
          operation: "update",
          backupPath: expect.stringContaining(override),
        },
      ],
    });
    if (inspection.status === "update")
      expect(inspection.backupPath).toContain(override);
    if (inspection.status === "invalid")
      throw new Error(inspection.remediation);
    expect(
      await configureClientConfiguration(
        inspection.targetClient ?? row,
        environment,
        command,
      ),
    ).toMatchObject({ status: "configured" });
    const refreshed = parseJsonc(await readFile(override, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(refreshed.mcp.rea).toMatchObject({ command, enabled: true });
    const written = parseJsonc(await readFile(baseline, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
    });
    expect(
      await inspectClientConfiguration(row, environment, command),
    ).toMatchObject({ status: "already_current" });
    await writeFile(override, JSON.stringify({ mcp: { rea: stale } }));
    const staleInspection = await inspectClientConfiguration(
      row,
      environment,
      command,
    );
    expect(staleInspection).toMatchObject({ status: "update" });
    if (staleInspection.status === "invalid")
      throw new Error(staleInspection.remediation);
    expect(
      await configureClientConfiguration(
        staleInspection.targetClient ?? row,
        environment,
        command,
      ),
    ).toMatchObject({ status: "configured" });
    const repaired = parseJsonc(await readFile(override, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(repaired.mcp.rea).toMatchObject({ command, enabled: true });
  } finally {
    cwd.mockRestore();
  }
});

it("refreshes an earlier post-project row when the selected file has no row", async () => {
  const home = await createTestTempDirectory("rea-mimo-earlier-stale-");
  const { project, override } = await writeMimoProjectRow(home, {
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
  });
  const earlier = join(home, ".mimocode", "mimocode.json");
  await writeFile(
    earlier,
    JSON.stringify({
      mcp: {
        rea: {
          type: "local",
          command: ["npx", "-y", "rea-agents@1.0.0", "mcp"],
          enabled: false,
        },
      },
    }),
  );
  const baseline = join(home, ".config", "mimocode", "mimocode.jsonc");
  const environment = { GHIDRA_INSTALL_DIR: "/chosen/ghidra" };
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(override);
    const inspection = await inspectClientConfiguration(
      row,
      environment,
      command,
    );
    expect(inspection).toMatchObject({
      status: "update",
      targetClient: { configPath: earlier },
      additionalTargetPath: baseline,
      targets: [
        { path: baseline, operation: "create" },
        {
          path: earlier,
          operation: "update",
          backupPath: expect.stringContaining(earlier),
        },
      ],
    });
    if (inspection.status === "invalid")
      throw new Error(inspection.remediation);
    expect(
      await configureClientConfiguration(
        inspection.targetClient ?? row,
        environment,
        command,
      ),
    ).toMatchObject({ status: "configured" });
    const refreshed = parseJsonc(await readFile(earlier, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(refreshed.mcp.rea).toMatchObject({ command, enabled: true });
    expect(refreshed.mcp.rea.environment).toBeUndefined();
    expect(parseJsonc(await readFile(override, "utf8"))).toEqual({});
    const written = parseJsonc(await readFile(baseline, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
    });
    expect(
      await inspectClientConfiguration(row, environment, command),
    ).toMatchObject({ status: "already_current" });
  } finally {
    cwd.mockRestore();
  }
});

it("refuses a post-project write over a project remote registration", async () => {
  const home = await createTestTempDirectory("rea-mimo-project-remote-");
  const { project, projectFile, override } = await writeMimoProjectRow(home, {
    type: "remote",
    url: "https://example.invalid/mcp",
    enabled: true,
  });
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
  expect(await readFile(override, "utf8")).toBe("{}");

  const addHome = await createTestTempDirectory("rea-mimo-project-remote-add-");
  const add = await writeMimoProjectRow(addHome, {
    type: "remote",
    url: "https://example.invalid/mcp",
    enabled: true,
  });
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
  expect(await readFile(add.override, "utf8")).toBe("{}");
});

it("refuses a baseline write under an earlier post-project remote row", async () => {
  const home = await createTestTempDirectory("rea-mimo-earlier-remote-");
  const { project, override } = await writeMimoProjectRow(home, {
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
  });
  const earlier = join(home, ".mimocode", "mimocode.json");
  const earlierText = JSON.stringify({
    mcp: {
      rea: {
        type: "remote",
        url: "https://example.invalid/mcp",
        enabled: true,
      },
    },
  });
  await writeFile(earlier, earlierText);
  const baseline = join(home, ".config", "mimocode", "mimocode.jsonc");
  const environment = { GHIDRA_INSTALL_DIR: "/chosen/ghidra" };
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(override);
    const configured = await configureClientConfiguration(
      row,
      environment,
      command,
    );
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    )
      expect(configured.detail).toContain(earlier);
    const inspection = await inspectClientConfiguration(
      row,
      environment,
      command,
    );
    expect(inspection).toMatchObject({ status: "invalid" });
    if (inspection.status === "invalid")
      expect(inspection.remediation).toContain(earlier);
  } finally {
    cwd.mockRestore();
  }
  await expect(readFile(baseline, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(earlier, "utf8")).toBe(earlierText);
  expect(await readFile(override, "utf8")).toBe("{}");

  const addHome = await createTestTempDirectory("rea-mimo-earlier-remote-add-");
  const add = await writeMimoProjectRow(addHome, {
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
  });
  const addEarlier = join(addHome, ".mimocode", "mimocode.json");
  await writeFile(addEarlier, earlierText);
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
  const resources = new ArtifactResourceScope();
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(add.project);
  let registered;
  try {
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
    await resources.close();
  }
  expect(registered.ok).toBe(false);
  if (!registered.ok) expect(registered.error.message).toContain(addEarlier);
  await expect(
    readFile(join(addHome, ".config", "mimocode", "mimocode.jsonc"), "utf8"),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(add.override, "utf8")).toBe("{}");
});

it("refuses an earlier post-project remote row without a project row", async () => {
  const writeFixture = async (home: string) => {
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        mcp: { rea: { type: "local", command, enabled: true } },
      }),
    );
    const earlier = join(home, ".mimocode", "mimocode.json");
    const target = join(home, ".mimocode", "mimocode.jsonc");
    await mkdir(join(home, ".mimocode"), { recursive: true });
    const earlierText = JSON.stringify({
      mcp: {
        rea: {
          type: "remote",
          url: "https://example.invalid/mcp",
          enabled: true,
        },
      },
    });
    await writeFile(earlier, earlierText);
    await writeFile(target, "{}");
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    return { project, earlier, earlierText, target };
  };

  const home = await createTestTempDirectory("rea-mimo-earlier-remote-only-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(fixture.target);
    const configured = await configureClientConfiguration(row, {}, command);
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    )
      expect(configured.detail).toContain(fixture.earlier);
    const inspection = await inspectClientConfiguration(row, {}, command);
    expect(inspection).toMatchObject({ status: "invalid" });
    if (inspection.status === "invalid")
      expect(inspection.remediation).toContain(fixture.earlier);
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(fixture.earlier, "utf8")).toBe(fixture.earlierText);
  expect(await readFile(fixture.target, "utf8")).toBe("{}");

  const addHome = await createTestTempDirectory(
    "rea-mimo-earlier-remote-only-add-",
  );
  const add = await writeFixture(addHome);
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
  expect(client.configPath).toBe(add.target);
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(add.project);
  const resources = new ArtifactResourceScope();
  let registered;
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
    await resources.close();
  }
  expect(prepared.ok).toBe(false);
  if (!prepared.ok) expect(prepared.error.message).toContain(add.earlier);
  expect(registered.ok).toBe(false);
  if (!registered.ok) expect(registered.error.message).toContain(add.earlier);
  expect(await readFile(add.earlier, "utf8")).toBe(add.earlierText);
  expect(await readFile(add.target, "utf8")).toBe("{}");
});

it("retains partial-write facts when the post-project refresh fails", async () => {
  const stale = {
    type: "local",
    command: ["npx", "-y", "rea-agents@1.0.0", "mcp"],
    enabled: false,
  };
  const home = await createTestTempDirectory("rea-mimo-partial-write-");
  const { project, override } = await writeMimoProjectRow(home, {
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
  });
  const overrideText = JSON.stringify({ mcp: { rea: stale } });
  await writeFile(override, overrideText);
  const global = join(home, ".config", "mimocode", "mimocode.jsonc");
  await writeFile(global, "{}");
  await writeFile(`${override}.rea.backup`, "occupied");
  await writeFile(
    `${override}.rea.backup.${createHash("sha256").update(overrideText).digest("hex")}.recovery`,
    "occupied too",
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const clients: Record<string, unknown> = {};
    const appliedActions: string[] = [];
    const failure = await configureDetectedClients({
      host: {
        configureClient: (
          client: typeof row,
          environment: Record<string, string>,
          registrationCommand: readonly string[],
        ) =>
          configureClientConfiguration(
            client,
            environment,
            registrationCommand,
          ),
      } as never,
      detectedClients: [row],
      providerEnvironment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
      command,
      clients: clients as never,
      appliedActions,
    });
    expect(clients.mimo_code).toMatchObject({
      status: "failed",
      reason: "backup",
      partialWrite: {
        path: global,
        backupPath: `${global}.rea.backup`,
      },
    });
    expect(appliedActions).toContain("configured_mimo_code");
    expect(failure).toContain(global);
    expect(failure).toContain(`${global}.rea.backup`);
    expect(failure).not.toContain("no change was made");
  } finally {
    cwd.mockRestore();
  }
  const baseline = parseJsonc(await readFile(global, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(baseline.mcp.rea).toMatchObject({
    command,
    environment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
  });
  expect(await readFile(override, "utf8")).toBe(overrideText);
});

it("keeps earlier post-project settings above a migrated project import", async () => {
  const writeFixture = async (home: string) => {
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    await writeFile(
      join(project, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          rea: {
            command: command[0],
            args: command.slice(1),
            env: { GHIDRA_INSTALL_DIR: "/import/ghidra" },
            timeout: 222,
          },
        },
      }),
    );
    const earlier = join(home, ".mimocode", "mimocode.json");
    const target = join(home, ".mimocode", "mimocode.jsonc");
    await mkdir(join(home, ".mimocode"), { recursive: true });
    await writeFile(
      earlier,
      JSON.stringify({
        mcp: {
          rea: {
            environment: { GHIDRA_INSTALL_DIR: "/user/ghidra" },
            timeout: 111,
          },
        },
      }),
    );
    await writeFile(target, "{}");
    return { project, earlier, target };
  };

  const home = await createTestTempDirectory("rea-mimo-import-earlier-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(fixture.target);
    expect(await configureClientConfiguration(row, {}, command)).toMatchObject({
      status: "configured",
    });
    const written = parseJsonc(await readFile(fixture.target, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(written.mcp.rea.command).toEqual(command);
    expect(written.mcp.rea.environment).toBeUndefined();
    expect(written.mcp.rea.timeout).toBeUndefined();
    expect(await inspectClientConfiguration(row, {}, command)).toMatchObject({
      status: "already_current",
    });
  } finally {
    cwd.mockRestore();
  }

  const addHome = await createTestTempDirectory("rea-mimo-import-earlier-add-");
  const add = await writeFixture(addHome);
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
  expect(client.configPath).toBe(add.target);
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
  if (!prepared.ok) throw prepared.error;
  const candidate = parseJsonc(prepared.value.contents) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(candidate.mcp.rea.command).toEqual(command);
  expect(candidate.mcp.rea.environment).toBeUndefined();
  expect(candidate.mcp.rea.timeout).toBeUndefined();
});

it("does not let a config-home fallback settle differing import scopes", async () => {
  const home = await createTestTempDirectory("rea-mimo-import-xdg-");
  const writeImport = async (path: string, configHome: string) =>
    writeFile(
      path,
      JSON.stringify({
        mcpServers: {
          rea: {
            command: command[0],
            args: command.slice(1),
            env: { XDG_CONFIG_HOME: configHome },
          },
        },
      }),
    );
  const homeImport = join(home, ".claude.json");
  await writeImport(homeImport, "/home/config");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const projectImport = join(project, ".claude.json");
  await writeImport(projectImport, "/project/config");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    const configured = await configureClientConfiguration(
      row,
      { XDG_CONFIG_HOME: "/fallback/config" },
      command,
    );
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    ) {
      expect(configured.detail).toContain(homeImport);
      expect(configured.detail).toContain(projectImport);
    }
    await expect(readFile(row.configPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    cwd.mockRestore();
  }
});

it("matches project environment overrides with Windows key identity", () => {
  const desired = {
    type: "local",
    command,
    environment: {
      GHIDRA_INSTALL_DIR: "/chosen/ghidra",
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
    },
  };
  const projectEntry = {
    environment: { ghidra_install_dir: "/project/ghidra" },
  };
  expect(
    withoutMimoCodeProjectOverrides(desired, projectEntry, {}, "win32"),
  ).toEqual({
    type: "local",
    command,
    environment: { REA_MCP_INPUT_SCHEMA_PROFILE: "compact" },
  });
  expect(
    withoutMimoCodeProjectOverrides(
      desired,
      projectEntry,
      { environment: { ghidra_install_dir: "/target/ghidra" } },
      "win32",
    ),
  ).toEqual(desired);
  expect(
    withoutMimoCodeProjectOverrides(desired, projectEntry, {}, "linux"),
  ).toEqual(desired);
});

it("preserves an applied config-home fallback below project settings", async () => {
  const home = await createTestTempDirectory("rea-mimo-xdg-fallback-");
  const { project, projectFile, projectText, override } =
    await writeMimoProjectRow(home, {
      environment: { XDG_CONFIG_HOME: "/project/config" },
    });
  const global = join(home, ".config", "mimocode", "mimocode.jsonc");
  await writeFile(global, "{}");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(override);
    expect(
      await configureClientConfiguration(
        row,
        { XDG_CONFIG_HOME: "/fallback/config" },
        command,
      ),
    ).toMatchObject({ status: "configured" });
    expect(
      await configureClientConfiguration(
        row,
        { XDG_CONFIG_HOME: "/fallback/config" },
        command,
      ),
    ).toMatchObject({ status: "unchanged" });
  } finally {
    cwd.mockRestore();
  }
  const baseline = parseJsonc(await readFile(global, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(baseline.mcp.rea).toMatchObject({
    command,
    environment: { XDG_CONFIG_HOME: "/fallback/config" },
  });
  expect(await readFile(override, "utf8")).toBe("{}");
  expect(await readFile(projectFile, "utf8")).toBe(projectText);
});

it("registers the baseline and refreshes a stale later launcher in mcp add", async () => {
  const home = await createTestTempDirectory("rea-mimo-add-stale-refresh-");
  const { project, projectFile, projectText, override } =
    await writeMimoProjectRow(home, {
      environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
    });
  const earlier = join(home, ".mimocode", "mimocode.json");
  const earlierText = JSON.stringify({
    mcp: { rea: { environment: { GHIDRA_INSTALL_DIR: "/user/ghidra" } } },
  });
  await writeFile(earlier, earlierText);
  await writeFile(
    override,
    JSON.stringify({
      mcp: {
        rea: {
          type: "local",
          command: ["npx", "-y", "rea-agents@1.0.0", "mcp"],
          enabled: true,
        },
      },
    }),
  );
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
  expect(client.configPath).toBe(override);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  const resources = new ArtifactResourceScope();
  let registered;
  try {
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    cwd.mockRestore();
    await resources.close();
  }
  if (!registered.ok) throw registered.error;
  expect(registered.value).toMatchObject({
    status: "configured",
    configPath: override,
  });
  const global = join(home, ".config", "mimocode", "mimocode.jsonc");
  const baseline = parseJsonc(await readFile(global, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(baseline.mcp.rea).toMatchObject({ command });
  const refreshed = parseJsonc(await readFile(override, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(refreshed.mcp.rea.command).toEqual(command);
  expect(refreshed.mcp.rea.environment).toBeUndefined();
  expect(await readFile(earlier, "utf8")).toBe(earlierText);
  expect(await readFile(projectFile, "utf8")).toBe(projectText);
});

it.skipIf(platform === "win32")(
  "retains partial-write facts when the refresh close fails",
  async () => {
    const stale = {
      type: "local",
      command: ["npx", "-y", "rea-agents@1.0.0", "mcp"],
      enabled: false,
    };
    const home = await createTestTempDirectory("rea-mimo-partial-close-");
    const { project, override } = await writeMimoProjectRow(home, {
      environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
    });
    const overrideText = JSON.stringify({ mcp: { rea: stale } });
    await writeFile(override, overrideText);
    const global = join(home, ".config", "mimocode", "mimocode.jsonc");
    await writeFile(global, "{}");
    const sample = await open(override, "r");
    const prototype = Object.getPrototypeOf(sample) as Pick<FileHandle, "stat">;
    await sample.close();
    const overrideIdentity = await statPath(override);
    const original = prototype.stat;
    const cleanupFailure = new Error("descriptor close failed");
    let armed = false;
    let restoreClose = () => {};
    const stat = vi.spyOn(prototype, "stat").mockImplementation(async function (
      this: FileHandle,
      ...args
    ) {
      const identity = await original.call(this).catch(() => undefined);
      if (
        !armed &&
        identity !== undefined &&
        identity.dev === overrideIdentity.dev &&
        identity.ino === overrideIdentity.ino &&
        (await readFile(global, "utf8")).includes("/chosen/ghidra")
      ) {
        armed = true;
        const close = vi
          .spyOn(this, "close")
          .mockRejectedValueOnce(cleanupFailure);
        restoreClose = () => close.mockRestore();
      }
      return original.call(this, ...args);
    });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    let failure: unknown;
    try {
      const row = await mimoRow(home);
      if (row === undefined) throw new Error("MiMo Code row is missing");
      const clients: Record<string, unknown> = {};
      const appliedActions: string[] = [];
      failure = await configureDetectedClients({
        host: {
          configureClient: (
            client: typeof row,
            environment: Record<string, string>,
            registrationCommand: readonly string[],
          ) =>
            configureClientConfiguration(
              client,
              environment,
              registrationCommand,
            ),
        } as never,
        detectedClients: [row],
        providerEnvironment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
        command,
        clients: clients as never,
        appliedActions,
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(armed).toBe(true);
      expect(failure).toMatchObject({
        partialWrite: {
          path: global,
          backupPath: `${global}.rea.backup`,
        },
      });
      expect(appliedActions).toContain("configured_mimo_code");
    } finally {
      cwd.mockRestore();
      stat.mockRestore();
      restoreClose();
      if (failure instanceof RegularFileCleanupFailure)
        await failure.owner.close();
    }
    const baseline = parseJsonc(await readFile(global, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(baseline.mcp.rea).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
    });
    expect(await readFile(override, "utf8")).toBe(overrideText);
  },
);

it.skipIf(platform === "win32")(
  "retains restore and partial-write facts when the refresh readback cleanup and restore fail",
  async () => {
    const stale = {
      type: "local",
      command: ["npx", "-y", "rea-agents@1.0.0", "mcp"],
      enabled: false,
    };
    const home = await createTestTempDirectory("rea-mimo-partial-rollback-");
    const { project, override } = await writeMimoProjectRow(home, {
      environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
    });
    const overrideText = JSON.stringify({ mcp: { rea: stale } });
    await writeFile(override, overrideText);
    const global = join(home, ".config", "mimocode", "mimocode.jsonc");
    await writeFile(global, "{}");
    const sample = await open(override, "r");
    const prototype = Object.getPrototypeOf(sample) as Pick<
      FileHandle,
      "stat" | "write"
    >;
    await sample.close();
    const overrideIdentity = await statPath(override);
    const originalStat = prototype.stat;
    const originalWrite = prototype.write;
    let armed = false;
    let restoreClose = () => {};
    const stat = vi.spyOn(prototype, "stat").mockImplementation(async function (
      this: FileHandle,
      ...args
    ) {
      const identity = await originalStat.call(this).catch(() => undefined);
      if (
        !armed &&
        identity !== undefined &&
        identity.ino !== overrideIdentity.ino
      ) {
        const published = await statPath(override).catch(() => undefined);
        if (
          published !== undefined &&
          identity.dev === published.dev &&
          identity.ino === published.ino &&
          (await readFile(global, "utf8")).includes("/chosen/ghidra")
        ) {
          armed = true;
          const close = vi
            .spyOn(this, "close")
            .mockRejectedValueOnce(new Error("descriptor close failed"));
          restoreClose = () => close.mockRestore();
        }
      }
      return originalStat.call(this, ...args);
    });
    const write = vi
      .spyOn(prototype, "write")
      .mockImplementation(async function (this: FileHandle, ...args: never[]) {
        const [buffer] = args as unknown[];
        if (
          armed &&
          Buffer.isBuffer(buffer) &&
          buffer.toString("utf8") === overrideText
        )
          throw new Error("injected restore write failure");
        return Reflect.apply(originalWrite, this, args);
      } as typeof prototype.write);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    let failure: unknown;
    try {
      const row = await mimoRow(home);
      if (row === undefined) throw new Error("MiMo Code row is missing");
      const clients: Record<string, unknown> = {};
      const appliedActions: string[] = [];
      failure = await configureDetectedClients({
        host: {
          configureClient: (
            client: typeof row,
            environment: Record<string, string>,
            registrationCommand: readonly string[],
          ) =>
            configureClientConfiguration(
              client,
              environment,
              registrationCommand,
            ),
        } as never,
        detectedClients: [row],
        providerEnvironment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
        command,
        clients: clients as never,
        appliedActions,
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(armed).toBe(true);
      expect(failure).toBeInstanceOf(ClientConfigurationCleanupRollbackFailure);
      expect(failure).toMatchObject({
        configurationFailure: {
          status: "failed",
          reason: "rollback",
          backupPath: `${override}.rea.backup`,
          failure: {
            kind: "restore",
            path: override,
            detail: "injected restore write failure",
          },
        },
        partialWrite: {
          path: global,
          backupPath: `${global}.rea.backup`,
        },
      });
      expect(appliedActions).toContain("configured_mimo_code");
    } finally {
      cwd.mockRestore();
      stat.mockRestore();
      write.mockRestore();
      restoreClose();
      if (failure instanceof RegularFileCleanupFailure)
        await failure.owner.close();
    }
    const baseline = parseJsonc(await readFile(global, "utf8")) as {
      mcp: { rea: Record<string, unknown> };
    };
    expect(baseline.mcp.rea).toMatchObject({
      command,
      environment: { GHIDRA_INSTALL_DIR: "/chosen/ghidra" },
    });
    expect(await readFile(override, "utf8")).not.toBe(overrideText);
  },
);

it("refuses a selected post-project remote row over an owned lower launcher", async () => {
  const writeFixture = async (home: string) => {
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        mcp: { rea: { type: "local", command, enabled: true } },
      }),
    );
    const target = join(home, ".mimocode", "mimocode.jsonc");
    await mkdir(join(home, ".mimocode"), { recursive: true });
    const targetText = JSON.stringify({
      mcp: {
        rea: {
          type: "remote",
          url: "https://example.invalid/mcp",
          enabled: true,
        },
      },
    });
    await writeFile(target, targetText);
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    return { project, target, targetText };
  };

  const home = await createTestTempDirectory("rea-mimo-selected-remote-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(fixture.target);
    const configured = await configureClientConfiguration(row, {}, command);
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    )
      expect(configured.detail).toContain(fixture.target);
    const inspection = await inspectClientConfiguration(row, {}, command);
    expect(inspection).toMatchObject({ status: "invalid" });
    if (inspection.status === "invalid")
      expect(inspection.remediation).toContain(fixture.target);
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(fixture.target, "utf8")).toBe(fixture.targetText);

  const addHome = await createTestTempDirectory(
    "rea-mimo-selected-remote-add-",
  );
  const add = await writeFixture(addHome);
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
  expect(client.configPath).toBe(add.target);
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(add.project);
  const resources = new ArtifactResourceScope();
  let registered;
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
    await resources.close();
  }
  expect(prepared.ok).toBe(false);
  if (!prepared.ok) expect(prepared.error.message).toContain(add.target);
  expect(registered.ok).toBe(false);
  if (!registered.ok) expect(registered.error.message).toContain(add.target);
  expect(await readFile(add.target, "utf8")).toBe(add.targetText);
});

it("retains the baseline path and backup when the mcp add refresh fails", async () => {
  const stale = {
    type: "local",
    command: ["npx", "-y", "rea-agents@1.0.0", "mcp"],
    enabled: false,
  };
  const home = await createTestTempDirectory("rea-mimo-add-partial-write-");
  const { project, override } = await writeMimoProjectRow(home, {
    environment: { GHIDRA_INSTALL_DIR: "/project/ghidra" },
  });
  const overrideText = JSON.stringify({ mcp: { rea: stale } });
  await writeFile(override, overrideText);
  await writeFile(
    join(home, ".mimocode", "mimocode.json"),
    JSON.stringify({
      mcp: { rea: { environment: { GHIDRA_INSTALL_DIR: "/user/ghidra" } } },
    }),
  );
  const global = join(home, ".config", "mimocode", "mimocode.jsonc");
  await writeFile(global, "{}");
  await writeFile(`${override}.rea.backup`, "occupied");
  await writeFile(
    `${override}.rea.backup.${createHash("sha256").update(overrideText).digest("hex")}.recovery`,
    "occupied too",
  );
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
  expect(client.configPath).toBe(override);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  const resources = new ArtifactResourceScope();
  let registered;
  try {
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    cwd.mockRestore();
    await resources.close();
  }
  expect(registered.ok).toBe(false);
  if (!registered.ok)
    expect(registered.error.diagnostics).toMatchObject({
      configured: true,
      settings_path: override,
      partial_write: {
        path: global,
        backup_path: `${global}.rea.backup`,
      },
    });
  const baseline = parseJsonc(await readFile(global, "utf8")) as {
    mcp: { rea: Record<string, unknown> };
  };
  expect(baseline.mcp.rea).toMatchObject({ command });
  expect(await readFile(override, "utf8")).toBe(overrideText);
});

it("refuses a selected global remote row over an owned lower launcher", async () => {
  const writeFixture = async (home: string) => {
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    const lowerText = JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    });
    await writeFile(join(root, "config.json"), lowerText);
    const target = join(root, "mimocode.jsonc");
    const targetText = JSON.stringify({
      mcp: {
        rea: {
          type: "remote",
          url: "https://example.invalid/mcp",
          enabled: true,
        },
      },
    });
    await writeFile(target, targetText);
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    return {
      project,
      lower: join(root, "config.json"),
      lowerText,
      target,
      targetText,
    };
  };

  const home = await createTestTempDirectory("rea-mimo-global-remote-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(fixture.target);
    const configured = await configureClientConfiguration(row, {}, command);
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    )
      expect(configured.detail).toContain(fixture.target);
    const inspection = await inspectClientConfiguration(row, {}, command);
    expect(inspection).toMatchObject({ status: "invalid" });
    if (inspection.status === "invalid")
      expect(inspection.remediation).toContain(fixture.target);
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(fixture.target, "utf8")).toBe(fixture.targetText);
  expect(await readFile(fixture.lower, "utf8")).toBe(fixture.lowerText);

  const addHome = await createTestTempDirectory("rea-mimo-global-remote-add-");
  const add = await writeFixture(addHome);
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
  expect(client.configPath).toBe(add.target);
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(add.project);
  const resources = new ArtifactResourceScope();
  let registered;
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
    await resources.close();
  }
  expect(prepared.ok).toBe(false);
  if (!prepared.ok) expect(prepared.error.message).toContain(add.target);
  expect(registered.ok).toBe(false);
  if (!registered.ok) expect(registered.error.message).toContain(add.target);
  expect(await readFile(add.target, "utf8")).toBe(add.targetText);
  expect(await readFile(add.lower, "utf8")).toBe(add.lowerText);
});

it("refuses an earlier global remote row below a fragment target", async () => {
  const home = await createTestTempDirectory(
    "rea-mimo-global-remote-fragment-",
  );
  const root = join(home, ".config", "mimocode");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "config.json"),
    JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    }),
  );
  const earlier = join(root, "mimocode.json");
  const earlierText = JSON.stringify({
    mcp: {
      rea: {
        type: "remote",
        url: "https://example.invalid/mcp",
        enabled: true,
      },
    },
  });
  await writeFile(earlier, earlierText);
  const target = join(root, "mimocode.jsonc");
  const targetText = JSON.stringify({ mcp: { rea: { enabled: true } } });
  await writeFile(target, targetText);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(target);
    const configured = await configureClientConfiguration(row, {}, command);
    expect(configured).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
    });
    if (
      configured.status === "failed" &&
      configured.reason === "registration_ownership"
    )
      expect(configured.detail).toContain(earlier);
    const inspection = await inspectClientConfiguration(row, {}, command);
    expect(inspection).toMatchObject({ status: "invalid" });
    if (inspection.status === "invalid")
      expect(inspection.remediation).toContain(earlier);
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(earlier, "utf8")).toBe(earlierText);
  expect(await readFile(target, "utf8")).toBe(targetText);
});

it("repairs a local registration above a hidden earlier URL", async () => {
  const writeFixture = async (home: string) => {
    const root = join(home, ".config", "mimocode");
    await mkdir(root, { recursive: true });
    const remoteText = JSON.stringify({
      mcp: {
        rea: {
          type: "remote",
          url: "https://example.invalid/mcp",
          enabled: true,
        },
      },
    });
    await writeFile(join(root, "config.json"), remoteText);
    const localText = JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: true } },
    });
    await writeFile(join(root, "mimocode.json"), localText);
    const target = join(root, "mimocode.jsonc");
    await writeFile(target, "{}");
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, ".git"), "gitdir: elsewhere\n");
    return {
      project,
      remote: join(root, "config.json"),
      remoteText,
      local: join(root, "mimocode.json"),
      localText,
      target,
    };
  };

  const home = await createTestTempDirectory("rea-mimo-hidden-url-");
  const fixture = await writeFixture(home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
  try {
    const row = await mimoRow(home);
    if (row === undefined) throw new Error("MiMo Code row is missing");
    expect(row.configPath).toBe(fixture.target);
    const inspection = await inspectClientConfiguration(row, {}, command);
    expect(inspection.status).not.toBe("invalid");
    const configured = await configureClientConfiguration(row, {}, command);
    expect(["configured", "unchanged"]).toContain(configured.status);
  } finally {
    cwd.mockRestore();
  }
  expect(await readFile(fixture.remote, "utf8")).toBe(fixture.remoteText);
  expect(await readFile(fixture.local, "utf8")).toBe(fixture.localText);

  const addHome = await createTestTempDirectory("rea-mimo-hidden-url-add-");
  const add = await writeFixture(addHome);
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
  expect(client.configPath).toBe(add.target);
  const addCwd = vi.spyOn(process, "cwd").mockReturnValue(add.project);
  const resources = new ArtifactResourceScope();
  let registered;
  let prepared;
  try {
    prepared = await prepareRegistration(
      client.configPath,
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      platform,
      {},
    );
    registered = await registerMcpClient(
      client,
      { command: command[0] ?? "", args: command.slice(1) },
      undefined,
      resources,
      platform,
      {},
    );
  } finally {
    addCwd.mockRestore();
    await resources.close();
  }
  expect(prepared.ok).toBe(true);
  expect(registered.ok).toBe(true);
  expect(await readFile(add.remote, "utf8")).toBe(add.remoteText);
  expect(await readFile(add.local, "utf8")).toBe(add.localText);
});
