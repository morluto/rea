import {
  chmod,
  mkdir,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

import {
  effectiveClientServer,
  type ClientConfigurationDocument,
} from "../../../src/application/ClientConfigurationDocument.js";
import {
  readCopilotBareProjectEvidence,
  readEffectiveClientRegistrationConfiguration,
} from "../../../src/application/ClientConfigurationFiles.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const writeConfiguration = async (path: string, configuration: unknown) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(configuration));
};

const server = (command: string) => ({
  type: "local",
  command,
  args: ["mcp"],
  tools: ["*"],
});

const readReaServer = (document: ClientConfigurationDocument | undefined) =>
  document === undefined ? undefined : effectiveClientServer(document, "rea");

const fixture = async (git = true) => {
  const root = await createTestTempDirectory("rea-copilot-project-layout-");
  const home = join(root, "home");
  const repository = join(root, "repository");
  const projectDirectory = join(repository, "packages", "child");
  if (git) await mkdir(join(repository, ".git"), { recursive: true });
  await mkdir(projectDirectory, { recursive: true });
  const client = supportedClients(home, process.platform, {}).find(
    ({ name }) => name === "copilot_cli",
  );
  if (client === undefined)
    throw new Error("Copilot CLI is missing from the client table");
  await writeConfiguration(join(home, ".copilot", "config.json"), {
    trustedFolders: [repository],
  });
  return {
    client,
    home,
    root,
    repository,
    projectDirectory,
    read: (mode?: "ownership") =>
      readEffectiveClientRegistrationConfiguration(
        client,
        undefined,
        process.platform,
        {
          projectDirectory,
          ...(mode === undefined ? {} : { mode }),
        },
      ),
  };
};

it("treats a project rea server as the registration over the user server", async () => {
  const { client, projectDirectory, read } = await fixture();
  const project = join(projectDirectory, ".mcp.json");
  await writeConfiguration(client.configPath, {
    mcpServers: {
      rea: { ...server("/user/node"), env: { CALLER_SETTING: "user" } },
    },
  });
  await writeConfiguration(project, {
    mcpServers: { rea: server("/project/node") },
  });

  const result = await read();
  if (!result.ok) throw Error(result.error.detail);
  expect(result.value).toMatchObject({
    scope: "project",
    configPath: project,
    launcherScope: "project",
    launcherConfigPath: project,
    projectInspection: "evaluated",
  });
  // The project definition replaces the user definition whole: the user
  // environment does not leak into the effective row.
  expect(readReaServer(result.value.document)).toEqual(server("/project/node"));
});

it.skipIf(process.platform === "win32")(
  "replays a project symlink to the user file at project precedence",
  async () => {
    const { client, projectDirectory, read } = await fixture();
    await writeConfiguration(client.configPath, {
      mcpServers: { rea: server("user") },
    });
    await writeConfiguration(join(projectDirectory, ".github", "mcp.json"), {
      mcpServers: { rea: server("github") },
    });
    await symlink(client.configPath, join(projectDirectory, ".mcp.json"));

    const result = await read();
    if (!result.ok) throw Error(result.error.detail);
    expect(readReaServer(result.value.document)).toEqual(server("user"));

    // A load-invalid user row replayed through the alias must not hide
    // the valid project row below it.
    await writeConfiguration(client.configPath, {
      mcpServers: { rea: { ...server("user"), tools: "*" } },
    });
    const invalidAlias = await read();
    if (!invalidAlias.ok) throw Error(invalidAlias.error.detail);
    expect(readReaServer(invalidAlias.value.document)).toEqual(
      server("github"),
    );

    // The alias occurrence parses with the project dialect, so a bare
    // server map in the user file is visible at project precedence.
    await writeConfiguration(client.configPath, { rea: server("bare-user") });
    const bareAlias = await read();
    if (!bareAlias.ok) throw Error(bareAlias.error.detail);
    expect(readReaServer(bareAlias.value.document)).toEqual(
      server("bare-user"),
    );
  },
);

