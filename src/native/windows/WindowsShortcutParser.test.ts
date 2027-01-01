import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  inspectWindowsShortcutInputSchema,
  windowsShortcutSchema,
} from "../../domain/native/windowsShortcut.js";
import {
  ansiShortcut,
  LINK_FLAG,
  networkShareShortcut,
  powershellHiddenIconSpoofShortcut,
  TRACKER_MAC,
  TRACKER_UUID_TIMESTAMP,
  truncatedStringDataShortcut,
  unknownExtraDataShortcut,
  uuidV1Bytes,
  windowsShortcutBytes,
  wrongClsidShortcut,
} from "../../../tests/fixtures/binaryDiagnostics/windowsShortcut.js";
import { parseWindowsShortcut } from "./WindowsShortcutParser.js";
import { WindowsShortcutResourceFailure } from "./WindowsShortcut.errors.js";
import { ParseFailureError } from "../../domain/parseFailure.js";

const input = inspectWindowsShortcutInputSchema.parse({
  path: "/artifacts/shortcut.lnk",
});

const artifact = (bytes: Buffer) => ({
  path: "/artifacts/shortcut.lnk",
  sha256: createHash("sha256").update(bytes).digest("hex"),
  bytes: bytes.length,
});

const parse = (bytes: Buffer, overrides: Partial<typeof input> = {}) =>
  parseWindowsShortcut(bytes, artifact(bytes), { ...input, ...overrides });

it("reads a PowerShell hidden-window shortcut with a spoofed icon", async () => {
  const bytes = powershellHiddenIconSpoofShortcut();
  const report = await parse(bytes);
  expect(windowsShortcutSchema.safeParse(report).success).toBe(true);
  expect(report.header.show_command).toEqual({
    raw: 7,
    decoded: "minimized",
  });
  expect(report.header.creation_time.iso8601).toBe("2024-01-15T12:00:00.000Z");
  expect(report.string_data.arguments?.value).toContain("-WindowStyle Hidden");
  expect(report.string_data.icon_location?.value).toBe(
    "C:\\Windows\\System32\\shell32.dll",
  );
  expect(report.link_info?.local_base_path_unicode).toContain("powershell.exe");
  expect(report.id_list?.items.some((item) => item.kind === "volume")).toBe(
    true,
  );
  expect(report.id_list?.items.some((item) => item.kind === "file_entry")).toBe(
    true,
  );
  expect(report.observations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "arguments_present",
        evidence_kind: "derived",
        value: true,
      }),
      expect.objectContaining({
        kind: "show_command_minimized",
        evidence_kind: "derived",
        value: true,
      }),
      expect.objectContaining({
        kind: "icon_location_differs_from_target",
        evidence_kind: "derived",
        value: true,
      }),
      expect.objectContaining({
        kind: "target_extension",
        evidence_kind: "derived",
        extension: ".exe",
      }),
    ]),
  );
  expect(report.coverage.status).toBe("complete");
});

it.each([false, true])(
  "reads network-share LinkInfo names with Unicode %s",
  async (unicode) => {
    const report = await parse(
      unicode
        ? networkShareShortcut()
        : windowsShortcutBytes({
            flags: LINK_FLAG.HasLinkInfo,
            unicode: false,
            idList: null,
            linkInfo: { netName: "\\\\fileserver\\docs", deviceName: "Z:" },
            extraData: [],
          }),
    );
    expect(report.link_info?.common_network_relative_link).toMatchObject({
      net_name: "\\\\fileserver\\docs",
      device_name: "Z:",
      net_name_unicode: unicode ? "\\\\fileserver\\docs" : null,
      device_name_unicode: unicode ? "Z:" : null,
    });
    expect(report.coverage.status).toBe("complete");
    expect(report.issues).toEqual([]);
  },
);

it("reports the network provider type only when ValidNetType is set", async () => {
  const build = (networkFlags: number) =>
    windowsShortcutBytes({
      flags: LINK_FLAG.HasLinkInfo | LINK_FLAG.IsUnicode,
      linkInfo: {
        netName: "\\\\fileserver\\docs",
        deviceName: "Z:",
        networkProviderType: 0x00020000,
        networkFlags,
        commonPathSuffix: "report.docx",
      },
      extraData: [],
    });
  const valid = await parse(build(0x3));
  expect(valid.link_info?.common_network_relative_link).toMatchObject({
    network_provider_type: 0x00020000,
  });
  const ignored = await parse(build(0x1));
  expect(ignored.link_info?.common_network_relative_link).toMatchObject({
    network_provider_type: null,
  });
});

it("ignores device names when ValidDevice is clear", async () => {
  const bytes = windowsShortcutBytes({
    flags: LINK_FLAG.HasLinkInfo | LINK_FLAG.IsUnicode,
    linkInfo: {
      netName: "\\\\fileserver\\docs",
      deviceName: "Z:",
      networkFlags: 0x2,
      commonPathSuffix: "report.docx",
    },
    extraData: [],
  });
  const block =
    bytes.indexOf(Buffer.from("\\\\fileserver\\docs\0", "latin1")) - 0x1c;
  bytes.writeUInt32LE(0xffff, block + 12);
  bytes.writeUInt32LE(0xffff, block + 24);
  const report = await parse(bytes);
  expect(report.link_info?.common_network_relative_link).toMatchObject({
    net_name: "\\\\fileserver\\docs",
    device_name: null,
    device_name_unicode: null,
    network_provider_type: 0x00020000,
  });
  expect(report.issues).toEqual([]);
  expect(report.coverage.status).toBe("complete");
});

it("retains ANSI network names with partial coverage when declared Unicode offsets are truncated", async () => {
  const bytes = windowsShortcutBytes({
    flags: LINK_FLAG.HasLinkInfo,
    idList: null,
    linkInfo: { netName: "\\\\server\\share", networkFlags: 0x2 },
    extraData: [],
  });
  const network = 76 + bytes.readUInt32LE(76 + 20);
  bytes.writeUInt32LE(24, network);
  bytes.writeUInt32LE(21, network + 8);
  bytes[network + 21] = 0x78;
  bytes[network + 22] = 0;
  const report = await parse(bytes);
  expect(report.link_info?.common_network_relative_link).toMatchObject({
    net_name: "x",
    net_name_unicode: null,
  });
  expect(report.artifact).toEqual(artifact(bytes));
  expect(report.coverage).toMatchObject({
    status: "partial",
    failing_offset: network + 20,
  });
  expect(report.coverage.reason).not.toBeNull();
  expect(report.issues).toEqual([
    {
      code: "truncated",
      offset: network + 20,
      message:
        "CommonNetworkRelativeLink ends before its declared Unicode offsets",
    },
  ]);
  expect(report.link_info?.common_path_suffix).toBe("");
  expect(report.extra_data.terminal_offset).not.toBeNull();
  expect(windowsShortcutSchema.safeParse(report).success).toBe(true);
});

it("derives Tracker version-1 MAC and timestamp facts", async () => {
  const report = await parse(
    windowsShortcutBytes({ extraData: [{ kind: "tracker" }] }),
  );
  const tracker = report.extra_data.blocks.find(
    (block) => block.decoded.kind === "tracker",
  );
  expect(tracker?.decoded.kind).toBe("tracker");
  if (tracker?.decoded.kind !== "tracker")
    throw new Error("Expected a TrackerDataBlock");
  expect(tracker.decoded.machine_id).toBe("WORKSTATION");
  const derived = tracker.decoded.droid_uuid_v1[1];
  expect(derived).toMatchObject({
    evidence_kind: "derived",
    version: 1,
    mac: [...TRACKER_MAC]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(":"),
  });
  expect(derived?.timestamp_iso8601).toEqual(expect.stringMatching(/Z$/u));
  expect(report.coverage.status).toBe("complete");
});

it("does not present a random UUID node as a MAC address", async () => {
  const uuid = (firstNodeByte: number) =>
    uuidV1Bytes(
      TRACKER_UUID_TIMESTAMP,
      1,
      Buffer.from([firstNodeByte, 0x22, 0x33, 0x44, 0x55, 0x66]),
    );
  const report = await parse(
    windowsShortcutBytes({
      extraData: [{ kind: "tracker", droid: [uuid(0x9a), uuid(0x9b)] }],
    }),
  );
  const tracker = report.extra_data.blocks.find(
    (block) => block.decoded.kind === "tracker",
  );
  if (tracker?.decoded.kind !== "tracker")
    throw new Error("Expected a TrackerDataBlock");
  const [unicast, random] = tracker.decoded.droid_uuid_v1;
  expect(unicast?.mac).toBe("9a:22:33:44:55:66");
  expect(random).toEqual({ ...unicast, mac: null });
  expect(tracker.decoded.droid[1]).toMatch(/9b2233445566/iu);
  expect(windowsShortcutSchema.safeParse(report).success).toBe(true);
});

