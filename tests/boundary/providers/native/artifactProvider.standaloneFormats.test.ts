import { sha256 } from "../../../support/sha256.js";
import { artifactInventoryResultSchema } from "../../../../src/domain/artifactGraph.js";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import type { JsonValue } from "../../../../src/domain/jsonValue.js";

import { amigaLoadFile } from "../../../../src/domain/amigaHunk.fixture.js";
import { PYTHON_RENPY_ARCHIVES } from "../../../../src/domain/renpyArchive.fixture.js";
import { anvilRegionFixture } from "../../../../src/domain/anvilRegion.fixture.js";
import { im4p } from "../../../../src/domain/apple/image4.fixture.js";
import { applePefContainer } from "../../../../src/domain/apple/pef.fixture.js";
import { bfltFile } from "../../../../src/domain/bfltExecutable.fixture.js";
import {
  gameBoyRom,
  gbaRom,
} from "../../../../src/domain/handheldRom.fixture.js";
import {
  luaBytecodeChunk,
  luajitBytecodeChunk,
} from "../../../../src/domain/luaBytecode.fixture.js";
import { megaDriveRom } from "../../../../src/domain/megaDriveRom.fixture.js";
import { mqlProgram } from "../../../../src/domain/mqlProgram.fixture.js";
import { n64RomImage } from "../../../../src/domain/n64Rom.fixture.js";
import { psxExe } from "../../../../src/domain/psxExe.fixture.js";
import { windowsShortcutBytes } from "../../../fixtures/binaryDiagnostics/windowsShortcut.js";
import { prefetchFixture } from "../../../../src/artifacts/windows/Prefetch.fixture.js";
import { baml, bamlDocument, knownType } from "../../../fixtures/baml.js";
import { createSqliteDatabaseFixture } from "../../../fixtures/sqlite/database.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { evtxLog } from "../../../fixtures/evtxLog.js";
import { netTrace } from "../../../fixtures/netTrace.js";
import { buildFv } from "../../../fixtures/uefiImage.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { debPackageFixture } from "../../../../src/deb/DebPackage.fixture.js";
import { arArchive } from "../../../../src/domain/arFormat.fixture.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import {
  ESP32C3_BOOTLOADER_SEGMENTS,
  espImage,
} from "../../../fixtures/espImage.js";
import { espFlashDump } from "../../../../src/domain/firmware/espFlash.fixture.js";
import { espIdfCrc32 } from "../../../../src/domain/firmware/espNvsItemDecoder.js";
import { buildBekenRblImage } from "../../../../src/domain/firmware/bekenRbl.fixture.js";
import { buildMcubootImage } from "../../../../src/domain/firmware/mcuboot.fixture.js";
import { buildRomfsImage } from "../../../../src/domain/firmware/romfs.fixture.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const devicetreeBlob = (): Buffer => {
  const structure = Buffer.alloc(16);
  structure.writeUInt32BE(1, 0);
  structure.writeUInt32BE(2, 8); // FDT_END_NODE
  structure.writeUInt32BE(9, 12); // FDT_END
  const reservations = Buffer.alloc(16);
  const header = Buffer.alloc(40);
  const structureOffset = header.length + reservations.length;
  const stringsOffset = structureOffset + structure.length;
  for (const [offset, value] of [
    [0, 0xd00dfeed],
    [4, stringsOffset],
    [8, structureOffset],
    [12, stringsOffset],
    [16, header.length],
    [20, 17],
    [24, 16],
    [32, 0],
    [36, structure.length],
  ] as const)
    header.writeUInt32BE(value, offset);
  return Buffer.concat([header, reservations, structure]);
};

const pythonPyc = (): Buffer => {
  const bytes = Buffer.alloc(17);
  bytes.writeUInt16LE(3495, 0);
  bytes.write("\r\n", 2, "latin1");
  bytes.write("N", 16, "latin1");
  return bytes;
};

