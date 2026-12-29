import { expectResultValue } from "../../support/expectResultValue.js";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  clientConfigurationServersKey,
  clientRegistrationEntry,
  parseClientConfiguration,
} from "../../../src/application/ClientConfigurationDocument.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  clientConfigurationAligned,
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import { systemUninstallHost } from "../../../src/application/Uninstall.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { supportedClientRegistrationProfile } from "../../fixtures/clientRegistrationProfile.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { CURRENT_ENTRYPOINT_PATH } from "../../../src/process/CurrentEntrypointPath.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const ownedCommand = currentClientRegistrationCommand();
const staleOwnedCommand = ["npx", "-y", "rea-agents@6.6.0", "mcp"] as const;

describe.each(["vscode", "copilot_cli", "opencode", "commandcode"])(
  "client configuration for %s",
  (name) => {
    it.each(["", "\uFEFF"])(
      "preflights, configures, and reads back prefix %j in an isolated home",
      async (bom) => {
        const home = await createTestTempDirectory("rea-client-config-bom-");
        const client = supportedClients(home, "linux", {}).find(
          (candidate) => candidate.name === name,
        );
        if (client?.format === undefined) throw new Error(`missing ${name}`);
        const serversKey = clientConfigurationServersKey(client.format);
        const original = `${bom}// Keep the client preferences.\r\n${JSON.stringify(
          {
            label: "left\uFEFFright",
            [serversKey]: { other: { command: "other" } },
            theme: "dark",
          },
          null,
          2,
        ).replaceAll("\n", "\r\n")}\r\n`;
        await mkdir(dirname(client.configPath), { recursive: true });
        await writeFile(client.configPath, original);
        const currentCommandPath = CURRENT_ENTRYPOINT_PATH;
        if (currentCommandPath === undefined)
          throw new Error("test runner entrypoint is unavailable");
        const command = [process.execPath, currentCommandPath, "mcp"];
        expect(await inspectClientConfiguration(client, {}, command)).toEqual({
          status: "update",
          backupPath: `${client.configPath}.rea.backup`,
        });
        expect(await clientConfigurationAligned(client, {}, command)).toBe(
          false,
        );
        expect(await configureClientConfiguration(client, {}, command)).toEqual(
          {
            status: "configured",
            backupPath: `${client.configPath}.rea.backup`,
          },
        );
        const updated = await readFile(client.configPath, "utf8");
        if (client.format === "copilot_cli") {
          expect(() => JSON.parse(updated)).not.toThrow();
        } else {
          expect(
            updated.startsWith(`${bom}// Keep the client preferences.\r\n`),
          ).toBe(true);
        }
        expect(
          expectResultValue(parseClientConfiguration(updated, client.format))
            .document,
        ).toEqual({
          label: "left\uFEFFright",
          [serversKey]: {
            other: { command: "other" },
            rea: clientRegistrationEntry(client.format, command, {}),
          },
          theme: "dark",
        });
        expect(await clientConfigurationAligned(client, {}, command)).toBe(
          true,
        );
        expect(await inspectClientConfiguration(client, {}, command)).toEqual({
          status: "already_current",
        });
        const statuses = await readClientRegistrationStatuses(
          home,
          currentCommandPath,
          {
            platform: "linux",
            environment: {},
          },
        );
        expect(statuses.find(({ client }) => client === name)).toEqual({
          client: name,
          config_path: client.configPath,
          state: "aligned",
          command,
          command_identity: "owned",
          remediation: null,
        });
        expect(await configureClientConfiguration(client, {}, command)).toEqual(
          {
            status: "unchanged",
          },
        );
        expect(
          Buffer.compare(
            await readFile(client.configPath),
            Buffer.from(updated),
          ),
        ).toBe(0);
        expect(
          Buffer.compare(
            await readFile(`${client.configPath}.rea.backup`),
            Buffer.from(original),
          ),
        ).toBe(0);
      },
    );
  },
);