it("does not derive Tracker facts from non-RFC 4122 variant GUIDs", async () => {
  const ncsVariant = uuidV1Bytes(TRACKER_UUID_TIMESTAMP, 2, TRACKER_MAC);
  ncsVariant[8] = 0x00;
  const valid = uuidV1Bytes(TRACKER_UUID_TIMESTAMP, 1, TRACKER_MAC);
  const report = await parse(
    windowsShortcutBytes({
      extraData: [{ kind: "tracker", droid: [valid, ncsVariant] }],
    }),
  );
  const tracker = report.extra_data.blocks.find(
    (block) => block.decoded.kind === "tracker",
  );
  if (tracker?.decoded.kind !== "tracker")
    throw new Error("Expected a TrackerDataBlock");
  expect(tracker.decoded.droid_uuid_v1[0]).not.toBeNull();
  expect(tracker.decoded.droid_uuid_v1[1]).toBeNull();
  expect(tracker.decoded.droid[1]).toEqual(expect.any(String));
});

it.each([
  { length: 0, version: 0 },
  { length: 0x58, version: 1 },
])(
  "keeps a Tracker block with Length $length and Version $version as raw data",
  async ({ length, version }) => {
    const report = await parse(
      windowsShortcutBytes({
        extraData: [{ kind: "tracker", length, version }],
      }),
    );
    const tracker = report.extra_data.blocks.find(
      (block) => block.signature === 0xa0000003,
    );
    expect(tracker?.decoded.kind).toBe("raw");
    expect(
      report.issues.some((issue) => issue.code === "malformed_structure"),
    ).toBe(true);
    expect(report.coverage.status).toBe("partial");
    expect(windowsShortcutSchema.safeParse(report).success).toBe(true);
  },
);

it("keeps icon comparison unknown when the Unicode network target points into its header", async () => {
  const bytes = windowsShortcutBytes({
    idList: null,
    linkInfo: {
      netName: "\\\\server\\other",
      unicode: true,
      networkUnicode: true,
    },
    iconLocation: "\\\\server\\target",
    extraData: [],
  });
  const network = 76 + bytes.readUInt32LE(76 + 20);
  bytes.writeUInt32LE(4, network + 20);
  const report = await parse(bytes);
  const icon = report.observations.find(
    ({ kind }) => kind === "icon_location_differs_from_target",
  );
  expect(report.coverage.status).toBe("partial");
  expect(icon).toMatchObject({ value: null });
  expect(
    report.observations.find(({ kind }) => kind === "target_extension"),
  ).toMatchObject({ extension: null });
});

it.each([
  { unicode: false, independent: false, expected: null },
  { unicode: true, independent: false, expected: null },
  { unicode: false, independent: true, expected: false },
  { unicode: true, independent: true, expected: false },
] as const)(
  "does not match a bare base when its suffix is unreadable (Unicode $unicode, independent $independent)",
  async ({ unicode, independent, expected }) => {
    const bytes = windowsShortcutBytes({
      idList: null,
      linkInfo: {
        localBasePath: "C:\\Apps",
        commonPathSuffix: "run.exe",
        unicode,
      },
      iconLocation: "C:\\Apps",
      ...(independent ? { relativePath: "C:\\Apps" } : {}),
      extraData: [],
    });
    bytes.writeUInt32LE(4, 76 + 24);
    if (unicode) bytes.writeUInt32LE(4, 76 + 32);
    const report = await parse(bytes);
    expect(report.coverage.status).toBe("partial");
    expect(
      report.observations.find(
        ({ kind }) => kind === "icon_location_differs_from_target",
      ),
    ).toMatchObject({ value: expected });
  },
);

it("retains an independent network match when the local target is unreadable", async () => {
  const bytes = windowsShortcutBytes({
    idList: null,
    linkInfo: {
      localBasePath: "C:\\Apps",
      netName: "\\\\server\\share",
      unicode: true,
      networkUnicode: true,
    },
    iconLocation: "\\\\server\\share",
    extraData: [],
  });
  bytes.writeUInt32LE(4, 76 + 28);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("partial");
  expect(
    report.observations.find(
      ({ kind }) => kind === "icon_location_differs_from_target",
    ),
  ).toMatchObject({ value: false });
});

it("does not match an ANSI fallback when the preferred Unicode target is unreadable", async () => {
  const bytes = windowsShortcutBytes({
    idList: null,
    linkInfo: { localBasePath: "C:\\Apps\\same.exe", unicode: true },
    iconLocation: "C:\\Apps\\same.exe",
    extraData: [],
  });
  bytes.writeUInt32LE(4, 76 + 28);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("partial");
  expect(
    report.observations.find(
      ({ kind }) => kind === "icon_location_differs_from_target",
    ),
  ).toMatchObject({ value: null });
});

it("does not match an ANSI network fallback when its Unicode target is unreadable", async () => {
  const bytes = windowsShortcutBytes({
    idList: null,
    linkInfo: {
      netName: "\\\\server\\share",
      unicode: true,
      networkUnicode: true,
    },
    iconLocation: "\\\\server\\share",
    extraData: [],
  });
  const network = 76 + bytes.readUInt32LE(76 + 20);
  bytes.writeUInt32LE(4, network + 20);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("partial");
  expect(
    report.observations.find(
      ({ kind }) => kind === "icon_location_differs_from_target",
    ),
  ).toMatchObject({ value: null });
});

it("retains a known target match alongside an unreadable network target", async () => {
  const bytes = windowsShortcutBytes({
    idList: null,
    linkInfo: {
      netName: "\\\\server\\other",
      unicode: true,
      networkUnicode: true,
    },
    relativePath: "C:\\Apps\\same.exe",
    iconLocation: "C:\\Apps\\same.exe",
    extraData: [],
  });
  const network = 76 + bytes.readUInt32LE(76 + 20);
  bytes.writeUInt32LE(4, network + 20);
  const report = await parse(bytes);
  expect(
    report.observations.find(
      ({ kind }) => kind === "icon_location_differs_from_target",
    ),
  ).toMatchObject({ value: false });
});

it("keeps a valid Unicode local target when only its ANSI offset is malformed", async () => {
  const bytes = windowsShortcutBytes({
    idList: null,
    linkInfo: { localBasePath: "C:\\Apps\\safe.exe", unicode: true },
    iconLocation: "C:\\Apps\\other.exe",
    extraData: [],
  });
  bytes.writeUInt32LE(4, 76 + 16);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("partial");
  expect(report.link_info?.local_base_path_unicode).toBe("C:\\Apps\\safe.exe");
  expect(
    report.observations.find(
      ({ kind }) => kind === "icon_location_differs_from_target",
    ),
  ).toMatchObject({ value: true });
  expect(
    report.observations.find(({ kind }) => kind === "target_extension"),
  ).toMatchObject({ extension: ".exe" });
});

it.each([28, 32] as const)(
  "keeps icon comparison unknown for an unreadable LinkInfo path field at %s",
  async (field) => {
    const bytes = windowsShortcutBytes({
      idList: null,
      linkInfo: { localBasePath: "C:\\Apps\\safe.exe", unicode: true },
      iconLocation: "C:\\Apps\\other.exe",
      extraData: [],
    });
    const valid = await parse(bytes);
    expect(
      valid.observations.find(
        ({ kind }) => kind === "icon_location_differs_from_target",
      ),
    ).toMatchObject({ value: true });
    bytes.writeUInt32LE(4, 76 + field);
    const report = await parse(bytes);
    expect(report.coverage.status).toBe("partial");
    expect(
      report.observations.find(
        ({ kind }) => kind === "icon_location_differs_from_target",
      ),
    ).toMatchObject({ value: null });
    expect(
      report.observations.find(({ kind }) => kind === "target_extension"),
    ).toMatchObject({ extension: null });
  },
);

it("reads ANSI StringData when IsUnicode is unset", async () => {
  const report = await parse(ansiShortcut());
  expect(report.string_data.name?.encoding).toBe("ansi");
  expect(report.header.link_flags.decoded).not.toContain("IsUnicode");
  expect(report.coverage.status).toBe("complete");
});

it("reports truncated StringData as partial coverage with a failing offset", async () => {
  const report = await parse(truncatedStringDataShortcut());
  expect(report.coverage.status).toBe("partial");
  expect(report.coverage.failing_offset).toEqual(expect.any(Number));
  expect(report.issues.some((issue) => issue.code === "truncated")).toBe(true);
  expect(windowsShortcutSchema.safeParse(report).success).toBe(true);
});