const espNvsPartition = (): Buffer => {
  const page = Buffer.alloc(4096, 0xff);
  page.writeUInt32LE(0xffff_fffe, 0);
  page.writeUInt32LE(1, 4);
  page[8] = 0xfe;
  page.writeUInt32LE(espIdfCrc32(page.subarray(4, 28)), 28);
  return page;
};

const inspectArtifact = async (
  path: string,
  parameters: Readonly<Record<string, JsonValue>> = {},
) =>
  projectCliAnalysisResult(
    await runProviderAnalysis(path, "inspect_artifact", parameters),
  );

const inspectionOf = (projected: unknown) => {
  const evidence = parseEvidence(projected);
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  expect(
    inspection.unexplored_branches.map(({ next_probe }) => next_probe),
  ).toEqual(inspection.next_probes);
  const inventory = artifactInventoryResultSchema.parse(
    inspection.substeps[0]?.evidence.normalized_result,
  );
  const identity = evidence.subject?.identity;
  const occurrence = (logicalPath: string) =>
    inventory.occurrences.find((row) => row.logical_path === logicalPath);
  return {
    format: inspection.subject.root_format,
    subject: identity?.kind === "file" ? identity.format : identity?.kind,
    probes: inspection.next_probes,
    inspection,
    inventory,
    occurrence,
    metadata: (logicalPath = ".") => occurrence(logicalPath)?.format_metadata,
  };
};

interface FormatRow {
  readonly name: string;
  readonly file: string;
  readonly bytes: () => Uint8Array;
  readonly format: string;
  readonly members: Readonly<Record<string, object | undefined>>;
  readonly complete?: boolean;
}

const writeBytes =
  (file: string, bytes: () => Uint8Array) =>
  async (directory: string): Promise<string> => {
    const path = join(directory, file);
    await writeFile(path, bytes());
    return path;
  };

const fixturePath = async (file: string, bytes: Uint8Array) =>
  writeBytes(
    file,
    () => bytes,
  )(await createTestTempDirectory("rea-standalone-format-"));

const inspectBytes = async (file: string, bytes: Uint8Array) =>
  inspectionOf(await inspectArtifact(await fixturePath(file, bytes)));

it.each([
  {
    format: "maven-pom",
    operation: "inspect_maven_gradle_metadata",
    bytes: Buffer.from(
      `<?xml version="1.0"?><project xmlns="http://maven.apache.org/POM/4.0.0"><description>${"a".repeat(9_000)}</description><artifactId>demo</artifactId></project>`,
    ),
  },
  {
    format: "openapi-json",
    operation: "inspect_api_contract",
    bytes: Buffer.from(
      `{"info":{"title":"${"A".repeat(9_000)}","version":"1"},"paths":{},"openapi":"3.1.0"}`,
    ),
  },
])(
  "identifies $format by content and offers its reader",
  async ({ bytes, format, operation }) => {
    const inspected = await inspectBytes("renamed.dat", bytes);
    expect(inspected).toMatchObject({ format, subject: format });
    expect(inspected.inspection.subject.root_sha256).toBe(sha256(bytes));
    const root = inspected.occurrence(".");
    expect(
      inspected.inventory.nodes.find(
        (node) => node.artifact_id === root?.artifact_id,
      ),
    ).toMatchObject({ format });
    expect(root).toMatchObject({
      artifact_format: format,
      declared_size: bytes.length,
      format_metadata: { leading_bytes: bytes.subarray(0, 16).toString("hex") },
    });
    expect(inspected.probes).toEqual([
      expect.objectContaining({ operation, authority: "artifact-bytes" }),
    ]);
  },
);

