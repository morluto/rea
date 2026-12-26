import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import {
  LINK_FLAG,
  powershellHiddenIconSpoofShortcut,
  TRACKER_MAC,
  truncatedStringDataShortcut,
  uuidV1Bytes,
  windowsShortcutBytes,
  wrongClsidShortcut,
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

cliTest.for([
  { target: "C:\\Tools\\\x83A.exe", icon: "C:\\Tools\\\x83a.exe" },
  { target: "C:\\Tools\\\x82\x60.exe", icon: "C:\\Tools\\\x82\x81.exe" },
])(
  "preserves opaque ANSI path facts through compiled CLI and stdio MCP: $target",
  async ({ target, icon }, { cli }) => {
    const root = await createTestTempDirectory("rea-shortcut-ansi-cli-");
    const path = join(root, "shortcut.lnk");
    const bytes = windowsShortcutBytes({
      unicode: false,
      idList: null,
      relativePath: "",
      linkInfo: { localBasePath: target },
      extraData: [],
      iconLocation: icon,
    });
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-windows-shortcut", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_windows_shortcut", { path });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    for (const value of [result.json, response.structuredContent]) {
      const evidence = shortcutContract.outputSchema.parse(value);
      const report = evidence.normalized_result;
      expect(report.artifact.sha256).toBe(
        createHash("sha256").update(bytes).digest("hex"),
      );
      expect(report.link_info?.local_base_path).toBe(target);
      expect(report.string_data.icon_location?.value).toBe(icon);
      expect(report.coverage.status).toBe("complete");
      expect(report.observations).toEqual(
        expect.arrayContaining([
          {
            kind: "icon_location_differs_from_target",
            evidence_kind: "derived",
            value: null,
          },
          {
            kind: "target_extension",
            evidence_kind: "derived",
            extension: ".exe",
          },
        ]),
      );
    }
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest.for([
  {
    label: "link-info-enabled",
    flag: 0,
    environment: false,
    damage: "none",
    extension: ".exe",
    difference: true,
    coverage: "complete",
  },
  {
    label: "link-info-disabled",
    flag: 0x100,
    environment: false,
    damage: "none",
    extension: null,
    difference: null,
    coverage: "complete",
  },
  {
    label: "link-info-disabled-fallback",
    flag: 0x100,
    environment: true,
    damage: "none",
    extension: ".txt",
    difference: false,
    coverage: "complete",
  },
  {
    label: "environment-disabled",
    flag: 0x100000,
    environment: true,
    damage: "none",
    extension: ".exe",
    difference: true,
    coverage: "complete",
  },
  {
    label: "both-sources-disabled",
    flag: 0x100100,
    environment: true,
    damage: "none",
    extension: null,
    difference: null,
    coverage: "complete",
  },
  {
    label: "unreadable-link-info-enabled",
    flag: 0,
    environment: true,
    damage: "link_info",
    extension: null,
    difference: false,
    coverage: "partial",
  },
  {
    label: "unreadable-link-info-disabled",
    flag: 0x100,
    environment: true,
    damage: "link_info",
    extension: ".txt",
    difference: false,
    coverage: "partial",
  },
  {
    label: "unreadable-environment-enabled",
    flag: 0,
    environment: true,
    damage: "environment",
    extension: null,
    difference: null,
    coverage: "partial",
  },
  {
    label: "unreadable-environment-disabled",
    flag: 0x100000,
    environment: true,
    damage: "environment",
    extension: ".exe",
    difference: true,
    coverage: "partial",
  },
  {
    label: "stopped-environment-disabled",
    flag: 0x100000,
    environment: true,
    damage: "stopped",
    extension: null,
    difference: null,
    coverage: "partial",
  },
] as const)(
  "honors ignored shortcut target sources in CLI and stdio MCP: $label",
  async (
    { label, flag, environment, damage, extension, difference, coverage },
    { cli },
  ) => {
    const root = await createTestTempDirectory("rea-shortcut-source-flags-");
    const path = join(root, `${label}.lnk`);
    const flags =
      LINK_FLAG.HasLinkInfo |
      LINK_FLAG.HasIconLocation |
      LINK_FLAG.IsUnicode |
      (environment ? LINK_FLAG.HasExpString : 0) |
      flag;
    const valid = windowsShortcutBytes({
      flags,
      idList: null,
      linkInfo: { localBasePath: "C:\\Cached\\stale.exe", unicode: true },
      iconLocation: "D:\\Active\\selected.txt",
      extraData: environment
        ? [{ kind: "environment", unicode: "D:\\Active\\selected.txt" }]
        : [],
    });
    let bytes: Buffer;
    if (damage === "link_info") {
      bytes = valid;
      bytes.writeUInt32LE(4, 76 + 28);
    } else if (damage === "environment") {
      const terminal = valid.length - 4;
      const blockOffset = terminal - 0x314;
      bytes = Buffer.concat([
        valid.subarray(0, terminal),
        Buffer.from([0xab, 0xcd]),
        valid.subarray(terminal),
      ]);
      bytes.writeUInt32LE(0x316, blockOffset);
    } else if (damage === "stopped") {
      const blockOffset = valid.length - 4 - 0x314;
      bytes = valid.subarray(0, blockOffset + 8);
    } else {
      bytes = valid;
    }
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-windows-shortcut", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_windows_shortcut", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = shortcutContract.outputSchema.parse(
      result.json,
    ).normalized_result;
    const mcpReport = shortcutContract.outputSchema.parse(
      response.structuredContent,
    ).normalized_result;
    expect(mcpReport).toEqual(report);
    expect(report.artifact).toMatchObject({
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
    expect(report.coverage.status).toBe(coverage);
    expect(report.header.link_flags.raw).toBe(flags);
    expect(report.link_info?.local_base_path_unicode).toBe(
      damage === "link_info" ? null : "C:\\Cached\\stale.exe",
    );
    expect(report.observations).toEqual(
      expect.arrayContaining([
        { kind: "target_extension", evidence_kind: "derived", extension },
        {
          kind: "icon_location_differs_from_target",
          evidence_kind: "derived",
          value: difference,
        },
      ]),
    );
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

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
      {
        kind: "environment",
        localBasePath: iconLocation,
        expectedDifference: false,
        expectedExtension: null,
      },
      {
        kind: "icon_environment",
        localBasePath: "C:\\Tools\\other.dll",
        expectedDifference: true,
        expectedExtension: ".dll",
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
  "preserves pre-epoch shortcut timestamps through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-shortcut-time-cli-");
    const path = join(root, "time.lnk");
    const uuid = uuidV1Bytes(122192927999999999n, 1, TRACKER_MAC);
    await writeFile(
      path,
      windowsShortcutBytes({
        creationTime: 116444735999999999n,
        accessTime: 0n,
        writeTime: 116444736000000001n,
        extraData: [
          { kind: "tracker", droid: [uuid, uuid], birthDroid: [uuid, uuid] },
        ],
      }),
    );
    const result = await cli.run({
      arguments: ["inspect-windows-shortcut", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_windows_shortcut", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    for (const value of [result.json, response.structuredContent]) {
      const evidence = shortcutContract.outputSchema.parse(value);
      const report = evidence.normalized_result;
      expect(evidence.subject?.local_path).toBe(path);
      expect(report.header).toMatchObject({
        creation_time: {
          raw: "116444735999999999",
          iso8601: "1969-12-31T23:59:59.999Z",
        },
        access_time: { raw: "0", iso8601: null },
        write_time: {
          raw: "116444736000000001",
          iso8601: "1970-01-01T00:00:00.000Z",
        },
      });
      const tracker = report.extra_data.blocks[0]?.decoded;
      if (tracker?.kind !== "tracker")
        throw new Error("Expected TrackerDataBlock");
      for (const time of [
        ...tracker.droid_uuid_v1,
        ...tracker.birth_droid_uuid_v1,
      ])
        expect(time).toMatchObject({
          timestamp_100ns: "122192927999999999",
          timestamp_iso8601: "1969-12-31T23:59:59.999Z",
        });
      expect(report.coverage.status).toBe("complete");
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

cliTest("reports a wrong CLSID as a malformed target", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-windows-shortcut-cli-bad-");
  const path = join(root, "broken.lnk");
  await writeFile(path, wrongClsidShortcut());
  const result = await cli.run({
    arguments: ["inspect-windows-shortcut", path, "--json"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "unsupported_target",
    details: {
      operation: "inspect_windows_shortcut",
      path,
      failure_kind: "malformed",
    },
  });
});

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

cliTest(
  "keeps truncated StringData as a partial inventory",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-windows-shortcut-cli-trunc-",
    );
    const path = join(root, "truncated.lnk");
    await writeFile(path, truncatedStringDataShortcut());
    const result = await cli.run({
      arguments: ["inspect-windows-shortcut", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = shortcutContract.outputSchema.parse(
      result.json,
    ).normalized_result;
    expect(report.coverage.status).toBe("partial");
    expect(report.coverage.failing_offset).toEqual(expect.any(Number));
  },
);

cliTest(
  "keeps target_extension unknown through CLI and stdio MCP when higher-precedence paths are unread",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-windows-shortcut-cli-unread-target-",
    );
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");

    const fullLinkInfo = windowsShortcutBytes({
      flags:
        LINK_FLAG.HasLinkTargetIDList |
        LINK_FLAG.HasLinkInfo |
        LINK_FLAG.IsUnicode,
      idList: [{ kind: "file", shortName: "decoy.pdf" }],
      linkInfo: { localBasePath: "C:\\Windows\\System32\\cmd.exe" },
      extraData: [],
      terminalBlock: false,
    });
    const linkInfoOffset = 76 + 2 + fullLinkInfo.readUInt16LE(76);
    const unreadLinkInfo = fullLinkInfo.subarray(0, linkInfoOffset + 4);

    const unicodePrefix = windowsShortcutBytes({
      flags:
        LINK_FLAG.HasLinkTargetIDList |
        LINK_FLAG.HasLinkInfo |
        LINK_FLAG.IsUnicode,
      idList: [{ kind: "file", shortName: "decoy.pdf" }],
      linkInfo: null,
      extraData: [],
      terminalBlock: false,
    });
    const shortUnicodeLinkInfo = Buffer.alloc(0x1c);
    shortUnicodeLinkInfo.writeUInt32LE(0x1c, 0);
    shortUnicodeLinkInfo.writeUInt32LE(0x24, 4);
    shortUnicodeLinkInfo.writeUInt32LE(0x1, 8);
    const truncatedUnicodeHeader = Buffer.concat([
      unicodePrefix,
      shortUnicodeLinkInfo,
      Buffer.alloc(4),
    ]);

    const unreadRelativePath = windowsShortcutBytes({
      flags:
        LINK_FLAG.HasLinkTargetIDList |
        LINK_FLAG.HasRelativePath |
        LINK_FLAG.IsUnicode,
      idList: [{ kind: "file", shortName: "decoy.pdf" }],
      linkInfo: null,
      relativePath: ".\\payload.exe",
      extraData: [],
      terminalBlock: false,
      omitStringBytes: 6,
    });

    for (const [name, bytes] of [
      ["unread-linkinfo.lnk", unreadLinkInfo],
      ["truncated-unicode-linkinfo.lnk", truncatedUnicodeHeader],
      ["unread-relative-path.lnk", unreadRelativePath],
    ] as const) {
      const path = join(root, name);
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
        expect(report.coverage.status).toBe("partial");
        expect(report.id_list?.items[0]).toMatchObject({
          kind: "file_entry",
          short_name: "decoy.pdf",
        });
        expect(report.observations).toContainEqual({
          kind: "target_extension",
          evidence_kind: "derived",
          extension: null,
        });
      }
    }
  },
);

cliTest(
  "preserves LinkInfo namespace semantics through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-shortcut-namespace-cli-");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const unicode of [false, true]) {
      for (const [base, expected] of [
        ["C:\\café", ".exe"],
        ["\\\\?\\C:\\café", null],
      ] as const) {
        const path = join(
          root,
          `${unicode}-${expected === null ? "verbatim" : "win32"}.lnk`,
        );
        const bytes = windowsShortcutBytes({
          unicode,
          idList: null,
          relativePath: "",
          iconLocation: "",
          extraData: [],
          linkInfo: {
            unicode,
            localBasePath: base,
            commonPathSuffix: "app.exe.",
          },
        });
        await writeFile(path, bytes);
        const result = await cli.run({
          arguments: ["inspect-windows-shortcut", path, "--json"],
        });
        expect(result.exitCode, result.stderr).toBe(0);
        const response = await call("inspect_windows_shortcut", { path });
        expect(response.isError, JSON.stringify(response.content)).not.toBe(
          true,
        );
        for (const value of [result.json, response.structuredContent]) {
          const { normalized_result: report } =
            shortcutContract.outputSchema.parse(value);
          expect(report.artifact.sha256).toBe(
            createHash("sha256").update(bytes).digest("hex"),
          );
          expect(
            report.link_info?.local_base_path_unicode ??
              report.link_info?.local_base_path,
          ).toBe(base);
          expect(
            report.link_info?.common_path_suffix_unicode ??
              report.link_info?.common_path_suffix,
          ).toBe("app.exe.");
          expect(report.observations).toContainEqual({
            kind: "target_extension",
            evidence_kind: "derived",
            extension: expected,
          });
        }
        expect((await readFile(path)).equals(bytes)).toBe(true);
      }
    }
  },
);

cliTest(
  "keeps ambiguous drive-prefixed target extensions unknown through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-shortcut-ambiguous-cli-");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    for (const [index, relativePath] of [
      "C:Tools\\app.exe ",
      "C:/Tools/app.exe ",
    ].entries()) {
      const path = join(root, `drive-${index}.lnk`);
      const bytes = windowsShortcutBytes({
        idList: null,
        linkInfo: null,
        relativePath,
        iconLocation: "",
        extraData: [],
      });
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
        expect(report.string_data.relative_path?.value).toBe(relativePath);
        expect(report.observations).toContainEqual({
          kind: "target_extension",
          evidence_kind: "derived",
          extension: null,
        });
      }
    }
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