it.each([
  [12, "truncated"],
  [16, "malformed_structure"],
  [20, "truncated"],
  [24, "malformed_structure"],
  [28, "malformed_structure"],
  [32, "malformed_structure"],
] as const)(
  "points an out-of-range LinkInfo offset at its field at byte %i",
  async (field, code) => {
    const bytes = windowsShortcutBytes({
      idList: null,
      linkInfo: {
        localBasePath: "C:\\target.exe",
        netName: "\\\\server\\share",
      },
    });
    bytes.writeUInt32LE(0xffffffff, 76 + field);
    const report = await parse(bytes);
    expect(report.coverage.status).toBe("partial");
    expect(report.coverage.failing_offset).toBe(76 + field);
    expect(report.issues).toContainEqual(
      expect.objectContaining({ code, offset: 76 + field }),
    );
    expect(report.issues.every((issue) => issue.offset < bytes.length)).toBe(
      true,
    );
    expect(windowsShortcutSchema.safeParse(report).success).toBe(true);
  },
);

it("lists an unknown ExtraData signature instead of dropping it", async () => {
  const report = await parse(unknownExtraDataShortcut());
  expect(report.extra_data.blocks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        signature: 0xa0ffffff,
        signature_name: null,
        decoded: expect.objectContaining({ kind: "raw" }),
      }),
    ]),
  );
  expect(report.coverage.status).toBe("complete");
});

it("rejects a Shell Link whose CLSID is not the documented value", async () => {
  await expect(parse(wrongClsidShortcut())).rejects.toBeInstanceOf(
    ParseFailureError,
  );
});

it("rejects a HeaderSize other than 0x4C", async () => {
  await expect(
    parse(windowsShortcutBytes({ headerSize: 0x50, extraData: [] })),
  ).rejects.toMatchObject({
    failure: {
      kind: "malformed",
      format: "windows-shortcut",
      offset: 0,
      field: "HeaderSize",
    },
  });
});

it.each([20, 40, 75])(
  "reports a ShellLinkHeader cut short at %i bytes as truncated",
  async (length) => {
    const bytes = windowsShortcutBytes({ extraData: [] }).subarray(0, length);
    await expect(parse(bytes)).rejects.toMatchObject({
      failure: {
        kind: "truncated",
        format: "windows-shortcut",
        offset: 0,
        field: "header",
        extent: { availableBytes: length, requiredBytes: 76 },
      },
    });
  },
);

it.each(Array.from({ length: 19 }, (_, index) => index + 1))(
  "reports a file cut to %i bytes inside the HeaderSize and CLSID signature as truncated",
  async (length) => {
    const bytes = windowsShortcutBytes({ extraData: [] }).subarray(0, length);
    await expect(parse(bytes)).rejects.toMatchObject({
      failure: {
        kind: "truncated",
        format: "windows-shortcut",
        detail: `ShellLinkHeader needs 76 bytes; the file holds ${String(length)}`,
        offset: 0,
        field: "header",
        extent: { availableBytes: length, requiredBytes: 76 },
      },
    });
  },
);

it("keeps a short file that leaves the HeaderSize and CLSID signature malformed", async () => {
  const wrongClsid = windowsShortcutBytes({ extraData: [] }).subarray(0, 20);
  wrongClsid.writeUInt8(wrongClsid.readUInt8(19) ^ 0xff, 19);
  for (const bytes of [wrongClsid, Buffer.from([0x4c, 0, 0, 1])])
    await expect(parse(bytes)).rejects.toMatchObject({
      failure: {
        kind: "malformed",
        format: "windows-shortcut",
        detail: `File is ${String(bytes.length)} bytes, below the 76-byte ShellLinkHeader`,
      },
    });
});

it("keeps a short file whose HeaderSize or CLSID is wrong malformed", async () => {
  await expect(
    parse(
      windowsShortcutBytes({ headerSize: 0x50, extraData: [] }).subarray(0, 40),
    ),
  ).rejects.toMatchObject({
    failure: { kind: "malformed", format: "windows-shortcut" },
  });
  await expect(
    parse(wrongClsidShortcut().subarray(0, 40)),
  ).rejects.toMatchObject({
    failure: { kind: "malformed", format: "windows-shortcut" },
  });
});

it.each([
  [0xa0000001, null, null],
  [0xa0000007, true, ".dll"],
] as const)(
  "uses an admitted ExtraData signature to retain target uncertainty (%s)",
  async (signature, difference, extension) => {
    const prefix = withLinkFlags(
      windowsShortcutBytes({
        idList: null,
        linkInfo: { localBasePath: "C:\\Tools\\ordinary.dll" },
        iconLocation: "C:\\Tools\\intended.exe",
        extraData: [],
        terminalBlock: false,
      }),
      LINK_FLAG.HasExpIcon,
    );
    const header = Buffer.alloc(8);
    header.writeUInt32LE(0x314);
    header.writeUInt32LE(signature, 4);
    const report = await parse(Buffer.concat([prefix, header]));
    expect(report.coverage).toMatchObject({
      status: "partial",
      failing_offset: prefix.length,
    });
    expect(report.extra_data.blocks).toEqual([]);
    expect(report.issues).toMatchObject([
      { code: "block_size_overrun", offset: prefix.length },
    ]);
    expect(iconDifference(report)).toBe(difference);
    expect(report.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension,
    });
  },
);

const withLinkFlags = (bytes: Buffer, added: number): Buffer => {
  const flagged = Buffer.from(bytes);
  flagged.writeUInt32LE((flagged.readUInt32LE(0x14) | added) >>> 0, 0x14);
  return flagged;
};

const missingBlockIssues = (report: { issues: readonly { code: string }[] }) =>
  report.issues.filter((issue) => issue.code === "missing_extra_data_block");

it.each([
  ["terminal", "intended.exe", true, ".dll", "missing_extra_data_block"],
  ["end of file", "intended.exe", null, null, "truncated"],
  ["block overrun", "intended.exe", null, null, "block_size_overrun"],
  ["block overrun", "ordinary.dll", false, null, "block_size_overrun"],
] as const)(
  "uses %s coverage with a declared environment target and icon %s",
  async (ending, icon, difference, extension, issueCode) => {
    const prefix = withLinkFlags(
      windowsShortcutBytes({
        idList: null,
        linkInfo: { localBasePath: "C:\\Tools\\ordinary.dll" },
        iconLocation: `C:\\Tools\\${icon}`,
        extraData: [],
        terminalBlock: false,
      }),
      LINK_FLAG.HasExpString | LINK_FLAG.HasExpIcon,
    );
    const trailer =
      ending === "terminal"
        ? Buffer.alloc(4)
        : ending === "block overrun"
          ? Buffer.from("40000000070000a0", "hex")
          : Buffer.alloc(0);
    const report = await parse(Buffer.concat([prefix, trailer]));
    expect(report.coverage).toMatchObject({
      status: "partial",
      failing_offset: prefix.length,
    });
    expect(report.extra_data.terminal_offset).toBe(
      ending === "terminal" ? prefix.length : null,
    );
    expect(report.issues[0]).toMatchObject({
      code: issueCode,
      offset: prefix.length,
    });
    expect(missingBlockIssues(report)).toMatchObject(
      ending === "terminal"
        ? [
            {
              message:
                "HasExpString is set and EnvironmentVariableDataBlock is absent",
            },
            {
              message:
                "HasExpIcon is set and IconEnvironmentDataBlock is absent",
            },
          ]
        : [],
    );
    expect(iconDifference(report)).toBe(difference);
    expect(report.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension,
    });
  },
);

it("keeps an expected block unknown when StringData stops before ExtraData", async () => {
  const report = await parse(
    withLinkFlags(truncatedStringDataShortcut(), LINK_FLAG.HasExpString),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.extra_data.terminal_offset).toBeNull();
  expect(missingBlockIssues(report)).toEqual([]);
});

it("treats any TerminalSize below 4 as the ExtraData terminal", async () => {
  const base = windowsShortcutBytes({ extraData: [], terminalBlock: false });
  for (const size of [1, 2, 3]) {
    const report = await parse(
      Buffer.concat([base, Buffer.from([size, 0x00, 0x00, 0x00])]),
    );
    expect(report.extra_data.terminal_offset).toBe(base.length);
    expect(report.coverage.status).toBe("complete");
  }
});

it("reports bytes appended after the ExtraData TerminalBlock", async () => {
  const link = powershellHiddenIconSpoofShortcut();
  const report = await parse(
    Buffer.concat([link, Buffer.from("PK\x03\x04appended", "latin1")]),
  );
  expect(report.extra_data.terminal_offset).toBe(link.length - 4);
  expect(report.coverage).toMatchObject({
    status: "partial",
    failing_offset: link.length,
  });
  expect(report.issues).toEqual([
    {
      code: "malformed_structure",
      offset: link.length,
      message:
        "12 byte(s) follow the ExtraData TerminalBlock and are not part of the Shell Link",
    },
  ]);
});