it.each(["UTF-16LE", "UTF-16BE"])(
  "identifies a renamed BOM-less %s Maven POM by content",
  async (encoding) => {
    const bytes = Buffer.from(
      '<?xml version="1.0" encoding="' +
        encoding +
        '"?><project><modelVersion>4.0.0</modelVersion><artifactId>demo</artifactId><name>café Å</name></project>',
      "utf16le",
    );
    if (encoding === "UTF-16BE") bytes.swap16();
    const inspected = await inspectBytes("renamed.dat", bytes);
    expect(inspected).toMatchObject({
      format: "maven-pom",
      subject: "maven-pom",
    });
    expect(inspected.probes).toContainEqual(
      expect.objectContaining({ operation: "inspect_maven_gradle_metadata" }),
    );
  },
);

it.each([
  {
    name: "an EVTX log under a misleading extension",
    create: writeBytes("capture.data", () => evtxLog(1)),
    format: "evtx",
    operation: "inspect_evtx_archive",
  },
  {
    name: "a .NET trace under a misleading extension",
    create: writeBytes("capture.data", () => netTrace(1)),
    format: "nettrace",
    operation: "inspect_nettrace",
  },
  {
    name: "a Windows shortcut",
    create: writeBytes("target.lnk", () => windowsShortcutBytes()),
    format: "windows-shortcut",
    operation: "inspect_windows_shortcut",
  },
  {
    name: "a Python pyc",
    create: writeBytes("module.pyc", pythonPyc),
    format: "python-pyc",
    operation: "inspect_python_pyc",
  },
  {
    name: "a WPF BAML document",
    create: writeBytes("view.baml", () =>
      bamlDocument(
        baml.elementStart(knownType("System.Windows.Controls.Grid")),
        baml.elementEnd(),
      ),
    ),
    format: "baml",
    operation: "inspect_baml",
  },
  {
    name: "a flattened devicetree",
    create: writeBytes("board.dtb", devicetreeBlob),
    format: "devicetree",
    operation: "inspect_devicetree",
  },
  {
    name: "an ESP-IDF NVS partition",
    create: writeBytes("nvs.bin", espNvsPartition),
    format: "esp-nvs",
    operation: "inspect_esp_nvs",
  },
  {
    name: "a UEFI variable-store volume",
    create: writeBytes(
      "vars.fd",
      () =>
        buildFv({
          files: [],
          fileSystemGuid: "fff12b8d-7696-4c8b-a985-2747075b4f50",
        }).buffer,
    ),
    format: "uefi",
    operation: "inspect_uefi_firmware",
  },
  {
    name: "a SQLite database",
    create: async (directory: string) => {
      const fixture = createSqliteDatabaseFixture(directory);
      fixture.close();
      return fixture.path;
    },
    format: "sqlite",
    operation: "inspect_sqlite_database",
  },
  {
    name: "a Debian package",
    create: writeBytes("hello.deb", () => debPackageFixture()),
    format: "deb",
    operation: "inspect_deb_package",
  },
])(
  "inventories $name and routes it to $operation",
  async ({ create, format, operation }) => {
    const directory = await createTestTempDirectory("rea-standalone-format-");
    const path = await create(directory);

    const inspected = inspectionOf(await inspectArtifact(path));
    expect(inspected).toMatchObject({ format, subject: format });
    expect(inspected.probes).toEqual([
      expect.objectContaining({ operation, authority: "artifact-bytes" }),
    ]);
  },
);

it.each([
  [
    "windows-prefetch",
    "GOOGLE.EXE-1.pf",
    () => prefetchFixture({ version: "23" }),
  ],
  [
    "amiga-hunk",
    "program.hunk",
    () =>
      amigaLoadFile({
        hunks: [{ type: "code", bytes: Buffer.from([0x4e, 0x75, 0x00, 0x00]) }],
      }),
  ],
  [
    "anvil-region",
    "r.0.0.mca",
    () => anvilRegionFixture([{ x: 0, z: 0, sector: 2 }]),
  ],
  ["mega-drive-rom", "game.bin", () => megaDriveRom()],
  ["renpy-archive", "archive.rpa", () => PYTHON_RENPY_ARCHIVES[0]!.bytes],
] as const)(
  "inventories %s without a follow-up probe",
  async (format, file, bytes) => {
    expect(await inspectBytes(file, bytes())).toMatchObject({
      format,
      subject: format,
      probes: [],
    });
  },
);

