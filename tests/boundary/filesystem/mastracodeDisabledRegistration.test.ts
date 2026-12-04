import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const MASTRACODE_COMMAND = ["/opt/rea/bin/rea", "mcp"];

const fixture = async () => {
  const home = await createTestTempDirectory("rea-mastracode-disable-");
  const configPath = join(home, ".mastracode", "mcp.json");
  await mkdir(dirname(configPath), { recursive: true });
  const [client] = supportedClients(
    home,
    process.platform,
    {},
    {},
    "mastracode",
  );
  if (client === undefined) throw new Error("Mastra Code is not a client row");
  return { home, client, configPath };
};

it("reports the saved registration stale while MASTRACODE_DISABLE_MCP is set", async () => {
  const { home, configPath } = await fixture();
  const [command, entrypoint, ...args] = currentClientRegistrationCommand();
  if (command === undefined || entrypoint === undefined)
    throw new Error("Mastra Code needs the current launcher");
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: { rea: { command, args: [entrypoint, ...args] } },
    }),
  );
  const status = async (value: string) =>
    (
      await readClientRegistrationStatuses(home, entrypoint, {
        platform: process.platform,
        environment: { MASTRACODE_DISABLE_MCP: value },
        selectedClientIds: ["mastracode"],
        scope: "user",
      })
    ).find(({ client }) => client === "mastracode");
  expect(await status("0")).toMatchObject({
    command_identity: "owned",
    state: "aligned",
  });
  expect(await status("1")).toMatchObject({
    command_identity: "owned",
    state: "stale",
    remediation: expect.stringContaining("MASTRACODE_DISABLE_MCP"),
  });
});

it("refuses to preview a new registration when the launcher disables MCP", async () => {
  const { client, configPath } = await fixture();
  const preview = await inspectClientConfiguration(
    client,
    {},
    MASTRACODE_COMMAND,
    undefined,
    process.platform,
    { MASTRACODE_DISABLE_MCP: "true" },
  );
  expect(preview).toMatchObject({
    status: "invalid",
    remediation: expect.stringContaining("MASTRACODE_DISABLE_MCP"),
  });
  await expect(readFile(configPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses a setup repair the running Mastra Code would ignore", async () => {
  const { client, configPath } = await fixture();
  await writeFile(configPath, JSON.stringify({ mcpServers: {} }));
  const disabled = await configureClientConfiguration(
    client,
    {},
    MASTRACODE_COMMAND,
    undefined,
    process.platform,
    { MASTRACODE_DISABLE_MCP: "true" },
  );
  expect(disabled).toMatchObject({ status: "failed", reason: "readback" });
  expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
    mcpServers: {},
  });

  const enabled = await configureClientConfiguration(
    client,
    {},
    MASTRACODE_COMMAND,
    undefined,
    process.platform,
    {},
  );
  expect(enabled.status).toBe("configured");
});