it.each([
  ["an undeclared block before the terminal", 0, true, "complete"],
  ["a declared block before EOF", LINK_FLAG.HasExpString, false, "partial"],
] as const)(
  "derives target facts from %s",
  async (_, declarations, terminalBlock, status) => {
    const target = "C:\\Tools\\app.exe";
    const report = await parse(
      windowsShortcutBytes({
        flags: LINK_FLAG.IsUnicode | LINK_FLAG.HasIconLocation | declarations,
        terminalBlock,
        iconLocation: target,
        extraData: [{ kind: "environment", ansi: target, unicode: target }],
      }),
    );
    expect(report.coverage.status).toBe(status);
    expect(iconDifference(report)).toBe(false);
    expect(report.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension: ".exe",
    });
  },
);

it("reports an odd Unicode StringData remainder", async () => {
  const header = windowsShortcutBytes({
    flags: 0x84,
    idList: null,
    linkInfo: null,
    extraData: [],
    terminalBlock: false,
    name: "A",
  });
  const truncated = header.subarray(0, header.length - 1);
  const report = await parse(truncated);
  expect(report.coverage.status).toBe("partial");
  expect(
    report.issues.some(
      (issue) =>
        issue.code === "odd_unicode_length" || issue.code === "truncated",
    ),
  ).toBe(true);
});

it("fails closed when the IDList item budget is exhausted", async () => {
  await expect(
    parse(powershellHiddenIconSpoofShortcut(), { max_id_list_items: 1 }),
  ).rejects.toBeInstanceOf(WindowsShortcutResourceFailure);
});

it("keeps unknown IDList items as raw hashed blobs", async () => {
  const report = await parse(
    windowsShortcutBytes({
      idList: [{ kind: "raw", data: Buffer.from([0x99, 0x01, 0x02, 0x03]) }],
      extraData: [],
    }),
  );
  expect(report.id_list?.items).toEqual([
    expect.objectContaining({
      kind: "raw",
      type_byte: 0x99,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    }),
  ]);
});

it("decodes UTF-16LE names on Unicode file-entry items", async () => {
  const header = Buffer.alloc(12);
  header[0] = 0x36;
  const name = Buffer.from("report.exe\0", "utf16le");
  const report = await parse(
    windowsShortcutBytes({
      idList: [{ kind: "raw", data: Buffer.concat([header, name]) }],
      extraData: [],
    }),
  );
  expect(report.id_list?.items).toEqual([
    expect.objectContaining({
      kind: "file_entry",
      type_byte: 0x36,
      entry_class: "file",
      short_name: "report.exe",
    }),
  ]);
  expect(report.observations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "target_extension",
        extension: ".exe",
      }),
    ]),
  );
});

it.each([
  { version: 3, shortName: "REPORT~1.HTM", longName: "report 2026.html" },
  { version: 7, shortName: "INVOIC~1.DOC", longName: "invoice final.docx" },
  { version: 8, shortName: "FORMAT~1.PS1", longName: "format.ps1xml" },
  { version: 9, shortName: "9DEC~1.HTM", longName: "отчёт.html" },
] as const)(
  "derives the extension from the long name in a version $version file entry",
  async ({ version, shortName, longName }) => {
    const report = await parse(
      windowsShortcutBytes({
        flags: LINK_FLAG.HasLinkTargetIDList | LINK_FLAG.IsUnicode,
        idList: [
          { kind: "file", shortName, longName, extensionVersion: version },
        ],
        extraData: [],
      }),
    );
    expect(report.id_list?.items).toEqual([
      expect.objectContaining({
        kind: "file_entry",
        short_name: shortName,
        long_name: longName,
      }),
    ]);
    expect(report.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension: longName.slice(longName.lastIndexOf(".")),
    });
    expect(report.coverage.status).toBe("complete");
    expect(windowsShortcutSchema.safeParse(report).success).toBe(true);
  },
);

it("finds the long name after another extension block", async () => {
  const leadingExtension = Buffer.alloc(10);
  leadingExtension.writeUInt16LE(10, 0);
  leadingExtension.writeUInt32LE(0xbeef0003, 4);
  const report = await parse(
    windowsShortcutBytes({
      idList: [
        {
          kind: "file",
          shortName: "REPORT~1.HTM",
          longName: "report.html",
          leadingExtension,
        },
      ],
    }),
  );
  expect(report.id_list?.items[0]).toMatchObject({ long_name: "report.html" });
});

it.each([
  {
    label: "a zero first-extension offset",
    damage: (bytes: Buffer, _block: number, end: number) =>
      bytes.writeUInt16LE(0, end - 2),
  },
  {
    label: "a block size past the item",
    damage: (bytes: Buffer, block: number) =>
      bytes.writeUInt16LE(0xffff, block),
  },
  {
    label: "a zero block size",
    damage: (bytes: Buffer, block: number) => bytes.writeUInt16LE(0, block),
  },
  {
    label: "a version without a long name",
    damage: (bytes: Buffer, block: number) => bytes.writeUInt16LE(2, block + 2),
  },
  {
    label: "another signature",
    damage: (bytes: Buffer, block: number) =>
      bytes.writeUInt32LE(0xbeef0005, block + 4),
  },
  {
    label: "a name offset inside the block header",
    damage: (bytes: Buffer, block: number) =>
      bytes.writeUInt16LE(4, block + 16),
  },
  {
    label: "a name offset inside a version 9 block header",
    damage: (bytes: Buffer, block: number) => {
      bytes.write(".exe\0", block + 20, "utf16le");
      bytes.writeUInt16LE(20, block + 16);
    },
  },
  {
    label: "a name offset past the block",
    damage: (bytes: Buffer, block: number) =>
      bytes.writeUInt16LE(0xfff0, block + 16),
  },
  {
    label: "a name without a terminator",
    damage: (bytes: Buffer, block: number, end: number) =>
      bytes.fill(0x41, block + 46, end - 2),
  },
])("keeps only the short name with $label", async ({ damage }) => {
  const bytes = windowsShortcutBytes({
    flags: LINK_FLAG.HasLinkTargetIDList | LINK_FLAG.IsUnicode,
    idList: [
      { kind: "file", shortName: "REPORT~1.HTM", longName: "report.html" },
    ],
    extraData: [],
  });
  const item = 78;
  const end = item + bytes.readUInt16LE(item);
  damage(bytes, item + bytes.readUInt16LE(end - 2), end);
  const report = await parse(bytes);
  expect(report.id_list?.items[0]).toMatchObject({
    kind: "file_entry",
    short_name: "REPORT~1.HTM",
  });
  expect(report.id_list?.items[0]).not.toHaveProperty("long_name");
});

it.each([3, 7, 8, 9] as const)(
  "keeps a localized name out of the long name in a version %i file entry",
  async (extensionVersion) => {
    const longName = "report.html";
    const bytes = windowsShortcutBytes({
      flags: LINK_FLAG.HasLinkTargetIDList | LINK_FLAG.IsUnicode,
      idList: [
        {
          kind: "file",
          shortName: "REPORT~1.HTM",
          longName,
          localizedName: "display.txt",
          extensionVersion,
        },
      ],
      extraData: [],
    });
    const intact = await parse(bytes);
    expect(intact.id_list?.items[0]).toMatchObject({ long_name: longName });

    const stored = Buffer.from(longName, "utf16le");
    bytes.writeUInt16LE(0x41, bytes.indexOf(stored) + stored.length);
    const damaged = await parse(bytes);
    expect(damaged.id_list?.items[0]).not.toHaveProperty("long_name");
    expect(damaged.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension: ".htm",
    });
  },
);

it("keeps counted StringData bytes after an embedded NUL", async () => {
  const report = await parse(windowsShortcutBytes({ arguments: "a\0-hidden" }));
  expect(report.string_data.arguments?.value).toBe("a\0-hidden");
  expect(report.observations).toContainEqual({
    kind: "argument_length",
    evidence_kind: "derived",
    characters: 9,
  });
});