it("keeps bytes that only resemble a pyc frame unsupported", async () => {
  const path = await fixturePath(
    "data.pyc",
    Buffer.from([0x01, 0x00, 0x0d, 0x0a, 0, 0, 0, 0]),
  );
  expect(await inspectArtifact(path)).toMatchObject({
    code: "target_unavailable",
  });
});

it.each([
  {
    name: "a plain ar archive",
    file: "libhello.a",
    bytes: () => arArchive([{ name: "hello.o", data: Buffer.from("object") }]),
    format: "ar",
    members: { "hello.o": undefined },
  },
  {
    name: "an Image4 IM4P payload",
    file: "kernelcache.im4p",
    bytes: () => im4p({ payload: Buffer.from("kernel-bytes") }),
    format: "apple-img4",
    members: { payload: undefined },
  },
  {
    name: "a Classic Mac OS PEF container",
    file: "ClassicApp",
    bytes: () => applePefContainer(),
    format: "apple-pef",
    members: {
      ".": {
        kind: "apple-pef",
        architecture: "pwpc",
        loader: {
          imported_library_count: 2,
          total_imported_symbol_count: 3,
          exported_symbol_count: 2,
        },
      },
      "sections/0-code-text.bin": undefined,
    },
  },
  ...(["ex4", "ex5"] as const).map((container) => ({
    name: `a MetaTrader ${container} program`,
    file: `Expert.${container}`,
    bytes: () =>
      mqlProgram({
        container,
        resources: [{ name: "res\\Close.bmp", payload: Buffer.from("bitmap") }],
      }),
    format: "mql-program",
    members: {
      ".": {
        kind: "mql-program",
        container,
        program_type: "expert",
        properties: {
          link: { state: "declared", text: "https://example.test" },
        },
      },
      "body.stored": undefined,
      "resources/0000.stored": undefined,
    },
    complete: true,
  })),
  {
    name: "a precompiled Lua chunk",
    file: "game.luac",
    bytes: () =>
      luaBytecodeChunk({
        version: "5.3",
        main: {
          source: "@game.lua",
          instructions: 2,
          constants: [{ kind: "string", value: "alpha" }],
          upvalues: 1,
          children: [{ instructions: 1, parameters: 1 }],
        },
      }),
    format: "lua-bytecode",
    members: {
      ".": {
        kind: "lua-bytecode",
        version: "5.3",
        endianness: "little",
        prototype_count: 2,
        max_depth: 1,
        source: "@game.lua",
        trailing_bytes: 0,
      },
      "prototypes/0001/code.bin": {
        kind: "lua-bytecode-entry",
        prototype: 1,
        parent: 0,
        depth: 1,
        instructions: 1,
        parameters: 1,
      },
    },
  },
  {
    name: "a precompiled LuaJIT chunk",
    file: "game.ljc",
    bytes: () =>
      luajitBytecodeChunk({
        version: "2.1",
        flags: 0x08,
        source: "@game.lua",
        prototypes: [
          { instructions: [0x0000_004b], parameters: 1, framesize: 3 },
          { instructions: [0x0000_0034, 0x0000_004b], framesize: 2 },
        ],
      }),
    format: "lua-bytecode",
    members: {
      ".": {
        kind: "lua-bytecode",
        version: "luajit-2.1",
        format_byte: null,
        endianness: "little",
        prototype_count: 2,
        max_depth: null,
        source: "@game.lua",
        trailing_bytes: 0,
        luajit: {
          flags: 0x08,
          big_endian: false,
          stripped: false,
          ffi: false,
          fr2: true,
        },
      },
      "prototypes/0000/code.bin": {
        kind: "lua-bytecode-entry",
        prototype: 0,
        parent: null,
        depth: null,
        children: null,
        instructions: 1,
        parameters: 1,
      },
    },
  },
  {
    name: "a byte-swapped Nintendo 64 ROM",
    file: "game.v64",
    bytes: () => n64RomImage({ order: "v64" }).encoded,
    format: "n64-rom",
    members: {
      ".": {
        kind: "n64-rom",
        source_order: "v64",
        cic: "6102/7101",
        boot_address: 0x8000_0400,
        crc: { status: "match" },
      },
      "program.z64": {
        kind: "n64-rom-entry",
        role: "program",
        source_order: "v64",
        decoded: true,
      },
    },
  },
  {
    name: "a PS-X EXE",
    file: "SLUS_000.01",
    bytes: () => psxExe(),
    format: "psx-exe",
    members: {
      ".": {
        kind: "psx-exe",
        initial_pc: 0x8001_0080,
        text: { address: 0x8001_0000, size: 0x1000 },
        region: "north-america",
        size_agrees: true,
      },
      "text.bin": {
        kind: "psx-exe-entry",
        role: "text",
        load_address: 0x8001_0000,
      },
    },
  },
  {
    name: "a Game Boy Color ROM",
    file: "game.gbc",
    bytes: () => gameBoyRom({ cgbFlag: 0x80, badGlobalChecksum: true }),
    format: "game-boy-rom",
    members: {
      ".": {
        kind: "game-boy-rom",
        cgb: "compatible",
        global_checksum: { status: "mismatch" },
      },
      "program.bin": { kind: "game-boy-rom-entry", role: "program" },
    },
  },
  {
    name: "a Game Boy Advance ROM",
    file: "game.gba",
    bytes: () => gbaRom(),
    format: "gba-rom",
    members: {
      ".": { kind: "gba-rom", complement_check: { status: "match" } },
      "program.bin": { kind: "gba-rom-entry", role: "program" },
    },
  },
] satisfies readonly FormatRow[])(
  "inventories $name and its members",
  async ({ file, bytes, format, members, complete }: FormatRow) => {
    const inspected = await inspectBytes(file, bytes());
    expect(inspected.format).toBe(format);
    expect(inspected.probes).toEqual([]);
    const paths = inspected.inventory.occurrences.map(
      ({ logical_path }) => logical_path,
    );
    expect(paths).toEqual(expect.arrayContaining(Object.keys(members)));
    if (complete) expect(paths).toHaveLength(Object.keys(members).length);
    for (const [path, metadata] of Object.entries(members))
      if (metadata !== undefined)
        expect(inspected.metadata(path)).toMatchObject(metadata);
  },
);

