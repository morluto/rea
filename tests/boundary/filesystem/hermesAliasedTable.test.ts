import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";
import { parse, stringify } from "yaml";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";

const command = currentClientRegistrationCommand({
  platform: process.platform,
});

const hermesProfile = async () => {
  const home = await createTestTempDirectory("rea-hermes-aliased-table-");
  const client = supportedClients(home, process.platform, {}).find(
    ({ name }) => name === "hermes",
  );
  if (client === undefined) throw new Error("Expected Hermes");
  await mkdir(dirname(client.configPath), { recursive: true });
  return clientConfigurationFile(home, client, command);
};

const configuration = (
  version: "1.1" | "1.2",
  existing: boolean,
  aliased = true,
) => {
  const defaults =
    (version === "1.2" ? "%YAML 1.2\n---\n" : "") +
    "# Personal settings\nmodel: custom\nmask: 0x1F\n" +
    "server_defaults: &servers\n" +
    (existing
      ? "  rea: &server\n    command: npx\n    args: [ '-y', 'rea-agents@6.1.0', 'mcp' ]\n    env:\n      FLAG: 'on'\n  other: *server\n"
      : "  other: &server\n    command: other-server\n    args: [ 'on', '0600' ]\n");
  return {
    defaults,
    text:
      defaults +
      (aliased
        ? "mcp_servers: *servers # Selected table\n"
        : "mcp_servers:\n  other: *server\n") +
      "observer: *server\n",
  };
};

it.each([
  ["1.1", false],
  ["1.2", true],
] as const)(
  "changes REA in an aliased YAML %s table (existing %s) without changing its source",
  async (version, existing) => {
    const file = await hermesProfile();
    const environment = {
      HOPPER_LAUNCHER_PATH: process.execPath,
      GHIDRA_INSTALL_DIR: join(file.home, "missing-ghidra"),
      JAVA_HOME: join(file.home, "missing-java"),
    };
    const original = configuration(version, existing);
    const before = parse(original.text, { version });
    await file.write(original.text);
    expect((await file.setup(environment)).status).toBe("configured");
    const configured = await file.read();
    const parsed = parse(configured, { version });
    expect(parsed.server_defaults).toEqual(before.server_defaults);
    expect(parsed.observer).toEqual(before.observer);
    expect(parsed.mcp_servers.other).toEqual(before.mcp_servers.other);
    expect(parsed.mcp_servers.rea).toMatchObject({ enabled: true });
    if (existing)
      expect(parsed.mcp_servers.rea.env).toEqual({
        FLAG: "on",
        ...environment,
      });
    expect(configured.startsWith(original.defaults)).toBe(true);
    expect(configured).toContain("# Selected table");
    expect(configured.match(/&servers\b/gu)).toHaveLength(1);
    expect(configured.match(/&server\b/gu)).toHaveLength(1);
    expect(await file.readBackup()).toBe(original.text);
    expect(await file.status()).toMatchObject({ state: "aligned" });
    expect((await file.setup(environment)).status).toBe("unchanged");
    expect(await file.read()).toBe(configured);
    expect((await file.uninstall()).status).toBe("removed");
    const remaining = parse(await file.read(), { version });
    expect(remaining.mcp_servers).toEqual({ other: before.mcp_servers.other });
    expect(remaining.server_defaults).toEqual(before.server_defaults);
    expect(remaining.observer).toEqual(before.observer);
  },
);

it("uninstall preserves an aliased table without REA under YAML 1.2", async () => {
  const file = await hermesProfile();
  const original = configuration("1.2", false).text;
  await file.write(original);
  expect((await file.uninstall()).status).toBe("skipped");
  expect(await file.read()).toBe(original);
  await file.expectNoBackup();
});

it("still registers into an explicit table", async () => {
  const file = await hermesProfile();
  const original = configuration("1.1", false, false).text;
  await file.write(original);
  expect((await file.setup()).status).toBe("configured");
  const parsed = parse(await file.read());
  expect(parsed.mcp_servers.other).toEqual(parse(original).mcp_servers.other);
  expect(parsed.mcp_servers.rea).toMatchObject({ enabled: true });
  expect(await file.readBackup()).toBe(original);
});

it("detaches the selected table with each shadowed alias still bound", async () => {
  const file = await hermesProfile();
  const original =
    "%YAML 1.2\n---\n" +
    "first: &server\n  command: original-server\n" +
    "server_defaults: &servers\n  other: *server\n" +
    "replacement: &server\n  command: replacement-server\n" +
    "mcp_servers: *servers\nobserver: *server\n";
  const before = parse(original, { version: "1.2" });
  await file.write(original);
  expect((await file.setup()).status).toBe("configured");
  const configured = parse(await file.read(), { version: "1.2" });
  expect(configured.mcp_servers.other).toEqual(before.mcp_servers.other);
  expect(configured.server_defaults).toEqual(before.server_defaults);
  expect(configured.observer).toEqual(before.observer);
  expect(await file.readBackup()).toBe(original);
});

it("detaches an aliased table before deleting REA", async () => {
  const file = await hermesProfile();
  const defaults = {
    rea: {
      command: command[0],
      args: command.slice(1),
      enabled: true,
      timeout: 3600,
    },
    other: { command: "other-server" },
  };
  const original =
    "server_defaults: &servers\n" +
    stringify(defaults).replace(/^(?=.)/gmu, "  ") +
    "mcp_servers: *servers\nobserver: *servers\n";
  await file.write(original);
  expect(await file.status()).toMatchObject({ state: "aligned" });
  await file.expectNoBackup();
  expect((await file.uninstall()).status).toBe("removed");
  const configured = await file.read();
  expect(parse(configured)).toEqual({
    server_defaults: defaults,
    mcp_servers: { other: defaults.other },
    observer: defaults,
  });
  expect(await file.readBackup()).toBe(original);
  expect((await file.uninstall()).status).toBe("skipped");
  expect(await file.read()).toBe(configured);
  expect(await file.readBackup()).toBe(original);
});

it.each([
  "mcp_servers: *missing\n",
  "server_defaults: &servers invalid\nmcp_servers: *servers\n",
])("refuses the invalid aliased table %j", async (original) => {
  const file = await hermesProfile();
  await file.write(original);
  expect((await file.inspect()).status).toBe("invalid");
  expect((await file.setup()).status).toBe("failed");
  expect(await file.read()).toBe(original);
  await file.expectNoBackup();
});