it("reports argument presence as unknown when HasArguments data is unreadable", async () => {
  const report = await parse(
    windowsShortcutBytes({
      iconLocation: "",
      extraData: [],
      terminalBlock: false,
      omitStringBytes: 10,
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.string_data.arguments).toBeNull();
  expect(report.observations).toContainEqual({
    kind: "arguments_present",
    evidence_kind: "derived",
    value: null,
  });
  expect(windowsShortcutSchema.safeParse(report).success).toBe(true);
});

it("derives the target extension from the joined base path and suffix", async () => {
  const report = await parse(
    windowsShortcutBytes({
      linkInfo: { localBasePath: "C:\\x", commonPathSuffix: "app.exe" },
      relativePath: "",
      idList: null,
    }),
  );
  expect(report.observations).toContainEqual({
    kind: "target_extension",
    evidence_kind: "derived",
    extension: ".exe",
  });
});

it("reads a Unicode volume label without inventing an ANSI label", async () => {
  const report = await parse(
    windowsShortcutBytes({ linkInfo: { label: "OS" } }),
  );
  expect(report.link_info?.volume).toMatchObject({
    label: null,
    label_unicode: "OS",
  });
  expect(report.issues).toEqual([]);
});

it("does not read a Unicode label offset past an ANSI label offset", async () => {
  const report = await parse(
    windowsShortcutBytes({
      unicode: false,
      linkInfo: {
        label: "DATA",
        volumeLabelGap: Buffer.from([0x18, 0, 0, 0, 0, 0, 0, 0]),
      },
    }),
  );
  expect(report.link_info?.volume).toMatchObject({
    label: "DATA",
    label_unicode: null,
  });
  expect(report.issues).toEqual([]);
});

it("reports a VolumeID that selects a Unicode label it cannot hold", async () => {
  const bytes = windowsShortcutBytes({
    idList: null,
    linkInfo: { label: "OS" },
  });
  const linkInfo = 76;
  const volume = linkInfo + bytes.readUInt32LE(linkInfo + 12);
  bytes.writeUInt32LE(16, volume);
  const report = await parse(bytes);
  expect(report.link_info?.volume).toMatchObject({
    label: null,
    label_unicode: null,
  });
  expect(report.issues).toContainEqual(
    expect.objectContaining({ code: "truncated", offset: volume + 16 }),
  );
});

it.each([
  { kind: "environment" },
  { kind: "icon_environment" },
  { kind: "tracker" },
  { kind: "console_fe" },
  { kind: "special_folder" },
  { kind: "known_folder" },
] as const)(
  "keeps oversized $kind ExtraData raw and reads the next block",
  async (entry) => {
    const valid = windowsShortcutBytes({
      extraData: [entry, { kind: "unknown", signature: 0xa00000fe }],
    });
    const control = await parse(valid);
    expect(control.coverage.status).toBe("complete");
    const [first, next] = control.extra_data.blocks;
    if (first === undefined || next === undefined)
      throw new Error("Expected two blocks");
    const tail = Buffer.from([0xab, 0xcd]);
    const bytes = Buffer.concat([
      valid.subarray(0, next.offset),
      tail,
      valid.subarray(next.offset),
    ]);
    bytes.writeUInt32LE(first.size + tail.length, first.offset);

    const report = await parse(bytes);
    expect(report.coverage).toMatchObject({
      status: "partial",
      failing_offset: first.offset,
    });
    expect(report.issues).toEqual([
      expect.objectContaining({
        code: "malformed_structure",
        offset: first.offset,
      }),
    ]);
    const payload = bytes.subarray(first.offset + 8, next.offset + tail.length);
    expect(report.extra_data.blocks).toEqual([
      {
        ...first,
        size: first.size + tail.length,
        decoded: {
          kind: "raw",
          bytes: payload.length,
          sha256: createHash("sha256").update(payload).digest("hex"),
        },
      },
      { ...next, offset: next.offset + tail.length },
    ]);
  },
);

it.each([
  { field: 16, key: "local_base_path" },
  { field: 24, key: "common_path_suffix" },
  { field: 28, key: "local_base_path_unicode" },
  { field: 32, key: "common_path_suffix_unicode" },
] as const)(
  "reports LinkInfo strings that point into their header ($key)",
  async ({ field, key }) => {
    const bytes = windowsShortcutBytes({
      idList: null,
      linkInfo: { localBasePath: "C:\\Apps\\safe.exe", commonPathSuffix: "" },
      extraData: [],
    });
    const control = await parse(bytes);
    expect(control.coverage.status).toBe("complete");
    bytes.writeUInt32LE(4, 76 + field);
    const report = await parse(bytes);
    expect(report.coverage).toMatchObject({
      status: "partial",
      failing_offset: 76 + field,
    });
    expect(report.link_info?.[key]).toBeNull();
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "malformed_structure",
        offset: 76 + field,
      }),
    );
    expect(report.extra_data.terminal_offset).toBe(
      control.extra_data.terminal_offset,
    );
  },
);

it.each([
  { field: 16, key: "local_base_path" },
  { field: 24, key: "common_path_suffix" },
] as const)(
  "treats a $key inside the mandatory header as unreadable when HeaderSize is below 0x1C",
  async ({ field, key }) => {
    const bytes = windowsShortcutBytes({
      idList: null,
      linkInfo: { localBasePath: "C:\\Apps\\safe.exe", commonPathSuffix: "" },
      iconLocation: "C:\\Apps\\other.exe",
      extraData: [],
    });
    const link = 76;
    bytes.writeUInt32LE(0x10, link + 4);
    bytes.writeUInt32LE(0x14, link + field);
    bytes.write("C:\\x", link + 0x14, "latin1");
    if (field !== 24) bytes.writeUInt32LE(0, link + 24);
    const report = await parse(bytes);
    expect(report.link_info?.header_size).toBe(0x10);
    expect(report.link_info?.[key]).toBeNull();
    expect(report.coverage.status).toBe("partial");
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "malformed_structure",
        offset: link + field,
      }),
    );
    expect(
      report.observations.find(
        ({ kind }) => kind === "icon_location_differs_from_target",
      ),
    ).toMatchObject({ value: null });
    expect(
      report.observations.find(({ kind }) => kind === "target_extension"),
    ).toMatchObject({ extension: null });
  },
);

it("reads a LinkInfo path that starts at the mandatory header when HeaderSize is below 0x1C", async () => {
  const bytes = windowsShortcutBytes({
    idList: null,
    linkInfo: { localBasePath: "C:\\Apps\\safe.exe", commonPathSuffix: "" },
    iconLocation: "C:\\ok.exe",
    extraData: [],
  });
  const link = 76;
  bytes.writeUInt32LE(0x10, link + 4);
  bytes.writeUInt32LE(0, link + 12);
  bytes.writeUInt32LE(0x1c, link + 16);
  bytes.writeUInt32LE(0, link + 24);
  bytes.write("C:\\ok.exe\0", link + 0x1c, "latin1");
  const report = await parse(bytes);
  expect(report.link_info?.local_base_path).toBe("C:\\ok.exe");
  expect(report.issues).not.toContainEqual(
    expect.objectContaining({
      code: "malformed_structure",
      offset: link + 16,
    }),
  );
  expect(
    report.observations.find(
      ({ kind }) => kind === "icon_location_differs_from_target",
    ),
  ).toMatchObject({ value: false });
  expect(
    report.observations.find(({ kind }) => kind === "target_extension"),
  ).toMatchObject({ extension: ".exe" });
});

it.each([
  {
    name: "ANSI volume label",
    kind: "volume",
    unicode: false,
    field: 12,
    key: "label",
  },
  {
    name: "Unicode volume label",
    kind: "volume",
    unicode: true,
    field: 16,
    key: "label_unicode",
  },
  {
    name: "ANSI network name",
    kind: "network",
    unicode: false,
    field: 8,
    key: "net_name",
  },
  {
    name: "ANSI network device",
    kind: "network",
    unicode: false,
    field: 12,
    key: "device_name",
  },
  {
    name: "Unicode network name",
    kind: "network",
    unicode: true,
    field: 20,
    key: "net_name_unicode",
  },
  {
    name: "Unicode network device",
    kind: "network",
    unicode: true,
    field: 24,
    key: "device_name_unicode",
  },
] as const)(
  "rejects $name offsets into their structure header",
  async ({ kind, unicode, field, key }) => {
    const linkInfo =
      kind === "volume"
        ? { localBasePath: "C:\\Apps\\safe.exe", label: "DATA", unicode }
        : {
            netName: "\\\\server\\share",
            deviceName: "Z:",
            unicode,
            networkUnicode: unicode,
          };
    const bytes = windowsShortcutBytes({
      idList: null,
      linkInfo,
      extraData: [],
    });
    const control = await parse(bytes);
    expect(control.coverage.status).toBe("complete");
    const linkOffset = 76;
    const nested =
      linkOffset +
      bytes.readUInt32LE(linkOffset + (kind === "volume" ? 12 : 20));
    bytes.writeUInt32LE(4, nested + field);
    const report = await parse(bytes);
    expect(report.coverage).toMatchObject({
      status: "partial",
      failing_offset: nested + field,
    });
    const block =
      kind === "volume"
        ? report.link_info?.volume
        : report.link_info?.common_network_relative_link;
    expect(block).toMatchObject({ [key]: null });
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "malformed_structure",
        offset: nested + field,
      }),
    );
    expect(report.extra_data.terminal_offset).toBe(
      control.extra_data.terminal_offset,
    );
  },
);

it("keeps readable dates for FILETIME values before 1970", async () => {
  const report = await parse(
    windowsShortcutBytes({ creationTime: 110133216000000000n }),
  );
  expect(report.header.creation_time.iso8601).toBe("1950-01-01T00:00:00.000Z");
});

