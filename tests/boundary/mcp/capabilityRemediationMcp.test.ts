import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterAll, expect, it, onTestFinished } from "vitest";
import { phaseGate } from "../../support/lifecycleHarness.js";

import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../src/application/binary/BinarySessionComposition.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { elf } from "../../../src/domain/binaryTarget.fixture.js";
import { IdaProvider } from "../../../src/ida/IdaProvider.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import {
  expandToolAvailability,
  toolAvailabilityInventory,
} from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { startJebMcpFixture } from "../../fixtures/jebMcp.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const discoverTools = async (environment: NodeJS.ProcessEnv) => {
  const { client, close } = await createApplicationMcpHarness({
    serverOptions: { environment },
    clientIdentity: { name: "capability-remediation", version: "1" },
    schemaValidator: schemaValidation,
  });
  try {
    const result = await client.callTool({
      name: "binary_session",
      arguments: { detail: "complete" },
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const status = toolContract("binary_session").outputSchema.parse(
      result.structuredContent,
    ).result;
    return new Map(
      expandToolAvailability(
        toolAvailabilityInventory.parse(status.tool_availability),
      ).map((tool) => [tool.name, tool]),
    );
  } finally {
    await close();
  }
};

it("names the JEB discovery deadline setting instead of repeating the expired deadline", async () => {
  const toolListing = phaseGate();
  const fixture = await startJebMcpFixture(
    () => null,
    async () => {
      await toolListing.hold();
      return { tools: [] };
    },
  );
  try {
    const tools = await discoverTools({
      REA_JEB_MCP_URL: fixture.endpoint,
      REA_JEB_MCP_TIMEOUT_MS: "100",
    });
    const entry = tools.get("inspect_jeb_client");
    expect(entry).toMatchObject({
      available: false,
      reason: "provider_unavailable",
    });
    expect(entry?.remediation).toMatch(
      /jeb\.mcp_timeout_ms.*update_analysis_settings.*REA_JEB_MCP_TIMEOUT_MS/iu,
    );
    expect(entry?.remediation).toMatch(
      /catalog discovery.*tools\/call.*cleanup.*headroom/iu,
    );
    expect(entry?.remediation).toMatch(
      /confirm outstanding work and cleanup before retrying/iu,
    );
    expect(entry?.remediation).not.toContain("deadlineExpired");
  } finally {
    toolListing.release();
    await fixture.close();
  }
});

it.skipIf(process.platform === "win32").each([
  {
    selection: "non-executable",
    adb: /absolute path.*adb executable.*execute permission.*search permission/iu,
    apktool: /file type and execute permission.*executable apktool launcher/iu,
  },
  {
    selection: "missing",
    adb: /absolute path.*existing adb binary/iu,
    apktool: /absolute apktool launcher.*wrapper.*java -jar/iu,
  },
] as const)(
  "keeps the owner's repair for a $selection ADB and Apktool selection",
  async ({ selection, adb, apktool }) => {
    const root = await createTestTempDirectory("rea-capability-remediation-");
    const selected = { adb: join(root, "adb"), apktool: join(root, "apktool") };
    if (selection === "non-executable")
      for (const path of Object.values(selected))
        await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    const tools = await discoverTools({
      ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }),
      REA_ADB_PATH: selected.adb,
      REA_APKTOOL_COMMAND: selected.apktool,
    });
    const entries = [
      { setting: "REA_ADB_PATH", repair: adb, names: ["inspect_adb_client"] },
      {
        setting: "REA_APKTOOL_COMMAND",
        repair: apktool,
        names: ["inspect_apktool_client", "decode_android_resources"],
      },
    ];
    for (const { setting, repair, names } of entries)
      for (const name of names) {
        const entry = tools.get(name);
        expect(entry).toMatchObject({
          available: false,
          remediation: expect.stringMatching(repair),
        });
        expect(entry?.remediation).toContain(setting);
        expect(/execute permission/u.test(entry?.remediation ?? "")).toBe(
          selection === "non-executable",
        );
      }
  },
);

