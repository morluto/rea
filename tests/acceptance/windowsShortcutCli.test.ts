import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import {
  powershellHiddenIconSpoofShortcut,
  windowsShortcutBytes,
} from "../fixtures/binaryDiagnostics/windowsShortcut.js";
import { advertisedMcpToolSchemas } from "../fixtures/advertisedMcpTool.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { fileInspectionTest } from "../support/mcp/fileInspection.js";

const shortcutContract = (() => {
  const contract = BINARY_DIAGNOSTICS_TOOL_CONTRACTS.find(
    (item) => item.name === "inspect_windows_shortcut",
  );
  if (contract === undefined)
    throw new Error("Missing inspect_windows_shortcut contract");
  return contract;
})();

cliTest(
  "preserves unreadable environment target uncertainty through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-shortcut-environment-cli-");
    const iconLocation = "C:\\Tools\\icon.exe";
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const {
      kind,
      localBasePath,
      expectedDifference,
      expectedExtension,
    } of [
      {
        kind: "environment",
        localBasePath: "C:\\Tools\\other.dll",
        expectedDifference: null,
        expectedExtension: null,
      },
    ] as const) {
      const valid = windowsShortcutBytes({
        idList: null,
        relativePath: "",
        linkInfo: { localBasePath },
        iconLocation,
        extraData: [{ kind, unicode: iconLocation }],
      });
      const terminal = valid.length - 4;
      const blockOffset = terminal - 0x314;
      const tail = Buffer.from([0xab, 0xcd]);
      const bytes = Buffer.concat([
        valid.subarray(0, terminal),
        tail,
        valid.subarray(terminal),
      ]);
      bytes.writeUInt32LE(0x314 + tail.length, blockOffset);
      const path = join(root, `${kind}-${String(expectedDifference)}.lnk`);
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-windows-shortcut", path, "--json"],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const response = await call("inspect_windows_shortcut", { path });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      for (const value of [result.json, response.structuredContent]) {
        const { normalized_result: report } =
          shortcutContract.outputSchema.parse(value);
        expect(report.coverage).toMatchObject({
          status: "partial",
          failing_offset: blockOffset,
        });
        expect(report.extra_data.blocks[0]?.decoded.kind).toBe("raw");
        expect(report.observations).toEqual(
          expect.arrayContaining([
            {
              kind: "icon_location_differs_from_target",
              evidence_kind: "derived",
              value: expectedDifference,
            },
            {
              kind: "target_extension",
              evidence_kind: "derived",
              extension: expectedExtension,
            },
          ]),
        );
      }
    }
  },
);

cliTest(
  "reports Shell Link facts through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-windows-shortcut-cli-");
    const path = join(root, "shortcut.lnk");
    await writeFile(path, powershellHiddenIconSpoofShortcut());
    const result = await cli.run({
      arguments: ["inspect-windows-shortcut", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall!();
    const mcp = await call("inspect_windows_shortcut", { path });
    expect(mcp.isError, JSON.stringify(mcp.content)).not.toBe(true);
    for (const value of [result.json, mcp.structuredContent]) {
      const evidence = shortcutContract.outputSchema.parse(value);
      const report = evidence.normalized_result;
      expect(report.header.clsid).toBe("00021401-0000-0000-C000-000000000046");
      expect(report.coverage.status).toBe("complete");
      expect(report.header.show_command.decoded).toBe("minimized");
      expect(report.string_data.arguments?.value).toContain(
        "-WindowStyle Hidden",
      );
      expect(report.observations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "icon_location_differs_from_target",
            value: true,
          }),
        ]),
      );
    }
    expect(parseEvidence(result.json).normalized_result).toEqual(
      parseEvidence(mcp.structuredContent).normalized_result,
    );
    const relative = await call("inspect_windows_shortcut", {
      path: "shortcut.lnk",
    });
    expect(parseMcpToolError(relative).error).toMatchObject({
      code: "invalid_request",
      details: { operation: "inspect_windows_shortcut" },
    });
  },
);

cliTest(
  "reports a ShellLinkHeader cut short after a valid HeaderSize and CLSID as truncated",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-windows-shortcut-cli-short-header-",
    );
    const path = join(root, "short.lnk");
    const bytes = windowsShortcutBytes({ extraData: [] }).subarray(0, 40);
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-windows-shortcut", path, "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_windows_shortcut",
        path,
        failure_kind: "truncated",
        format: "windows-shortcut",
        field: "header",
        available_bytes: 40,
        required_bytes: 76,
      },
    });
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_windows_shortcut", { path });
    expect(response.isError).toBe(true);
    const { error } = parseMcpToolError(response);
    expect(error).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_windows_shortcut",
        path,
        failure_kind: "truncated",
        format: "windows-shortcut",
        available_bytes: 40,
        required_bytes: 76,
      },
    });
  },
);

fileInspectionTest(
  "advertises inspect_windows_shortcut with idempotent inspection hints",
  async ({ client }) => {
    const { toolDefinition: advertised } = await advertisedMcpToolSchemas(
      client,
      "inspect_windows_shortcut",
    );
    expect(advertised.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
  },
);