it.each([
  [-10_001n, "1969-12-31T23:59:59.998Z"],
  [-10_000n, "1969-12-31T23:59:59.999Z"],
  [-9_999n, "1969-12-31T23:59:59.999Z"],
  [-1n, "1969-12-31T23:59:59.999Z"],
  [0n, "1970-01-01T00:00:00.000Z"],
  [1n, "1970-01-01T00:00:00.000Z"],
  [9_999n, "1970-01-01T00:00:00.000Z"],
  [10_000n, "1970-01-01T00:00:00.001Z"],
] as const)(
  "projects 100-ns clocks into their containing millisecond (%s)",
  async (delta, iso8601) => {
    const filetime = 116444736000000000n + delta;
    const timestamp = 122192928000000000n + delta;
    const uuid = uuidV1Bytes(timestamp, 1, TRACKER_MAC);
    const report = await parse(
      windowsShortcutBytes({
        creationTime: filetime,
        accessTime: filetime,
        writeTime: filetime,
        extraData: [
          { kind: "tracker", droid: [uuid, uuid], birthDroid: [uuid, uuid] },
        ],
      }),
    );
    for (const time of [
      report.header.creation_time,
      report.header.access_time,
      report.header.write_time,
    ])
      expect(time).toEqual({ raw: filetime.toString(), iso8601 });
    const tracker = report.extra_data.blocks[0]?.decoded;
    if (tracker?.kind !== "tracker")
      throw new Error("Expected TrackerDataBlock");
    for (const time of [
      ...tracker.droid_uuid_v1,
      ...tracker.birth_droid_uuid_v1,
    ])
      expect(time).toMatchObject({
        timestamp_100ns: timestamp.toString(),
        timestamp_iso8601: iso8601,
      });
  },
);

it("keeps missing FILETIMEs distinct from the earliest nonzero instant", async () => {
  const report = await parse(
    windowsShortcutBytes({ creationTime: 0n, accessTime: 1n }),
  );
  expect(report.header.creation_time).toEqual({ raw: "0", iso8601: null });
  expect(report.header.access_time).toEqual({
    raw: "1",
    iso8601: "1601-01-01T00:00:00.000Z",
  });
});

it("marks an IDList without a TerminalID as partial", async () => {
  const bytes = windowsShortcutBytes({
    idList: [{ kind: "volume", name: "C:\\" }],
  });
  const declared = bytes.readUInt16LE(76);
  bytes.writeUInt16LE(2, 76 + declared);
  const report = await parse(bytes);
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_structure",
      offset: 78 + declared,
    }),
  );
});

it("reports bytes after an early TerminalID and preserves the next section", async () => {
  const valid = windowsShortcutBytes({
    idList: [{ kind: "volume", name: "C:" }],
    name: "Example shortcut",
  });
  const size = valid.readUInt16LE(76);
  const tailOffset = 78 + size;
  const tail = Buffer.from([1, 2, 3]);
  const bytes = Buffer.concat([
    valid.subarray(0, tailOffset),
    tail,
    valid.subarray(tailOffset),
  ]);
  bytes.writeUInt16LE(size + tail.length, 76);
  const report = await parse(bytes);
  expect(report.id_list?.item_count).toBe(1);
  expect(report.string_data.name?.value).toBe("Example shortcut");
  expect(report.coverage).toMatchObject({
    status: "partial",
    failing_offset: tailOffset,
  });
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_structure",
      offset: tailOffset,
    }),
  );
});

const iconDifference = (
  report: Awaited<ReturnType<typeof parse>>,
): boolean | null | undefined => {
  const observation = report.observations.find(
    ({ kind }) => kind === "icon_location_differs_from_target",
  );
  return observation?.kind === "icon_location_differs_from_target"
    ? observation.value
    : undefined;
};

it("leaves the icon comparison unknown when only a filename is stored", async () => {
  const report = await parse(
    windowsShortcutBytes({
      linkInfo: null,
      idList: [
        { kind: "file", shortName: "app.exe", fileSize: 1, classType: 0x32 },
      ],
      iconLocation: "C:\\Tools\\app.exe",
    }),
  );
  expect(iconDifference(report)).toBeNull();
});

it("leaves the icon comparison unknown for a relative target or icon", async () => {
  const relativeTarget = await parse(
    windowsShortcutBytes({
      linkInfo: null,
      relativePath: ".\\app.exe",
      iconLocation: "C:\\Tools\\app.exe",
    }),
  );
  expect(iconDifference(relativeTarget)).toBeNull();

  const environmentIcon = await parse(
    windowsShortcutBytes({
      linkInfo: { localBasePath: "C:\\Windows\\System32\\cmd.exe" },
      iconLocation: "%SystemRoot%\\System32\\cmd.exe",
    }),
  );
  expect(iconDifference(environmentIcon)).toBeNull();
});

it("compares an icon with a full target path, ignoring case and separators", async () => {
  const same = await parse(
    windowsShortcutBytes({
      linkInfo: { localBasePath: "C:\\Tools\\app.exe" },
      iconLocation: "c:/tools/APP.exe",
    }),
  );
  expect(iconDifference(same)).toBe(false);

  const different = await parse(
    windowsShortcutBytes({
      linkInfo: { localBasePath: "C:\\Tools\\app.exe" },
      iconLocation: "C:\\Tools\\other.exe",
    }),
  );
  expect(iconDifference(different)).toBe(true);
});

it("compares an icon with a target only in a shared or ASCII encoding", async () => {
  const gbk = "D:\\\u00b9\u00a4\u00be\u00df\\app.exe";
  const iconFor = async (
    options: Parameters<typeof windowsShortcutBytes>[0],
  ): Promise<boolean | null | undefined> =>
    iconDifference(await parse(windowsShortcutBytes(options)));
  const ansiLinkInfo = (localBasePath: string) => ({
    localBasePath,
    unicode: false,
  });
  expect(
    await iconFor({
      linkInfo: ansiLinkInfo(gbk),
      iconLocation: "D:\\工具\\app.exe",
    }),
  ).toBeNull();
  expect(
    await iconFor({
      linkInfo: ansiLinkInfo(gbk),
      extraData: [{ kind: "environment", unicode: "C:\\Other\\x.exe" }],
      iconLocation: "D:\\工具\\app.exe",
    }),
  ).toBeNull();
  expect(
    await iconFor({
      unicode: false,
      linkInfo: { localBasePath: "D:\\工具\\app.exe", unicode: true },
      iconLocation: gbk,
    }),
  ).toBeNull();
  for (const [iconLocation, differs] of [
    [gbk, false],
    ["D:\\\u00b9\u00a4\u00be\u00df\\other.exe", true],
  ] as const)
    expect(
      await iconFor({
        unicode: false,
        linkInfo: { localBasePath: gbk },
        iconLocation,
      }),
    ).toBe(differs);
  for (const [iconLocation, differs] of [
    ["C:\\Tools\\app.exe", false],
    ["C:\\Tools\\other.exe", true],
  ] as const)
    expect(
      await iconFor({
        linkInfo: ansiLinkInfo("C:\\Tools\\app.exe"),
        iconLocation,
      }),
    ).toBe(differs);
  for (const [linkInfo, iconLocation, differs] of [
    [
      { netName: "\\\\server\\share", commonPathSuffix: "工具\\app.exe" },
      "\\\\server\\share\\工具\\app.exe",
      false,
    ],
    [
      { netName: "\\\\server\\share", commonPathSuffix: "工具\\app.exe" },
      "\\\\server\\share\\工具\\other.exe",
      true,
    ],
  ] as const)
    expect(
      await iconFor({
        linkInfo: { ...linkInfo, unicode: true, networkUnicode: false },
        iconLocation,
      }),
    ).toBe(differs);
  expect(
    await iconFor({
      linkInfo: {
        netName: "\\\\server\\共享",
        commonPathSuffix: "app.exe",
        unicode: false,
        networkUnicode: true,
      },
      iconLocation: "\\\\server\\共享\\app.exe",
    }),
  ).toBe(false);
});

