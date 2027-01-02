import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { parse as parseToml } from "smol-toml";
import { expect, it } from "vitest";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";

const tomlClient = async (name: string, original: string) => {
  const home = await createTestTempDirectory("rea-toml-client-");
  const client = supportedClients(home, process.platform, {}).find(
    (candidate) => candidate.name === name,
  );
  if (client === undefined) throw new Error(`Expected ${name}`);
  await mkdir(dirname(client.configPath), { recursive: true });
  const file = clientConfigurationFile(
    home,
    client,
    currentClientRegistrationCommand({ platform: process.platform }),
  );
  await file.write(original);
  return file;
};

it.each([
  ["codex", "\n"],
  ["grok_build", "# retained\n"],
])(
  "%s keeps a large document through setup and removal",
  async (name, line) => {
    const original =
      'model = "local-control"\n' +
      line.repeat(140_000) +
      '[mcp_servers.other]\ncommand = "other-local-control"\n';
    const file = await tomlClient(name, original);
    expect((await file.setup()).status).toBe("configured");
    expect(await file.readBackup()).toBe(original);
    const configured = await file.read();
    expect(configured.startsWith(original.trimEnd())).toBe(true);
    expect(parseToml(configured)).toMatchObject({
      mcp_servers: { other: { command: "other-local-control" }, rea: {} },
    });
    expect((await file.setup()).status).toBe("unchanged");
    expect(await file.read()).toBe(configured);
    expect((await file.uninstall()).status).toBe("removed");
    const remaining = await file.read();
    expect(remaining.startsWith(original.trimEnd())).toBe(true);
    expect(parseToml(remaining)).toEqual(parseToml(original));
    expect(await file.readBackup()).toBe(original);
  },
);

it("keeps signed 64-bit integers exactly through setup and removal", async () => {
  const original =
    "[history]\n" +
    "max_bytes = 9223372036854775807 # Int64 maximum\n" +
    "floor = -9223372036854775808\n" +
    "spelled = 0x7fff_ffff_ffff_ffff\n";
  const file = await tomlClient("codex", original);
  expect((await file.setup()).status).toBe("configured");
  expect(await file.readBackup()).toBe(original);
  const configured = await file.read();
  expect(configured.startsWith(original)).toBe(true);
  expect(configured).toContain("[mcp_servers.rea]");
  expect((await file.setup()).status).toBe("unchanged");
  expect((await file.uninstall()).status).toBe("removed");
  expect(await file.read()).toBe(original);
});

it("keeps exact integers and a large REA timeout in an inline server table", async () => {
  const file = await tomlClient(
    "codex",
    "# retained comment\n" +
      'mcp_servers = { other = { command = "other", budget = 9007199254740993 }, ' +
      'rea = { command = "npx", args = ["-y", "rea-agents@6.1.0", "mcp"], tool_timeout_sec = 9223372036854775807 } }\n',
  );
  expect((await file.setup()).status).toBe("configured");
  const configured = await file.read();
  expect(configured.startsWith("# retained comment\n")).toBe(true);
  expect(configured).toContain("budget = 9007199254740993");
  expect(configured).toContain("tool_timeout_sec = 9223372036854775807");
  expect(configured).not.toContain("rea-agents@6.1.0");
});

it.each(["9223372036854775808", "-9223372036854775809"])(
  "refuses %s outside Int64 before writing",
  async (value) => {
    const original = `[history]\nmax_bytes = ${value}\n`;
    const file = await tomlClient("codex", original);
    expect(await file.inspect()).toMatchObject({
      status: "invalid",
      remediation: expect.stringContaining("outside the signed 64-bit range"),
    });
    expect((await file.setup()).status).toBe("failed");
    expect(await file.read()).toBe(original);
  },
);