it.each(['\uFEFF{"servers": {"rea": @}}', '\uFEFF{"setting":\uFEFFtrue}'])(
  "rejects malformed BOM placement without mutation: %j",
  async (original) => {
    const home = await createTestTempDirectory(
      "rea-client-config-bom-invalid-",
    );
    const configPath = join(home, "mcp.json");
    const client = {
      name: "vscode",
      registrationProfile: supportedClientRegistrationProfile("vscode"),
      format: "vscode",
      configPath,
    } as const;
    await writeFile(configPath, original);
    const invalidOffset = original.includes("@") ? original.indexOf("@") : 12;
    expect(parseClientConfiguration(original, client.format)).toMatchObject({
      ok: false,
      error: {
        kind: "syntax",
        detail: `Invalid JSON/JSONC at line 1 column ${invalidOffset + 1}: unexpected text`,
      },
    });

    expect(
      await inspectClientConfiguration(client, {}, ["rea", "mcp"]),
    ).toMatchObject({ status: "invalid" });
    expect(
      await configureClientConfiguration(client, {}, ["rea", "mcp"]),
    ).toEqual({ status: "failed", reason: "readback" });
    expect(
      Buffer.compare(await readFile(configPath), Buffer.from(original)),
    ).toBe(0);
    expect(await readdir(home)).toEqual(["mcp.json"]);
  },
);

it("preserves BOM-prefixed JSONC values and comments through update and removal", async () => {
  const home = await createTestTempDirectory("rea-client-config-bom-cycle-");
  const client = supportedClients(home, "linux", {}).find(
    (candidate) => candidate.name === "cursor",
  );
  if (client?.format !== "json") throw new Error("missing Cursor JSON config");
  const serversKey = clientConfigurationServersKey(client.format);
  const prefix = `\uFEFF{\r\n  // Keep prefix \uFEFF comment.\r\n  "label": "left\uFEFFright",\r\n  "${serversKey}": {\r\n    // Keep this unrelated registration.\r\n    "other": {\r\n      "command": "other\uFEFFtool"\r\n    },\r\n`;
  const suffix = `  },\r\n  // Keep suffix comment.\r\n  "theme": "dark"\r\n}\r\n`;
  const original = `${prefix}${suffix}`;
  await mkdir(dirname(client.configPath), { recursive: true });
  await writeFile(client.configPath, original);

  if (CURRENT_ENTRYPOINT_PATH === undefined)
    throw new Error("test runner entrypoint is unavailable");
  const firstCommand = [...staleOwnedCommand];
  const updatedCommand = [process.execPath, CURRENT_ENTRYPOINT_PATH, "mcp"];
  expect(
    await configureClientConfiguration(client, {}, firstCommand),
  ).toMatchObject({ status: "configured" });
  expect(
    await configureClientConfiguration(client, {}, updatedCommand),
  ).toMatchObject({ status: "configured" });
  const updated = await readFile(client.configPath, "utf8");
  expect(
    expectResultValue(parseClientConfiguration(updated, client.format)).servers,
  ).toEqual({
    other: { command: "other\uFEFFtool" },
    rea: clientRegistrationEntry(client.format, updatedCommand, {}),
  });

  expect(await systemUninstallHost(home).removeClient(client)).toMatchObject({
    name: "cursor",
    status: "removed",
  });
  const removed = await readFile(client.configPath, "utf8");
  expect(removed.startsWith("\uFEFF")).toBe(true);
  expect(removed).toContain("\r\n  // Keep prefix \uFEFF comment.\r\n");
  expect(removed).toContain("\r\n  // Keep suffix comment.\r\n");
  expect(removed).toContain("// Keep this unrelated registration.");
  expect(
    expectResultValue(parseClientConfiguration(removed, client.format))
      .document,
  ).toEqual(
    expectResultValue(parseClientConfiguration(original, client.format))
      .document,
  );
  expect(
    Buffer.compare(
      await readFile(`${client.configPath}.rea.backup`),
      Buffer.from(original),
    ),
  ).toBe(0);
});