it.each([false, true])(
  "preserves MQL resource-tail coverage (nonzero: %s)",
  async (nonzero) => {
    const original = mqlProgram({
      resources: [{ name: "a", payload: Buffer.from("RESOURCE") }],
    });
    const bytes = Buffer.concat([
      original,
      nonzero ? Buffer.from("HIDDEN") : Buffer.alloc(6),
    ]);
    bytes.writeUInt32LE(bytes.length - bytes.readUInt32LE(0x18), 0x1c);
    const { inspection, inventory, occurrence } = await inspectBytes(
      "Program.ex5",
      bytes,
    );
    expect(inventory.coverage.status).toBe(nonzero ? "unknown" : "complete");
    expect(inspection.coverage.status).toBe(
      nonzero ? "partial" : "complete-within-substeps",
    );
    expect(inventory.occurrences).toHaveLength(3);
    expect(occurrence("resources/0000.stored")?.hash_status).toBe("verified");
    if (nonzero)
      expect(inventory.limitations).toContain(
        `6 non-NUL byte(s) outside the MQL resource slots, the first at offset ${String(original.length)}, were not exposed as entries.`,
      );
  },
);

it("routes a bFLT executable's text segment to open_binary", async () => {
  const { format, probes } = await inspectBytes(
    "app.flt",
    bfltFile({ text: Buffer.alloc(16), entry: 0x44 }),
  );

  expect(format).toBe("bflt");
  expect(probes).toEqual([
    expect.objectContaining({
      operation: "open_binary",
      authority: "native-analysis-provider",
      rationale: expect.stringMatching(
        /text\.bin[\s\S]*raw-binary[\s\S]*0x44/u,
      ),
    }),
  ]);
  expect(probes[0]?.rationale).toContain("base_address");
  expect(probes[0]?.rationale).toMatch(/bFLT header, not code/u);
});

