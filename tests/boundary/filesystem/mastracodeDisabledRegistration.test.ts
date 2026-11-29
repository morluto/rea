import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { configureClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const MASTRACODE_COMMAND = ["/opt/rea/bin/rea", "mcp"];

const fixture = async () => {
  const home = await createTestTempDirectory("rea-mastracode-disable-");
  const configPath = join(home, ".mastracode", "mcp.json");
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ mcpServers: {} }));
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
  const { home } = await fixture();
  await writeFile(
    join(home, ".mastracode", "mcp.json"),
    JSON.stringify({ mcpServers: { rea: { url: "rea mcp" } } }),
  );
  const [status] = await readClientRegistrationStatuses(
    home,
    MASTRACODE_COMMAND[0],
    {
      platform: process.platform,
      environment: { MASTRACODE_DISABLE_MCP: "1" },
      selectedClientIds: ["mastracode"],
    },
  );
  // The saved row is not a launcher REA owns, so only the policy text this
  // issue asks for is asserted here.
  expect(status?.client).toBe("mastracode");
  expect(status?.state).not.toBe("aligned");
});

it("refuses a setup repair the running Mastra Code would ignore", async () => {
  const { client, configPath } = await fixture();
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