it("returns an unready IDA registration's repair from an explicit open_binary selection", async () => {
  const root = await createTestTempDirectory("rea-selection-remediation-");
  const target = join(root, "target.elf");
  await writeFile(target, elf(2, 1, 62));
  const config = parseConfig({
    REA_IDA_MCP_CONFIG: join(root, "missing.json"),
  });
  if (!config.ok) throw config.error;
  const ida = new IdaProvider(config.value, {}, () => {
    throw new Error("Selection must not connect to IDA");
  });
  const owner = await ida.inspectAvailability();
  if (owner.status !== "unavailable")
    throw new Error("A missing registration must be unavailable");
  const session = composeBinarySession(new AnalysisProviderRegistry([ida]));
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const client = await linkFixtureClient(server, {
    name: "selection-remediation",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
    const closed = await session.close();
    if (!closed.ok) throw closed.error;
    const released = await ida.closeOwnedResources();
    if (!released.ok) throw released.error;
  });

  const { error } = parseMcpToolError(
    (await client.callTool({
      name: "open_binary",
      arguments: { path: target, provider_id: "ida" },
    })) as CallToolResult,
  );
  expect(error.remediation.action).toBe(owner.remediation);
  expect(error.remediation.action).toContain("REA_IDA_MCP_CONFIG");
  expect(error.details).toMatchObject({
    selection_reason: "provider_unavailable",
    requested_provider_id: "ida",
    rejections: [
      {
        provider_id: "ida",
        origin: "availability",
        reason: owner.reason,
        remediation: owner.remediation,
      },
    ],
  });
});

it.skipIf(process.platform === "win32").each([
  {
    tool: "inspect_with_objdump",
    setting: "REA_OBJDUMP_COMMAND",
    selection: () => ({ operation: "architectures" }),
    details: {},
  },
  {
    tool: "execute_rizin_command",
    setting: "REA_RIZIN_COMMAND",
    selection: (path: string) => ({ path, command: "iI" }),
    details: {
      provider_id: "rizin",
      diagnostics: { system_code: "ENOENT" },
    },
  },
])(
  "marks $tool unavailable in binary_session after a launch failure and restores it after repair",
  async ({ tool, setting, selection, details }) => {
    const root = await createTestTempDirectory("rea-launch-remediation-");
    const target = join(root, "sample.bin");
    const missing = join(root, "missing-tool");
    await writeFile(target, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
    const { client, close } = await createApplicationMcpHarness({
      serverOptions: { environment: { [setting]: missing } },
      clientIdentity: { name: "launch-remediation", version: "1" },
      schemaValidator: schemaValidation,
    });
    const availability = async () => {
      const session = await client.callTool({
        name: "binary_session",
        arguments: { detail: "complete" },
      });
      expect(session.isError).not.toBe(true);
      const status = toolContract("binary_session").outputSchema.parse(
        session.structuredContent,
      ).result;
      return expandToolAvailability(
        toolAvailabilityInventory.parse(status.tool_availability),
      ).find(({ name }) => name === tool);
    };
    const available = {
      available: true,
      reason: "available",
      remediation: null,
    };
    const request = { name: tool, arguments: selection(target) };
    try {
      expect(await availability()).toMatchObject(available);

      const failed = (await client.callTool(request)) as CallToolResult;
      expect(failed.isError).toBe(true);
      const { error } = parseMcpToolError(failed);
      expect(error.code).toBe("capability_unavailable");
      expect(error.details).toMatchObject(details);
      expect(error.details).toMatchObject({
        diagnostics: { boundary: "provider-launch", command: missing },
      });
      expect(await availability()).toMatchObject({
        available: false,
        reason: "provider_unavailable",
        remediation: expect.stringContaining(setting),
      });

      await writeFile(missing, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect((await client.callTool(request)).isError).not.toBe(true);
      expect(await availability()).toMatchObject(available);
    } finally {
      await close();
    }
  },
);
