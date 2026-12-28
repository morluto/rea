import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createWindowsShortcutService } from "../../../src/composition/binaryDiagnostics/windowsShortcut.js";
import { windowsShortcutSchema } from "../../../src/domain/native/windowsShortcut.js";
import {
  LINK_FLAG,
  TRACKER_MAC,
  uuidV1Bytes,
  windowsShortcutBytes,
} from "../../fixtures/binaryDiagnostics/windowsShortcut.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";

const inspectShortcut = async (path: string) => {
  const service = closedAfterTest(createWindowsShortcutService());
  const result = await service.inspect({ path });
  if (!result.ok) throw result.error;
  return windowsShortcutSchema.parse(result.value.normalized_result);
};

it.each([
  { target: "C:\\Tools\\\x83A.exe", icon: "C:\\Tools\\\x83a.exe" },
  { target: "C:\\Tools\\\x82\x60.exe", icon: "C:\\Tools\\\x82\x81.exe" },
])("preserves opaque ANSI path facts: $target", async ({ target, icon }) => {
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

  const report = await inspectShortcut(path);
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

  expect((await readFile(path)).equals(bytes)).toBe(true);
});

it("preserves unreadable environment target uncertainty", async () => {
  const root = await createTestTempDirectory("rea-shortcut-environment-cli-");
  const iconLocation = "C:\\Tools\\icon.exe";
  for (const { kind, localBasePath, expectedDifference, expectedExtension } of [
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

    const report = await inspectShortcut(path);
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
});

it("preserves pre-epoch shortcut timestamps", async () => {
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

  const report = await inspectShortcut(path);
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
  if (tracker?.kind !== "tracker") throw new Error("Expected TrackerDataBlock");
  for (const time of [...tracker.droid_uuid_v1, ...tracker.birth_droid_uuid_v1])
    expect(time).toMatchObject({
      timestamp_100ns: "122192927999999999",
      timestamp_iso8601: "1969-12-31T23:59:59.999Z",
    });
  expect(report.coverage.status).toBe("complete");
});

it("keeps target_extension unknown when higher-precedence paths are unread", async () => {
  const root = await createTestTempDirectory(
    "rea-windows-shortcut-cli-unread-target-",
  );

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

    const report = await inspectShortcut(path);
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
});

it("preserves LinkInfo namespace semantics", async () => {
  const root = await createTestTempDirectory("rea-shortcut-namespace-cli-");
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

      const report = await inspectShortcut(path);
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

      expect((await readFile(path)).equals(bytes)).toBe(true);
    }
  }
});

it("keeps ambiguous drive-prefixed target extensions unknown", async () => {
  const root = await createTestTempDirectory("rea-shortcut-ambiguous-cli-");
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

    const report = await inspectShortcut(path);
    expect(report.string_data.relative_path?.value).toBe(relativePath);
    expect(report.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension: null,
    });
  }
});
