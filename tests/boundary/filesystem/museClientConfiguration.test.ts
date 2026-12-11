import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { admitClientStdioConnection } from "../../../src/application/ClientRegistrationConnection.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { parseClientConfiguration } from "../../../src/application/ClientConfigurationDocument.js";
import { resolveMcpRegistrationClients } from "../../../src/application/McpRegistrationCatalog.js";
import { configureClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { registerMcpClientOnHost } from "../../fixtures/mcpRegistration.js";
import {
  clientSkillDirectories,
  supportedClients,
} from "../../../src/application/SupportedClients.js";
import { systemUninstallHost } from "../../../src/application/Uninstall.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";
import { supportedClientRegistrationProfile } from "../../fixtures/clientRegistrationProfile.js";

const command = currentClientRegistrationCommand();

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const musePath = (
  home: string,
  platform: NodeJS.Platform,
  env: Parameters<typeof supportedClients>[2] = {},
) => supportedClients(home, platform, env).find(({ name }) => name === "muse");

const readMuseStatus = async (home: string) =>
  (
    await readClientRegistrationStatuses(home, undefined, {
      platform: HOST_PLATFORM.platform,
      environment: {},
    })
  ).find(({ client: name }) => name === "muse");

const expectedRegistration = (
  launcher: readonly string[],
  overrides: Record<string, unknown> = {},
) => ({
  type: "stdio",
  command: launcher[0],
  args: launcher.slice(1),
  tool_timeout_sec: 450,
  ...overrides,
});

describe("Muse Code configuration paths", () => {
  it.each([
    [undefined, join("/home/a/.config/muse")],
    ["", join("/home/a/.config/muse")],
    [
      join("/tmp", "isolated-muse-config"),
      join("/tmp", "isolated-muse-config/muse"),
    ],
  ])("resolves XDG_CONFIG_HOME for %j", (override, directory) => {
    const client = musePath(
      "/home/a",
      "linux",
      override === undefined ? {} : { XDG_CONFIG_HOME: override },
    );
    expect(client).toMatchObject({
      name: "muse",
      displayName: "Muse Code",
      configPath: join(directory, "settings.json"),
      markerPath: directory,
      format: "muse",
    });
  });

  it("selects the repository .mcp.json for project registration and writes rea beside unrelated entries", async () => {
    const root = await createTestTempDirectory("rea-muse-project-");
    const home = join(root, "home");
    const repository = join(root, "repository");
    await mkdir(join(repository, ".git"), { recursive: true });
    const resources = new ArtifactResourceScope();
    try {
      const targets = await resolveMcpRegistrationClients(
        {
          agents: ["muse"],
          global: false,
          cwd: repository,
          home,
          platform: process.platform,
          environment: {},
        },
        resources,
      );
      if (!targets.ok) throw targets.error;
      const target = targets.value[0];
      if (target === undefined)
        throw new Error("missing Muse Code project target");
      const projectFile = join(repository, ".mcp.json");
      expect(target).toMatchObject({
        scope: "project",
        id: "muse",
        configPath: projectFile,
      });
      await writeFile(
        projectFile,
        JSON.stringify({ mcpServers: { other: { command: "other-server" } } }),
      );
      const launcher = { command: "/project/node", args: ["mcp"] };
      const outcome = await registerMcpClientOnHost(
        target,
        launcher,
        undefined,
        resources,
      );
      expect(outcome).toMatchObject({ ok: true });
      expect(JSON.parse(await readFile(projectFile, "utf8"))).toEqual({
        mcpServers: {
          other: { command: "other-server" },
          rea: { type: "stdio", ...launcher },
        },
      });
    } finally {
      await resources.close();
    }
  });

  it("uses the existing shared skill destination without a separate skill root", () => {
    expect(
      clientSkillDirectories("/home/a", ["muse"], {}, HOST_PLATFORM.platform)
        .directories,
    ).toEqual([{ client: "shared", directory: "/home/a/.agents/skills" }]);
  });
});

describe("Muse Code strict settings reader", () => {
  it.each([
    [
      '{"mcpServers":{"rea":{"type":"stdio","command":"rea","args":["mcp"]}}}',
      true,
    ],
    ['{"mcpServers":{},"schema_version":1}', true],
    ['{"mcpServers":{"rea":{"command":"rea"}},}', false],
    ['// Muse Code rejects comments\n{"mcpServers":{}}', false],
    ['{"mcpServers":{} /* trailing */}', false],
    ['\uFEFF{"mcpServers":{}}', false],
    ["", false],
    ["   \n  ", false],
  ])("parses %j as %j", (text, ok) => {
    expect(parseClientConfiguration(text, "muse").ok).toBe(ok);
  });
});

describe("Muse Code stdio admission", () => {
  const target = {
    dialect: "muse",
    profile: supportedClientRegistrationProfile("muse"),
  } as const;

  it.each([
    [{ type: "stdio", command: "rea", args: ["mcp"] }, true],
    [{ command: "rea", args: ["mcp"] }, true],
    [{ type: "streamable-http", url: "https://example.com/mcp" }, false],
    [{ type: "http", url: "https://example.com/mcp" }, false],
    [{ url: "https://example.com/mcp" }, false],
  ])("admits %j as stdio: %j", (entry, admitted) => {
    expect(admitClientStdioConnection(entry, target).ok).toBe(admitted);
  });
});

describe("Muse Code registration lifecycle", () => {
  const museClient = async () => {
    const home = await createTestTempDirectory("rea-muse-");
    const client = musePath(home, process.platform, {});
    if (client?.markerPath === undefined)
      throw new Error("missing Muse Code client");
    await mkdir(client.markerPath, { recursive: true });
    return { home, client };
  };

  it("registers with a typed stdio entry, preserves unrelated settings, backs up, and is idempotent", async () => {
    const { home, client } = await museClient();
    const original = `{
  "customSetting": { "enabled": true },
  "mcpServers": {
    "other": { "command": "other-server" }
  }
}
`;
    await writeFile(client.configPath, original);

    expect(await configureClientConfiguration(client, {}, command)).toEqual({
      status: "configured",
      backupPath: `${client.configPath}.rea.backup`,
    });
    const text = await readFile(client.configPath, "utf8");
    expect(JSON.parse(text)).toEqual({
      customSetting: { enabled: true },
      mcpServers: {
        other: { command: "other-server" },
        rea: expectedRegistration(command),
      },
    });
    expect(await readFile(`${client.configPath}.rea.backup`, "utf8")).toBe(
      original,
    );
    expect(await configureClientConfiguration(client, {}, command)).toEqual({
      status: "unchanged",
    });
    expect(await readFile(client.configPath, "utf8")).toBe(text);
    expect(await readMuseStatus(home)).toMatchObject({
      state: "aligned",
      command,
    });
  });

  it("keeps a longer selected timeout and raises a shorter one", async () => {
    const { client } = await museClient();
    const original = JSON.stringify({
      mcpServers: {
        rea: {
          ...expectedRegistration(["npx", "-y", "rea-agents@6.6.0", "mcp"]),
          startup_timeout_sec: 90,
          tool_timeout_sec: 60,
        },
      },
    });
    await writeFile(client.configPath, original);

    expect(
      await configureClientConfiguration(client, {}, command),
    ).toMatchObject({
      status: "configured",
      backupPath: `${client.configPath}.rea.backup`,
    });
    expect(
      JSON.parse(await readFile(client.configPath, "utf8")).mcpServers.rea,
    ).toEqual({
      ...expectedRegistration(command),
      startup_timeout_sec: 90,
      tool_timeout_sec: 450,
    });
    expect(await readFile(`${client.configPath}.rea.backup`, "utf8")).toBe(
      original,
    );
    expect(await configureClientConfiguration(client, {}, command)).toEqual({
      status: "unchanged",
    });
  });

  it("removes its owned entry on uninstall while keeping unrelated settings", async () => {
    const { home, client } = await museClient();
    const original = `{
  "customSetting": { "enabled": true },
  "mcpServers": {
    "other": { "command": "other-server" }
  }
}
`;
    await writeFile(client.configPath, original);
    expect(
      (await configureClientConfiguration(client, {}, command)).status,
    ).toBe("configured");

    expect((await systemUninstallHost(home).removeClient(client)).status).toBe(
      "removed",
    );
    expect(JSON.parse(await readFile(client.configPath, "utf8"))).toEqual({
      customSetting: { enabled: true },
      mcpServers: {
        other: { command: "other-server" },
      },
    });
  });
});