it("compares an icon with a target after collapsing dot segments as text", async () => {
  const iconFor = async (localBasePath: string, iconLocation: string) =>
    iconDifference(
      await parse(
        windowsShortcutBytes({ linkInfo: { localBasePath }, iconLocation }),
      ),
    );
  expect(await iconFor("C:\\Tools\\.\\app.exe", "C:\\Tools\\app.exe")).toBe(
    false,
  );
  expect(
    await iconFor("C:\\Tools\\bin\\..\\\\app.exe", "c:/tools//app.exe"),
  ).toBe(false);
  expect(await iconFor("C:\\..\\..\\app.exe", "C:\\app.exe")).toBe(false);
  expect(
    await iconFor(
      "\\\\server\\share\\..\\app.exe",
      "\\\\server\\share\\app.exe",
    ),
  ).toBe(false);
  expect(
    await iconFor("\\\\server\\share\\..\\app.exe", "\\\\server\\app.exe"),
  ).toBe(true);
  expect(
    await iconFor(
      "\\\\server\\\\shareA\\..\\app.exe",
      "\\\\server\\\\shareB\\..\\app.exe",
    ),
  ).toBe(true);
  expect(
    await iconFor(
      "\\\\server\\\\share\\..\\app.exe",
      "\\\\server\\share\\app.exe",
    ),
  ).toBe(false);
  expect(await iconFor("C:\\Tools\\..\\app.exe", "C:\\Tools\\app.exe")).toBe(
    true,
  );
});

it("compares an icon with the joined base path and suffix, not the bare base", async () => {
  const report = await parse(
    windowsShortcutBytes({
      linkInfo: { localBasePath: "C:\\Tools", commonPathSuffix: "app.exe" },
      iconLocation: "C:\\Tools",
    }),
  );
  expect(iconDifference(report)).toBe(true);
});

it("leaves the icon comparison unknown when a stored target keeps an unexpanded variable", async () => {
  const environmentTarget = {
    kind: "environment",
    ansi: "C:\\Users\\%USERNAME%\\app.exe",
    unicode: "C:\\Users\\%USERNAME%\\app.exe",
  } as const;
  const variableOnly = await parse(
    windowsShortcutBytes({
      flags: LINK_FLAG.IsUnicode | LINK_FLAG.HasIconLocation,
      iconLocation: "C:\\Users\\Alice\\app.exe",
      extraData: [environmentTarget],
    }),
  );
  expect(iconDifference(variableOnly)).toBeNull();

  const withFixedTarget = await parse(
    windowsShortcutBytes({
      linkInfo: { localBasePath: "C:\\Tools\\app.exe" },
      iconLocation: "C:\\Users\\Alice\\app.exe",
      extraData: [environmentTarget],
    }),
  );
  expect(iconDifference(withFixedTarget)).toBeNull();

  const matchesFixed = await parse(
    windowsShortcutBytes({
      linkInfo: { localBasePath: "C:\\Tools\\app.exe" },
      iconLocation: "C:\\Tools\\app.exe",
      extraData: [environmentTarget],
    }),
  );
  expect(iconDifference(matchesFixed)).toBe(false);
});

it("charges the string budget before decoding a LinkInfo string", async () => {
  await expect(
    parse(
      windowsShortcutBytes({
        linkInfo: { localBasePath: `C:\\${"a".repeat(4096)}` },
      }),
      { max_string_bytes: 1 },
    ),
  ).rejects.toBeInstanceOf(WindowsShortcutResourceFailure);
});

it.each(
  (["link-info", "environment"] as const).flatMap((origin) =>
    [
      {
        label: "DBCS trail case",
        target: "C:\\Tools\\\x83A.exe",
        icon: "C:\\Tools\\\x83a.exe",
        targetUnicode: "C:\\Tools\\ア.exe",
        iconUnicode: "C:\\Tools\\ヂ.exe",
        unicodeDiffers: true,
      },
      {
        label: "fullwidth case",
        target: "C:\\Tools\\\x82\x60.exe",
        icon: "C:\\Tools\\\x82\x81.exe",
        targetUnicode: "C:\\Tools\\Ａ.exe",
        iconUnicode: "C:\\Tools\\ａ.exe",
        unicodeDiffers: false,
      },
      {
        label: "DBCS trail separator",
        target: "C:\\Tools\\\x83\\..\\app.exe",
        icon: "C:\\Tools\\app.exe",
        targetUnicode: "C:\\Tools\\ソ..\\app.exe",
        iconUnicode: "C:\\Tools\\app.exe",
        unicodeDiffers: true,
      },
    ].map((test) => ({ origin, ...test })),
  ),
)(
  "keeps $origin $label unknown without a system code page",
  async ({
    origin,
    target,
    icon,
    targetUnicode,
    iconUnicode,
    unicodeDiffers,
  }) => {
    const options = (path: string, iconLocation: string, unicode: boolean) => ({
      unicode,
      flags:
        LINK_FLAG.HasIconLocation |
        (unicode ? LINK_FLAG.IsUnicode : 0) |
        (origin === "link-info"
          ? LINK_FLAG.HasLinkInfo
          : LINK_FLAG.HasExpString),
      idList: null,
      relativePath: "",
      linkInfo:
        origin === "link-info" ? { localBasePath: path, unicode } : null,
      extraData:
        origin === "environment"
          ? [
              {
                kind: "environment" as const,
                ansi: path,
                unicode: unicode ? path : "",
              },
            ]
          : [],
      iconLocation,
    });
    const opaque = await parse(
      windowsShortcutBytes(options(target, icon, false)),
    );
    expect(iconDifference(opaque)).toBeNull();
    expect(opaque.string_data.icon_location?.value).toBe(icon);
    expect(opaque.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension: ".exe",
    });
    expect(
      iconDifference(
        await parse(windowsShortcutBytes(options(target, target, false))),
      ),
    ).toBe(false);
    expect(
      iconDifference(
        await parse(
          windowsShortcutBytes(options(targetUnicode, iconUnicode, true)),
        ),
      ),
    ).toBe(unicodeDiffers);
  },
);

it("does not reinterpret an ANSI trail backslash while joining LinkInfo parts", async () => {
  const base = "C:\\Tools\\\x83\\";
  const report = await parse(
    windowsShortcutBytes({
      unicode: false,
      idList: null,
      relativePath: "",
      linkInfo: { localBasePath: base, commonPathSuffix: "app.exe" },
      extraData: [],
      iconLocation: base + "app.exe",
    }),
  );
  expect(report.link_info?.local_base_path).toBe(base);
  expect(report.link_info?.common_path_suffix).toBe("app.exe");
  expect(iconDifference(report)).toBeNull();
  expect(report.observations).toContainEqual({
    kind: "target_extension",
    evidence_kind: "derived",
    extension: ".exe",
  });
  for (const [knownTarget, expected] of [
    ["C:\\Known\\other.exe", null],
    ["C:\\Known\\icon.exe", false],
  ] as const) {
    const mixed = await parse(
      windowsShortcutBytes({
        unicode: false,
        idList: null,
        relativePath: "",
        linkInfo: { localBasePath: base, commonPathSuffix: "app.exe" },
        extraData: [{ kind: "environment", unicode: knownTarget }],
        iconLocation: "C:\\Known\\icon.exe",
      }),
    );
    expect(iconDifference(mixed)).toBe(expected);
  }
});

it("leaves non-ASCII ANSI extensions uninterpreted", async () => {
  const path = "C:\\Tools\\report.\x83A";
  const report = await parse(
    windowsShortcutBytes({
      unicode: false,
      idList: null,
      relativePath: "",
      linkInfo: { localBasePath: path },
      extraData: [],
      iconLocation: path,
    }),
  );
  expect(report.observations).toContainEqual({
    kind: "target_extension",
    evidence_kind: "derived",
    extension: null,
  });
  expect(report.link_info?.local_base_path).toBe(path);
  expect(iconDifference(report)).toBe(false);
  const known = await parse(
    windowsShortcutBytes({
      linkInfo: { localBasePath: "C:\\Tools\\report.ア" },
      extraData: [],
      iconLocation: "C:\\Tools\\report.ア",
    }),
  );
  expect(known.observations).toContainEqual({
    kind: "target_extension",
    evidence_kind: "derived",
    extension: ".ア",
  });
});

it.each([
  {
    label: "truncated before header",
    mutate: (bytes: Buffer, linkInfoOffset: number) =>
      bytes.subarray(0, linkInfoOffset + 4),
    expectedIssue: "truncated",
  },
  {
    label: "size overruns file",
    mutate: (bytes: Buffer, linkInfoOffset: number) => {
      const copy = Buffer.from(bytes);
      copy.writeUInt32LE(0x2000, linkInfoOffset);
      return copy;
    },
    expectedIssue: "block_size_overrun",
  },
  {
    label: "size below 0x1C",
    mutate: (bytes: Buffer, linkInfoOffset: number) => {
      const copy = Buffer.from(bytes);
      copy.writeUInt32LE(0x10, linkInfoOffset);
      return copy;
    },
    expectedIssue: "block_size_overrun",
  },
] as const)(
  "keeps target_extension unknown when declared LinkInfo is unread ($label)",
  async ({ mutate, expectedIssue }) => {
    const valid = windowsShortcutBytes({
      flags:
        LINK_FLAG.HasLinkTargetIDList |
        LINK_FLAG.HasLinkInfo |
        LINK_FLAG.IsUnicode,
      idList: [{ kind: "file", shortName: "decoy.pdf" }],
      linkInfo: { localBasePath: "C:\\Windows\\System32\\cmd.exe" },
      extraData: [],
      terminalBlock: false,
    });
    const idListSize = valid.readUInt16LE(76);
    const linkInfoOffset = 76 + 2 + idListSize;
    const report = await parse(mutate(valid, linkInfoOffset));
    expect(report.link_info).toBeNull();
    expect(report.id_list?.items[0]).toMatchObject({
      kind: "file_entry",
      short_name: "decoy.pdf",
    });
    expect(report.coverage.status).toBe("partial");
    expect(report.issues).toContainEqual(
      expect.objectContaining({ code: expectedIssue, offset: linkInfoOffset }),
    );
    expect(report.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension: null,
    });
  },
);

