import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";

import { expect, it } from "vitest";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clientConfigurationFile } from "../../support/clientConfigurationFile.js";

const root = "The configuration root must be an object";
const servers = '"mcpServers" must be an object';
const syntax = (language: string) => `Configuration is not valid ${language}`;

it.each([
  ["cursor", '{"label":"\xff"}', "not valid UTF-8"],
  ["cursor", "[]", root],
  ["cursor", "null", root],
  ["cursor", '{"mcpServers":null,"keep":1}', servers],
  ["cursor", '{"mcpServers":"x","keep":1}', servers],
  ["cursor", "not-json", syntax("JSONC")],
  ["pi", '{"mcpServers":[]}', servers],
  ["pi", '{"mcpServers":{},}', syntax("JSON and")],
  ["claude_code", '{\n  // note\n  "mcpServers": {}\n}', syntax("JSON and")],
  ["claude_code", '{"mcpServers":{},}', syntax("JSON and")],
  ["mastracode", '{"mcpServers":{},}', syntax("JSON and")],
  ["codex", 'mcp_servers = "x"\n', '"mcp_servers" must be an object'],
  ["codex", "[mcp_servers\n", syntax("TOML")],
  ["opencode", '{"mcp":{"servers":null}}', '"mcp.servers" must be an object'],
  ["hermes", "- item\n", root],
  ["hermes", "mcp_servers: null\nkeep: 1\n", '"mcp_servers" must be an object'],
  ["hermes", "mcp_servers: [\n", syntax("YAML")],
  ["dsh", "- insert: [\n", "Invalid or unsupported Cordis YAML"],
])(
  "setup and uninstall refuse %s configuration %j",
  async (name, text, problem) => {
    const home = await createTestTempDirectory("rea-client-diagnostic-");
    const client = supportedClients(home, process.platform, {}).find(
      (candidate) => candidate.name === name,
    );
    if (client === undefined) throw new Error(`Expected ${name}`);
    const file = clientConfigurationFile(
      home,
      client,
      currentClientRegistrationCommand({ platform: process.platform }),
    );
    const directory = dirname(client.configPath);
    await mkdir(directory, { recursive: true });
    const original = Buffer.from(text, "latin1");
    await writeFile(client.configPath, original);
    const inspected = await file.inspect();
    expect(inspected.status).toBe("invalid");
    if (inspected.status !== "invalid") return;
    expect(inspected.remediation).toContain(client.configPath);
    expect(inspected.remediation).toContain(
      problem.startsWith("Configuration is") ? "is malformed: " : problem,
    );
    expect((await file.setup()).status).toBe("failed");
    expect(await file.uninstall()).toMatchObject({
      status: "failed",
      detail: expect.stringContaining(problem),
    });
    expect((await readFile(client.configPath)).equals(original)).toBe(true);
    expect(await readdir(directory)).toEqual([basename(client.configPath)]);
  },
);
