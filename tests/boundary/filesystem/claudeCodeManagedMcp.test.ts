import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { resolveMcpRegistrationClients } from "../../../src/application/McpRegistrationCatalog.js";
import { registerMcpClientOnHost } from "../../fixtures/mcpRegistration.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { CURRENT_ENTRYPOINT_PATH } from "../../../src/process/CurrentEntrypointPath.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { inspectClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fixture = async () => {
  const home = await createTestTempDirectory("rea-claude-managed-mcp-");
  const system = join(home, "system");
  await mkdir(system);
  const systemPaths = { claudeCodeManagedDirectory: system };
  const [client] = supportedClients(
    home,
    process.platform,
    {},
    systemPaths,
    "claude_code",
  );
  if (client === undefined || CURRENT_ENTRYPOINT_PATH === undefined)
    throw new Error(
      "Claude fixture needs a configuration and the current command",
    );
  const command = [process.execPath, CURRENT_ENTRYPOINT_PATH, "mcp"];
  const json = JSON.stringify({
    mcpServers: {
      [PRODUCT_IDENTITY.mcpServerKey]: {
        command: command[0],
        args: command.slice(1),
      },
    },
  });
  await writeFile(client.configPath, json);
  const report = async () =>
    (
      await readClientRegistrationStatuses(home, CURRENT_ENTRYPOINT_PATH, {
        platform: process.platform,
        environment: {},
        systemPaths,
        selectedClientIds: ["claude_code"],
        scope: "user",
      })
    ).find(({ client }) => client === "claude_code");
  return { client, command, home, json, report, system, systemPaths };
};

it("reports the exclusive Claude MCP file and refuses writes to a shadowed registration", async () => {
  const { client, command, json, report, system } = await fixture();
  expect(await report()).toMatchObject({ state: "aligned" });
  const managed = join(system, "managed-mcp.json");
  const empty = '{"mcpServers":{}}';
  await writeFile(managed, empty);
  expect(await report()).toMatchObject({
    state: "manual",
    config_path: managed,
  });
  expect(await inspectClientConfiguration(client, {}, command)).toMatchObject({
    status: "invalid",
    remediation: expect.stringContaining(managed),
  });
  expect(await readFile(client.configPath, "utf8")).toBe(json);
  expect(await readFile(managed, "utf8")).toBe(empty);
  await expect(access(`${client.configPath}.rea.backup`)).rejects.toMatchObject(
    { code: "ENOENT" },
  );
  await writeFile(managed, "{");
  expect(await report()).toMatchObject({
    state: "invalid",
    config_path: managed,
  });
});

it("applies local Claude denies to the full launcher and reports a provided server separately", async () => {
  const { command, report, system } = await fixture();
  const path = join(system, "managed-settings.json");
  const write = (settings: unknown) =>
    writeFile(path, JSON.stringify(settings));
  await write({
    deniedMcpServers: [{ serverCommand: [...command, "different"] }],
  });
  expect(await report()).toMatchObject({ state: "aligned" });
  await write({ deniedMcpServers: [{ serverCommand: command }] });
  expect(await report()).toMatchObject({
    state: "stale",
    remediation: expect.stringContaining(path),
  });
  await write({
    managedMcpServers: {
      rea: { type: "http", url: "https://example.invalid/mcp" },
    },
  });
  expect(await report()).toMatchObject({ state: "manual", config_path: path });
});

it("refuses project mcp add while the managed file is authoritative", async () => {
  const { command, home, system, systemPaths } = await fixture();
  const managed = join(system, "managed-mcp.json");
  const project = join(home, ".mcp.json");
  const resources = new ArtifactResourceScope();
  const targets = await resolveMcpRegistrationClients(
    {
      agents: ["claude-code"],
      global: false,
      cwd: home,
      home,
      platform: process.platform,
      environment: {},
      systemPaths,
    },
    resources,
  );
  if (!targets.ok) throw targets.error;
  const target = targets.value[0];
  if (target === undefined)
    throw new Error("missing Claude Code project target");
  const register = () =>
    registerMcpClientOnHost(
      target,
      { command: process.execPath, args: command.slice(1) },
      undefined,
      resources,
    );
  await writeFile(managed, "{}");
  expect(await register()).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining(managed) },
  });
  await expect(access(project)).rejects.toMatchObject({ code: "ENOENT" });
  await rm(managed);
  expect(await register()).toMatchObject({
    ok: true,
    value: { status: "configured" },
  });
});

it("reports a Claude name deny before suggesting an absent registration be created", async () => {
  const { client, report, system } = await fixture();
  const path = join(system, "managed-settings.json");
  await rm(client.configPath);
  expect(await report()).toMatchObject({ state: "missing" });
  await writeFile(
    path,
    JSON.stringify({ deniedMcpServers: [{ serverName: "rea" }] }),
  );
  expect(await report()).toMatchObject({
    state: "manual",
    config_path: path,
    remediation: expect.stringContaining("deniedMcpServers"),
  });
});