it("keeps target_extension and differing icon unknown when LinkInfo declared Unicode offsets are truncated", async () => {
  const prefix = windowsShortcutBytes({
    flags:
      LINK_FLAG.HasLinkTargetIDList |
      LINK_FLAG.HasLinkInfo |
      LINK_FLAG.IsUnicode,
    idList: [{ kind: "file", shortName: "decoy.pdf" }],
    linkInfo: null,
    extraData: [],
    terminalBlock: false,
  });
  const shortLinkInfo = Buffer.alloc(0x1c);
  shortLinkInfo.writeUInt32LE(0x1c, 0);
  shortLinkInfo.writeUInt32LE(0x24, 4);
  shortLinkInfo.writeUInt32LE(0x1, 8);
  const bytes = Buffer.concat([prefix, shortLinkInfo, Buffer.alloc(4)]);
  const report = await parse(bytes);
  expect(report.link_info).not.toBeNull();
  expect(report.link_info?.header_size).toBe(0x24);
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_structure",
      offset: prefix.length + 4,
    }),
  );
  expect(report.observations).toContainEqual({
    kind: "target_extension",
    evidence_kind: "derived",
    extension: null,
  });

  const withIconAndEnv = windowsShortcutBytes({
    flags:
      LINK_FLAG.HasLinkInfo |
      LINK_FLAG.HasIconLocation |
      LINK_FLAG.IsUnicode |
      LINK_FLAG.HasExpString,
    idList: null,
    linkInfo: null,
    iconLocation: "C:\\Tools\\icon.exe",
    extraData: [{ kind: "environment", unicode: "C:\\Tools\\other.dll" }],
  });
  const spliced = Buffer.concat([
    withIconAndEnv.subarray(0, 76),
    shortLinkInfo,
    withIconAndEnv.subarray(76),
  ]);
  const envReport = await parse(spliced);
  expect(envReport.coverage.status).toBe("partial");
  expect(iconDifference(envReport)).toBeNull();
  expect(envReport.observations).toContainEqual({
    kind: "target_extension",
    evidence_kind: "derived",
    extension: null,
  });
});

it.each([
  {
    label: "truncated RELATIVE_PATH payload",
    build: () =>
      windowsShortcutBytes({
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
      }),
  },
  {
    label: "truncated preceding NAME_STRING",
    build: () => {
      const full = windowsShortcutBytes({
        flags:
          LINK_FLAG.HasLinkTargetIDList |
          LINK_FLAG.HasName |
          LINK_FLAG.HasRelativePath |
          LINK_FLAG.IsUnicode,
        idList: [{ kind: "file", shortName: "decoy.pdf" }],
        linkInfo: null,
        name: "My Shortcut",
        relativePath: ".\\payload.exe",
        extraData: [],
        terminalBlock: false,
      });
      const idListSize = full.readUInt16LE(76);
      const nameOffset = 76 + 2 + idListSize;
      return full.subarray(0, nameOffset + 6);
    },
  },
] as const)(
  "keeps target_extension unknown when declared RELATIVE_PATH is unread ($label)",
  async ({ build }) => {
    const report = await parse(build());
    expect(report.string_data.relative_path).toBeNull();
    expect(report.id_list?.items[0]).toMatchObject({
      kind: "file_entry",
      short_name: "decoy.pdf",
    });
    expect(report.coverage.status).toBe("partial");
    expect(report.issues.some((issue) => issue.code === "truncated")).toBe(
      true,
    );
    expect(report.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension: null,
    });
  },
);

const extensionForRelativePath = async (relativePath: string) => {
  const report = await parse(
    windowsShortcutBytes({
      linkInfo: null,
      relativePath,
      idList: null,
      iconLocation: "",
    }),
  );
  const found = report.observations.find(
    ({ kind }) => kind === "target_extension",
  );
  return found?.kind === "target_extension" ? found.extension : undefined;
};

it.each([
  ["C:\\Tools\\app.exe.", ".exe"],
  ["C:\\Tools\\app.exe ", ".exe"],
  ["C:\\Tools\\report.", null],
  ["%ROOT%\\app.exe ", null],
  ["https://example.test/app.exe.", null],
  ["mailto:launcher.exe.", null],
  ["x://example.test/launcher.exe.", null],
  ["//example.test/app.exe.", null],
  ["C:.profile.", null],
  ["C:Tools\\app.exe ", null],
  ["C:/Tools/app.exe ", null],
  ["C:Tools\\app.exe", ".exe"],
  ["C:/Tools/app.exe", ".exe"],
  ["//example.test/app.exe ", null],
  ["//example.test/app.exe", ".exe"],
] as const)("reads %s as the Win32 name pass does", async (path, expected) => {
  expect(await extensionForRelativePath(path)).toBe(expected);
});

it("reads a device prefix spelled with forward slashes", async () => {
  const report = await parse(
    windowsShortcutBytes({
      linkInfo: null,
      relativePath: "//?/C:/%DIR%/app.exe ",
      idList: null,
      iconLocation: "",
    }),
  );
  const found = report.observations.find(
    ({ kind }) => kind === "target_extension",
  );
  expect(found?.kind === "target_extension" ? found.extension : undefined).toBe(
    ".exe ",
  );
});

it("keeps a URL's variable name as written", async () => {
  const report = await parse(
    windowsShortcutBytes({
      linkInfo: null,
      relativePath: "https://example.test/%DIR%/app.exe ",
      idList: null,
      iconLocation: "",
    }),
  );
  const found = report.observations.find(
    ({ kind }) => kind === "target_extension",
  );
  expect(found?.kind === "target_extension" ? found.extension : undefined).toBe(
    ".exe ",
  );
});

it("trims the longest name the format can record", async () => {
  const padding = `${".".repeat(65_000)}x`;
  const report = await parse(
    windowsShortcutBytes({
      linkInfo: null,
      relativePath: `C:\\Tools\\${padding}`,
      idList: null,
      iconLocation: "",
    }),
    { max_string_bytes: 1_000_000 },
  );
  const found = report.observations.find(
    ({ kind }) => kind === "target_extension",
  );
  expect(found?.kind === "target_extension" ? found.extension : undefined).toBe(
    ".x",
  );
});

it.each(
  ([false, true] as const).flatMap((unicode) =>
    [
      { field: "localBasePath", base: "C:\\café", verbatim: false },
      { field: "localBasePath", base: "\\\\?\\C:\\café", verbatim: true },
      { field: "localBasePath", base: "\\\\.\\C:\\café", verbatim: true },
      { field: "netName", base: "\\\\server\\café", verbatim: false },
      { field: "netName", base: "\\\\?\\UNC\\server\\café", verbatim: true },
    ].flatMap(({ field, base, verbatim }) =>
      [
        { suffix: "app.exe.", expected: verbatim ? null : ".exe" },
        { suffix: "app.exe ", expected: verbatim ? ".exe " : ".exe" },
      ].map(({ suffix, expected }) => ({
        unicode,
        field,
        base,
        suffix,
        expected,
      })),
    ),
  ),
)(
  "derives the $field suffix with its base's namespace ($unicode, $base, $suffix)",
  async ({ unicode, field, base, suffix, expected }) => {
    const report = await parse(
      windowsShortcutBytes({
        unicode,
        idList: null,
        relativePath: "",
        iconLocation: "",
        extraData: [],
        linkInfo: { unicode, [field]: base, commonPathSuffix: suffix },
      }),
    );
    expect(report.observations).toContainEqual({
      kind: "target_extension",
      evidence_kind: "derived",
      extension: expected,
    });
    const recordedBase =
      field === "localBasePath"
        ? (report.link_info?.local_base_path_unicode ??
          report.link_info?.local_base_path)
        : (report.link_info?.common_network_relative_link?.net_name_unicode ??
          report.link_info?.common_network_relative_link?.net_name);
    expect(recordedBase).toBe(base);
    expect(
      report.link_info?.common_path_suffix_unicode ??
        report.link_info?.common_path_suffix,
    ).toBe(suffix);
  },
);