it.each(["", "\n  \n", "\uFEFF"])(
  "configures an empty client file %j as a new document",
  async (original) => {
    const home = await createTestTempDirectory("rea-client-config-empty-");
    const client = supportedClients(home, "linux", {}).find(
      (candidate) => candidate.name === "antigravity",
    );
    if (client?.format !== "json")
      throw new Error("missing Antigravity JSON config");
    await mkdir(dirname(client.configPath), { recursive: true });
    await writeFile(client.configPath, original);
    const command = [...ownedCommand];

    expect(await inspectClientConfiguration(client, {}, command)).toEqual({
      status: "update",
      backupPath: `${client.configPath}.rea.backup`,
    });
    expect(await configureClientConfiguration(client, {}, command)).toEqual({
      status: "configured",
      backupPath: `${client.configPath}.rea.backup`,
    });
    expect(JSON.parse(await readFile(client.configPath, "utf8"))).toEqual({
      mcpServers: {
        rea: {
          ...clientRegistrationEntry(client.format, command, {}),
          timeoutSeconds: 450,
        },
      },
    });
    expect(await inspectClientConfiguration(client, {}, command)).toEqual({
      status: "already_current",
    });
  },
);

it.each([
  {
    name: "vscode",
    original: '// {"servers":{"other":{"command":"keep"}}}',
    eol: "\n",
  },
  {
    name: "zed",
    original: "\uFEFF/* Keep these notes. */\r\n  // disabled",
    eol: "\r\n",
  },
  { name: "cursor", original: "  /* local preferences */\n", eol: "\n" },
])(
  "keeps inactive settings through $name setup and removal",
  async ({ name, original, eol }) => {
    const home = await createTestTempDirectory("rea-client-jsonc-comments-");
    const client = supportedClients(home, "linux", {}).find(
      (candidate) => candidate.name === name,
    );
    if (client?.format === undefined) throw new Error(`missing ${name}`);
    await mkdir(dirname(client.configPath), { recursive: true });
    await writeFile(client.configPath, original);
    const command = [...ownedCommand];

    expect(await inspectClientConfiguration(client, {}, command)).toMatchObject(
      { status: "update" },
    );
    expect(
      await configureClientConfiguration(client, {}, command),
    ).toMatchObject({ status: "configured" });
    const updated = await readFile(client.configPath, "utf8");
    const prefix = original.endsWith(eol) ? original : original + eol;
    expect(updated.startsWith(prefix + "{" + eol)).toBe(true);
    expect(
      expectResultValue(parseClientConfiguration(updated, client.format))
        .servers,
    ).toEqual({
      rea: expect.objectContaining(
        clientRegistrationEntry(client.format, command, {}),
      ),
    });
    expect(await configureClientConfiguration(client, {}, command)).toEqual({
      status: "unchanged",
    });
    expect(await readFile(client.configPath, "utf8")).toBe(updated);
    expect(await systemUninstallHost(home).removeClient(client)).toMatchObject({
      status: "removed",
    });
    const removed = await readFile(client.configPath, "utf8");
    expect(removed.startsWith(prefix)).toBe(true);
    expect(
      expectResultValue(parseClientConfiguration(removed, client.format))
        .servers,
    ).toEqual({});
    expect(await readFile(`${client.configPath}.rea.backup`, "utf8")).toBe(
      original,
    );
  },
);

it.each([
  ["vscode", "// notes\n/* unfinished"],
  ["vscode", "// notes\ninvalid"],
  ["vscode", "// notes\n[]"],
  ["claude_code", "// notes"],
  ["copilot_cli", "// notes"],
] as const)(
  "refuses %s input %j without writing a backup",
  async (name, original) => {
    const home = await createTestTempDirectory("rea-client-jsonc-invalid-");
    const client = supportedClients(home, "linux", {}).find(
      (candidate) => candidate.name === name,
    );
    if (client?.format === undefined) throw new Error(`missing ${name}`);
    await mkdir(dirname(client.configPath), { recursive: true });
    await writeFile(client.configPath, original);
    expect(
      await configureClientConfiguration(client, {}, [...ownedCommand]),
    ).toMatchObject({ status: "failed" });
    expect(await readFile(client.configPath, "utf8")).toBe(original);
    await expect(
      readFile(`${client.configPath}.rea.backup`),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);