it("routes an ESP flash dump with a populated NVS partition to inspect_esp_nvs", async () => {
  const { format, probes } = await inspectBytes(
    "flash.bin",
    espFlashDump({
      bootloader: {
        at: 0,
        bytes: espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS }),
      },
      parts: [{ at: 0x9000, bytes: espNvsPartition() }],
    }),
  );

  expect(format).toBe("esp-flash-image");
  expect(probes).toEqual([
    expect.objectContaining({
      operation: "inspect_esp_nvs",
      authority: "artifact-bytes",
      rationale: expect.stringContaining("partition_offset 36864"),
    }),
  ]);
});

it("inventories a synthetic Linux romfs image regardless of file extension", async () => {
  const built = buildRomfsImage({
    volumeName: "embedded-root",
    entries: [
      {
        kind: "directory",
        name: "etc",
        children: [{ kind: "file", name: "version", content: "1.0\n" }],
      },
      { kind: "symlink", name: "current", target: "/etc/version" },
      { kind: "character-device", name: "console", major: 5, minor: 1 },
    ],
  });
  const paddedBytes = Buffer.concat([
    built.bytes,
    Buffer.alloc((1024 - (built.fullSize % 1024)) % 1024),
  ]);
  const { format, inventory, metadata, occurrence } = await inspectBytes(
    "rootfs.bin",
    paddedBytes,
  );
  expect(format).toBe("romfs");
  expect(metadata()).toMatchObject({
    kind: "romfs",
    volume_name: "embedded-root",
    full_size: built.fullSize,
    file_size: paddedBytes.length,
    trailing_bytes: paddedBytes.length - built.fullSize,
    superblock_checksum: { valid: true, computed_sum: 0 },
    directory_count: 1,
    file_count: 1,
    symlink_count: 1,
    special_node_count: 1,
  });
  expect(occurrence("current")?.link_target).toEqual({
    text: "/etc/version",
    hex: Buffer.from("/etc/version").toString("hex"),
  });
  expect(
    inventory.limitations.some((line) => line.includes("trailing byte")),
  ).toBe(false);
  expect(
    inventory.limitations.some((line) =>
      line.includes("omitted character-device"),
    ),
  ).toBe(true);
});

it("retains the ar prefix and exact reader-limit recovery through public inspection", async () => {
  const path = await fixturePath(
    "archive.a",
    arArchive([
      { name: "first.o", data: Buffer.from("first") },
      { name: "second.o", data: Buffer.from("second") },
    ]),
  );
  const withHeaders = (header_count: number) =>
    inspectArtifact(path, { artifact_limits: { ar: { header_count } } });
  const refused = await withHeaders(1);
  expect(refused).toMatchObject({
    code: "resource_constraint",
    details: {
      reader_limit: {
        parameter: "artifact_limits.ar.header_count",
        effective_value: 1,
      },
    },
  });
  expect(refused).toHaveProperty("details.partial_observation");
  const partial = (refused as { details: { partial_observation: unknown } })
    .details.partial_observation;
  const prefix = artifactInventoryResultSchema.parse(
    parseEvidence(partial).normalized_result,
  );
  expect(prefix.coverage.status).toBe("unknown");
  const first = prefix.occurrences.find(
    (row) => row.logical_path === "first.o",
  );
  expect(first?.hash_status).toBe("verified");
  expect(
    prefix.nodes.find((node) => node.artifact_id === first?.artifact_id)
      ?.sha256,
  ).toBe(sha256(Buffer.from("first")));
  expect(
    prefix.occurrences.some((row) => row.logical_path === "second.o"),
  ).toBe(false);
  const { occurrence } = inspectionOf(await withHeaders(2));
  for (const member of ["first.o", "second.o"])
    expect(occurrence(member)?.hash_status).toBe("verified");
});