it("loads project files from the working directory up to the repository root", async () => {
  const { root, repository, projectDirectory, read } = await fixture();
  const aboveRoot = join(root, ".mcp.json");
  const rootGithub = join(repository, ".github", "mcp.json");
  const rootLocal = join(repository, ".mcp.json");
  const childGithub = join(projectDirectory, ".github", "mcp.json");
  const childLocal = join(projectDirectory, ".mcp.json");
  await writeConfiguration(aboveRoot, {
    mcpServers: { rea: server("above-root") },
  });
  await writeConfiguration(rootGithub, {
    mcpServers: { rea: server("root-github") },
  });
  await writeConfiguration(rootLocal, {
    mcpServers: { rea: server("root-local") },
  });
  await writeConfiguration(childGithub, {
    mcpServers: { rea: server("child-github") },
  });
  await writeConfiguration(childLocal, {
    mcpServers: { rea: server("child-local") },
  });

  // The closest definition wins, and .mcp.json beats .github/mcp.json in
  // the same directory.
  const closest = await read();
  if (!closest.ok) throw Error(closest.error.detail);
  expect(closest.value.configPath).toBe(childLocal);
  expect(readReaServer(closest.value.document)).toEqual(server("child-local"));

  await unlink(childLocal);
  const childGithubOnly = await read();
  if (!childGithubOnly.ok) throw Error(childGithubOnly.error.detail);
  expect(childGithubOnly.value.configPath).toBe(childGithub);
  expect(readReaServer(childGithubOnly.value.document)).toEqual(
    server("child-github"),
  );

  await unlink(childGithub);
  const rootLocalOnly = await read();
  if (!rootLocalOnly.ok) throw Error(rootLocalOnly.error.detail);
  expect(rootLocalOnly.value.configPath).toBe(rootLocal);
  expect(readReaServer(rootLocalOnly.value.document)).toEqual(
    server("root-local"),
  );

  await unlink(rootLocal);
  const rootGithubOnly = await read();
  if (!rootGithubOnly.ok) throw Error(rootGithubOnly.error.detail);
  expect(rootGithubOnly.value.configPath).toBe(rootGithub);
  expect(readReaServer(rootGithubOnly.value.document)).toEqual(
    server("root-github"),
  );

  // The walk stops at the repository root: the file above it never loads.
  await unlink(rootGithub);
  const stopped = await read();
  if (!stopped.ok) throw Error(stopped.error.detail);
  expect(stopped.value.scope).toBeUndefined();
  expect(readReaServer(stopped.value.document)).toBeUndefined();
});

it("reads only the working directory outside a Git repository", async () => {
  const { repository, projectDirectory, read } = await fixture(false);
  await writeConfiguration(join(repository, ".mcp.json"), {
    mcpServers: { rea: server("ancestor") },
  });
  const stopped = await read();
  if (!stopped.ok) throw Error(stopped.error.detail);
  expect(stopped.value.scope).toBeUndefined();
  expect(readReaServer(stopped.value.document)).toBeUndefined();

  const local = join(projectDirectory, ".mcp.json");
  await writeConfiguration(local, { mcpServers: { rea: server("local") } });
  const loaded = await read();
  if (!loaded.ok) throw Error(loaded.error.detail);
  expect(loaded.value.configPath).toBe(local);
  expect(readReaServer(loaded.value.document)).toEqual(server("local"));
});

it("parses the bare top-level project format and reports its sources for ownership", async () => {
  const { repository, projectDirectory, read } = await fixture();
  const rootGithub = join(repository, ".github", "mcp.json");
  const childLocal = join(projectDirectory, ".mcp.json");
  await writeConfiguration(rootGithub, {
    mcpServers: { rea: server("root-github"), peer: server("peer") },
  });
  await writeConfiguration(childLocal, {
    rea: server("bare"),
    peer: { command: 7 },
    broken: null,
  });

  const result = await read("ownership");
  if (!result.ok) throw Error(result.error.detail);
  expect(result.value.configPath).toBe(childLocal);
  expect(readReaServer(result.value.document)).toEqual(server("bare"));
  expect(
    result.value.projectSources?.map(({ sourcePath }) => sourcePath),
  ).toEqual([rootGithub, childLocal]);
});

it("reports the project registration in client status", async () => {
  const { client, home, projectDirectory, read } = await fixture();
  const project = join(projectDirectory, ".mcp.json");
  await writeConfiguration(client.configPath, {
    mcpServers: {
      rea: {
        type: "local",
        command: "npx",
        args: ["-y", "rea-agents@1.0.0", "mcp"],
        tools: ["*"],
      },
    },
  });
  await writeConfiguration(project, {
    mcpServers: {
      rea: {
        type: "local",
        command: "npx",
        args: ["-y", "rea-agents@1.0.0", "mcp"],
        tools: ["*"],
      },
    },
  });
  const effective = await read();
  if (!effective.ok) throw Error(effective.error.detail);
  expect(effective.value.scope).toBe("project");

  const cwd = vi.spyOn(process, "cwd").mockReturnValue(projectDirectory);
  try {
    const statuses = await readClientRegistrationStatuses(home, undefined, {
      platform: process.platform,
      environment: {},
      selectedClientIds: ["copilot_cli"],
    });
    const copilot = statuses.find(({ client: name }) => name === "copilot_cli");
    expect(copilot).toMatchObject({
      state: "stale",
      scope: "project",
      config_path: project,
      remediation: expect.stringContaining(
        `This project-scoped registration in ${project}`,
      ),
    });
  } finally {
    cwd.mockRestore();
  }
});