it("routes an MCUboot payload to open_binary only when its bytes are readable", async () => {
  const inspected = await inspectBytes(
    "zephyr.signed.bin",
    buildMcubootImage({ loadAddress: 0x0802_0000 }),
  );
  expect(inspected.format).toBe("mcuboot");
  expect(inspected.probes).toEqual([
    expect.objectContaining({
      operation: "open_binary",
      authority: "native-analysis-provider",
      rationale: expect.stringMatching(
        /payload\.bin[\s\S]*raw-binary[\s\S]*ih_load_addr/u,
      ),
    }),
  ]);
  for (const [file, flags] of [
    ["zephyr.enc.bin", 0x04],
    ["zephyr.lzma.bin", 0x0200],
  ] as const)
    expect(
      await inspectBytes(file, buildMcubootImage({ flags })),
    ).toMatchObject({ format: "mcuboot", probes: [] });
});

it("routes a plain Beken RBL payload to open_binary and omits the probe when encrypted, compressed or unknown", async () => {
  const directory = await createTestTempDirectory("rea-beken-rbl-boundary-");
  const plainPayload = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const plainPath = await writeBytes("app.rbl", () =>
    buildBekenRblImage({ payload: plainPayload }),
  )(directory);
  const plainEvidence = parseEvidence(
    await runProviderAnalysis(plainPath, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const plainInspection = artifactInspectionResultSchema.parse(
    plainEvidence.normalized_result,
  );
  expect(plainInspection.subject.root_format).toBe("beken-rbl");
  expect(plainInspection.next_probes).toEqual([
    expect.objectContaining({
      operation: "open_binary",
      authority: "native-analysis-provider",
      rationale: expect.stringMatching(/payload\.bin[\s\S]*raw-binary/u),
    }),
  ]);

  const encryptedPath = await writeBytes("enc.rbl", () =>
    buildBekenRblImage({ encryptionId: 2 }),
  )(directory);
  const encryptedInspection = artifactInspectionResultSchema.parse(
    parseEvidence(
      await runProviderAnalysis(encryptedPath, "inspect_artifact", {}).then(
        projectCliAnalysisResult,
      ),
    ).normalized_result,
  );
  expect(encryptedInspection.subject.root_format).toBe("beken-rbl");
  expect(encryptedInspection.next_probes).toEqual([]);

  const compressedPath = await writeBytes("gzip.rbl", () =>
    buildBekenRblImage({ compressionId: 1 }),
  )(directory);
  const compressedInspection = artifactInspectionResultSchema.parse(
    parseEvidence(
      await runProviderAnalysis(compressedPath, "inspect_artifact", {}).then(
        projectCliAnalysisResult,
      ),
    ).normalized_result,
  );
  expect(compressedInspection.subject.root_format).toBe("beken-rbl");
  expect(compressedInspection.next_probes).toEqual([]);

  const badPath = await writeBytes("bad.rbl", () =>
    buildBekenRblImage({ payloadCrc32: 0xbad0_0001, rawHash: 0x1234_5678 }),
  )(directory);
  const badInspection = artifactInspectionResultSchema.parse(
    parseEvidence(
      await runProviderAnalysis(badPath, "inspect_artifact", {
        integrity_policy: "record-and-continue",
      }).then(projectCliAnalysisResult),
    ).normalized_result,
  );
  expect(badInspection.contradictions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        algorithm: "crc32",
        declared_crc32: "bad00001",
      }),
      expect.objectContaining({
        algorithm: "fnv1a-32",
        declared_fnv1a32: "12345678",
      }),
    ]),
  );
});