it("treats a bare project .mcp.json alone as Copilot evidence", async () => {
  const { home, projectDirectory } = await fixture();
  const project = join(projectDirectory, ".mcp.json");
  await writeConfiguration(project, { rea: server("/project/node") });

  const cwd = vi.spyOn(process, "cwd").mockReturnValue(projectDirectory);
  try {
    const statuses = await readClientRegistrationStatuses(home, undefined, {
      platform: process.platform,
      environment: {},
    });
    const copilot = statuses.find(({ client: name }) => name === "copilot_cli");
    expect(copilot).toMatchObject({
      scope: "project",
      config_path: project,
    });
  } finally {
    cwd.mockRestore();
  }
});

it("does not treat a shared project .mcp.json alone as Copilot evidence", async () => {
  const { home, projectDirectory } = await fixture();
  await writeConfiguration(join(projectDirectory, ".mcp.json"), {
    mcpServers: { rea: server("/project/node") },
  });

  const cwd = vi.spyOn(process, "cwd").mockReturnValue(projectDirectory);
  try {
    const read = () =>
      readClientRegistrationStatuses(home, undefined, {
        platform: process.platform,
        environment: {},
      });
    await unlink(join(home, ".copilot", "config.json"));
    await rmdir(join(home, ".copilot"));
    // The shared file may belong to another client; without Copilot-specific
    // evidence it does not make Copilot applicable.
    expect((await read()).map(({ client }) => client)).not.toContain(
      "copilot_cli",
    );

    await writeConfiguration(join(projectDirectory, ".github", "mcp.json"), {
      mcpServers: { peer: server("/peer/node") },
    });
    expect((await read()).map(({ client }) => client)).toContain("copilot_cli");
  } finally {
    cwd.mockRestore();
  }
});

it("falls back to the user server for untrusted or invalid Copilot workspace sources", async () => {
  const { client, home, repository, projectDirectory, read } = await fixture();
  const config = join(home, ".copilot", "config.json");
  const workspace = join(projectDirectory, ".mcp.json");
  await writeConfiguration(client.configPath, {
    mcpServers: { rea: server("user") },
  });
  await writeConfiguration(workspace, {
    mcpServers: { rea: server("workspace") },
  });
  await writeConfiguration(config, { trustedFolders: [] });
  const untrusted = await read();
  if (!untrusted.ok) throw Error(untrusted.error.detail);
  expect(untrusted.value).toMatchObject({
    scope: "user",
    projectInspection: "untrusted",
  });
  await writeConfiguration(config, { trustedFolders: [repository] });
  await writeConfiguration(workspace, { mcpServers: { rea: { command: 7 } } });
  const invalid = await read();
  if (!invalid.ok) throw Error(invalid.error.detail);
  expect(readReaServer(invalid.value.document)).toEqual(server("user"));
  await writeConfiguration(workspace, {
    mcpServers: { rea: { ...server("workspace"), tools: "*" } },
  });
  const invalidPolicy = await read();
  if (!invalidPolicy.ok) throw Error(invalidPolicy.error.detail);
  expect(readReaServer(invalidPolicy.value.document)).toEqual(server("user"));
  await writeConfiguration(workspace, {
    mcpServers: {
      rea: { type: "http", url: "https://example.invalid", enabled: "yes" },
    },
  });
  const invalidRemote = await read();
  if (!invalidRemote.ok) throw Error(invalidRemote.error.detail);
  expect(readReaServer(invalidRemote.value.document)).toEqual(server("user"));
  await writeConfiguration(workspace, {
    mcpServers: {
      rea: { type: "http", url: "https://example.invalid", headers: "no" },
    },
  });
  const invalidHeaders = await read();
  if (!invalidHeaders.ok) throw Error(invalidHeaders.error.detail);
  expect(readReaServer(invalidHeaders.value.document)).toEqual(server("user"));
  await writeFile(
    workspace,
    '{ "mcpServers": { "rea": { "command": "workspace", }, }, }',
  );
  const jsonc = await read();
  if (!jsonc.ok) throw Error(jsonc.error.detail);
  expect(jsonc.value.configPath).toBe(workspace);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "surfaces Copilot repository marker probe failures",
  async () => {
    const { repository, read } = await fixture();
    await chmod(repository, 0o000);
    try {
      const result = await read();
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error).toMatchObject({ kind: "unknown_project_root" });
    } finally {
      await chmod(repository, 0o755);
    }
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "preserves unreadable bare-map applicability as unknown",
  async () => {
    const { client, projectDirectory } = await fixture();
    const path = join(projectDirectory, ".mcp.json");
    await writeConfiguration(path, { rea: server("bare") });
    await chmod(path, 0o000);
    try {
      const result = await readCopilotBareProjectEvidence(
        client,
        [path],
        process.platform,
        undefined,
      );
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error).toMatchObject({ kind: "unreadable", path });
    } finally {
      await chmod(path, 0o644);
    }
  },
);
