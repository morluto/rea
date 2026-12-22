import { sha256 } from "../../../support/sha256.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../../../src/domain/artifactGraph.js";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { amigaLoadFile } from "../../../../src/domain/amigaHunk.fixture.js";
import { im4p } from "../../../../src/domain/apple/image4.fixture.js";
import { applePefContainer } from "../../../../src/domain/apple/pef.fixture.js";
import { bfltFile } from "../../../../src/domain/bfltExecutable.fixture.js";
import {
  gameBoyRom,
  gbaRom,
} from "../../../../src/domain/handheldRom.fixture.js";
import { luaBytecodeChunk } from "../../../../src/domain/luaBytecode.fixture.js";
import { megaDriveRom } from "../../../../src/domain/megaDriveRom.fixture.js";
import { mqlProgram } from "../../../../src/domain/mqlProgram.fixture.js";
import { n64RomImage } from "../../../../src/domain/n64Rom.fixture.js";
import { XNB_FIXTURE_READER, xnb } from "../../../../src/domain/xnb.fixture.js";
import { psxExe } from "../../../../src/domain/psxExe.fixture.js";
import { windowsShortcutBytes } from "../../../fixtures/binaryDiagnostics/windowsShortcut.js";
import { prefetchFixture } from "../../../../src/artifacts/windows/Prefetch.fixture.js";
import { baml, bamlDocument, knownType } from "../../../fixtures/baml.js";
import { createSqliteDatabaseFixture } from "../../../fixtures/sqlite/database.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { evtxLog } from "../../../fixtures/evtxLog.js";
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

const inspect = async (path: string) => {
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  expect(
    inspection.unexplored_branches.map(({ next_probe }) => next_probe),
  ).toEqual(inspection.next_probes);
  const identity = evidence.subject?.identity;
  return {
    format: inspection.subject.root_format,
    subject: identity?.kind === "file" ? identity.format : identity?.kind,
    probes: inspection.next_probes.map(({ operation, authority }) => ({
      operation,
      authority,
    })),
  };
};

const writeBytes =
  (file: string, bytes: () => Uint8Array) =>
  async (directory: string): Promise<string> => {
    const path = join(directory, file);
    await writeFile(path, bytes());
    return path;
  };

it.each([
  {
    name: "an EVTX log under a misleading extension",
    create: writeBytes("capture.data", () => evtxLog(1)),
    format: "evtx",
    operation: "inspect_evtx_archive",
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

    expect(await inspect(path)).toEqual({
      format,
      subject: format,
      probes: [{ operation, authority: "artifact-bytes" }],
    });
  },
);

it("inventories a Prefetch header through the public artifact route", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = join(directory, "GOOGLE.EXE-1.pf");
  await writeFile(path, prefetchFixture({ version: "23" }));

  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  expect(inspection.subject.root_format).toBe("windows-prefetch");
  expect(evidence.subject?.identity).toMatchObject({
    kind: "file",
    format: "windows-prefetch",
  });
});

it("keeps bytes that only resemble a pyc frame unsupported", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = join(directory, "data.pyc");
  await writeFile(path, Buffer.from([0x01, 0x00, 0x0d, 0x0a, 0, 0, 0, 0]));

  await expect(
    runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  ).resolves.toMatchObject({ code: "target_unavailable" });
});

it("inventories a plain ar archive and its members", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = join(directory, "libhello.a");
  await writeFile(
    path,
    arArchive([{ name: "hello.o", data: Buffer.from("object") }]),
  );

  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  expect(inspection.subject.root_format).toBe("ar");
  expect(
    inspection.substeps[0]?.evidence.normalized_result.occurrences,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ logical_path: "hello.o" }),
    ]),
  );
});

it("inventories an Amiga Hunk load file without a follow-up probe", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = await writeBytes("program.hunk", () =>
    amigaLoadFile({
      hunks: [{ type: "code", bytes: Buffer.from([0x4e, 0x75, 0x00, 0x00]) }],
    }),
  )(directory);

  expect(await inspect(path)).toEqual({
    format: "amiga-hunk",
    subject: "amiga-hunk",
    probes: [],
  });
});

it("inventories an Image4 IM4P payload", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = join(directory, "kernelcache.im4p");
  await writeFile(path, im4p({ payload: Buffer.from("kernel-bytes") }));
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  expect(inspection.subject.root_format).toBe("apple-img4");
  const inventory = inspection.substeps[0]?.evidence.normalized_result;
  expect(
    inventory?.occurrences.some((row) => row.logical_path === "payload"),
  ).toBe(true);
});

it("inventories a Classic Mac OS PEF container and decodes CFM loader tables", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = join(directory, "ClassicApp");
  await writeFile(path, applePefContainer());
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  expect(inspection.subject.root_format).toBe("apple-pef");
  const inventory = inspection.substeps[0]?.evidence.normalized_result;
  expect(
    inventory?.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "apple-pef",
    architecture: "pwpc",
    loader: {
      imported_library_count: 2,
      total_imported_symbol_count: 3,
      exported_symbol_count: 2,
    },
  });
  expect(
    inventory?.occurrences.some(
      (row) => row.logical_path === "sections/0-code-text.bin",
    ),
  ).toBe(true);
});

it.each(["ex4", "ex5"] as const)(
  "inventories a MetaTrader %s program's header and stored ranges",
  async (container) => {
    const directory = await createTestTempDirectory("rea-standalone-format-");
    const path = await writeBytes(`Expert.${container}`, () =>
      mqlProgram({
        container,
        resources: [{ name: "res\\Close.bmp", payload: Buffer.from("bitmap") }],
      }),
    )(directory);
    const evidence = parseEvidence(
      await runProviderAnalysis(path, "inspect_artifact", {}).then(
        projectCliAnalysisResult,
      ),
    );
    const inspection = artifactInspectionResultSchema.parse(
      evidence.normalized_result,
    );
    expect(inspection.subject.root_format).toBe("mql-program");
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(
      inventory.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "mql-program",
      container,
      program_type: "expert",
      properties: { link: { state: "declared", text: "https://example.test" } },
    });
    expect(inventory.occurrences.map((row) => row.logical_path).sort()).toEqual(
      [".", "body.stored", "resources/0000.stored"],
    );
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
    const directory = await createTestTempDirectory("rea-mql-tail-");
    const path = await writeBytes("Program.ex5", () => bytes)(directory);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(
        await runProviderAnalysis(path, "inspect_artifact", {}).then(
          projectCliAnalysisResult,
        ),
      ).normalized_result,
    );
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(inventory.coverage.status).toBe(nonzero ? "unknown" : "complete");
    expect(inspection.coverage.status).toBe(
      nonzero ? "partial" : "complete-within-substeps",
    );
    expect(inventory.occurrences).toHaveLength(3);
    expect(
      inventory.occurrences.find(
        (row) => row.logical_path === "resources/0000.stored",
      )?.hash_status,
    ).toBe("verified");
    if (nonzero)
      expect(inventory.limitations).toContain(
        `6 non-NUL byte(s) outside the MQL resource slots, the first at offset ${String(original.length)}, were not exposed as entries.`,
      );
  },
);

it("classifies a synthetic Mega Drive ROM", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = await writeBytes("game.bin", () => megaDriveRom())(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe("mega-drive-rom");
});

it("inventories a precompiled Lua chunk as lua-bytecode", async () => {
  const directory = await createTestTempDirectory("rea-lua-bytecode-");
  const path = await writeBytes("game.luac", () =>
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
  )(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe("lua-bytecode");
  const inventory = inspection.substeps[0]?.evidence.normalized_result;
  expect(
    inventory?.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "lua-bytecode",
    version: "5.3",
    endianness: "little",
    prototype_count: 2,
    max_depth: 1,
    source: "@game.lua",
    trailing_bytes: 0,
  });
  expect(
    inventory?.occurrences.find(
      (row) => row.logical_path === "prototypes/0001/code.bin",
    )?.format_metadata,
  ).toMatchObject({
    kind: "lua-bytecode-entry",
    prototype: 1,
    parent: 0,
    depth: 1,
    instructions: 1,
    parameters: 1,
  });
});

it("inventories a Nintendo 64 ROM in any byte order as n64-rom", async () => {
  const directory = await createTestTempDirectory("rea-n64-rom-");
  const path = await writeBytes(
    "game.v64",
    () => n64RomImage({ order: "v64" }).encoded,
  )(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe("n64-rom");
  expect(inspection.next_probes).toEqual([]);
  const inventory = inspection.substeps[0]?.evidence.normalized_result;
  expect(
    inventory?.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "n64-rom",
    source_order: "v64",
    cic: "6102/7101",
    boot_address: 0x8000_0400,
    crc: { status: "match" },
  });
  expect(
    inventory?.occurrences.find((row) => row.logical_path === "program.z64")
      ?.format_metadata,
  ).toMatchObject({
    kind: "n64-rom-entry",
    role: "program",
    source_order: "v64",
    decoded: true,
  });
});

it("names the type readers of an XNB asset through the public artifact route", async () => {
  const directory = await createTestTempDirectory("rea-xnb-");
  const path = await writeBytes("sprite.xnb", () => xnb())(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe("xnb");
  const inventory = inspection.substeps[0]?.evidence.normalized_result;
  expect(
    inventory?.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "xnb",
    type_readers: [{ name: XNB_FIXTURE_READER, version: 0 }, {}],
  });
});

it.each([
  ["an uncompressed", {}, 10, "complete"],
  ["an LZX-compressed", { flags: 0x80 }, 14, "unknown"],
  ["an LZ4-compressed", { flags: 0x40 }, 14, "unknown"],
] as const)(
  "extracts the stored payload of %s XNB asset through the public artifact route",
  async (_, options, headerBytes, coverage) => {
    const directory = await createTestTempDirectory("rea-xnb-extract-");
    const image = xnb(options);
    const path = await writeBytes("sprite.xnb", () => image)(directory);
    const output = join(directory, "out");
    const { normalized_result } = parseEvidence(
      await runProviderAnalysis(path, "extract_artifact", {
        output_root: output,
      }).then(projectCliAnalysisResult),
    );
    const extraction = artifactExtractionResultSchema.parse(normalized_result);

    expect(extraction.coverage.status).toBe(coverage);
    expect(extraction.artifacts.map((row) => row.relative_path)).toEqual([
      "payload.bin",
    ]);
    expect(
      (await readFile(join(output, "payload.bin"))).equals(
        image.subarray(headerBytes),
      ),
    ).toBe(true);
  },
);

it("applies the caller's manifest limit when extracting an XNB asset", async () => {
  const directory = await createTestTempDirectory("rea-xnb-limit-");
  const path = await writeBytes("sprite.xnb", () => xnb())(directory);
  const { normalized_result } = parseEvidence(
    await runProviderAnalysis(path, "extract_artifact", {
      output_root: join(directory, "out"),
      artifact_limits: { xnb: { manifest_bytes: 16 } },
    }).then(projectCliAnalysisResult),
  );
  const extraction = artifactExtractionResultSchema.parse(normalized_result);

  expect(extraction.effective_limits?.xnb).toEqual({ manifest_bytes: 16 });
  expect(extraction.coverage.status).toBe("unknown");
  expect(extraction.limitations).toContainEqual(
    expect.stringContaining(
      "artifact_limits.xnb.manifest_bytes allows 16 bytes",
    ),
  );
});

it("inventories a PS-X EXE as psx-exe without executing it", async () => {
  const directory = await createTestTempDirectory("rea-psx-exe-");
  const path = await writeBytes("SLUS_000.01", () => psxExe())(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe("psx-exe");
  const inventory = inspection.substeps[0]?.evidence.normalized_result;
  expect(
    inventory?.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "psx-exe",
    initial_pc: 0x8001_0080,
    text: { address: 0x8001_0000, size: 0x1000 },
    region: "north-america",
    size_agrees: true,
  });
  expect(
    inventory?.occurrences.find((row) => row.logical_path === "text.bin")
      ?.format_metadata,
  ).toEqual({ kind: "psx-exe-entry", role: "text", load_address: 0x8001_0000 });
});

it.each([
  {
    name: "game.gbc",
    bytes: () => gameBoyRom({ cgbFlag: 0x80, badGlobalChecksum: true }),
    format: "game-boy-rom",
    root: {
      kind: "game-boy-rom",
      cgb: "compatible",
      global_checksum: { status: "mismatch" },
    },
    entry: { kind: "game-boy-rom-entry", role: "program" },
  },
  {
    name: "game.gba",
    bytes: () => gbaRom(),
    format: "gba-rom",
    root: { kind: "gba-rom", complement_check: { status: "match" } },
    entry: { kind: "gba-rom-entry", role: "program" },
  },
])("inventories $name as $format without executing it", async (row) => {
  const directory = await createTestTempDirectory("rea-handheld-rom-");
  const path = await writeBytes(row.name, row.bytes)(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe(row.format);
  const inventory = inspection.substeps[0]?.evidence.normalized_result;
  expect(
    inventory?.occurrences.find((occurrence) => occurrence.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject(row.root);
  expect(
    inventory?.occurrences.find(
      (occurrence) => occurrence.logical_path === "program.bin",
    )?.format_metadata,
  ).toMatchObject(row.entry);
});

it("routes a bFLT executable's text segment to open_binary", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = await writeBytes("app.flt", () =>
    bfltFile({ text: Buffer.alloc(16), entry: 0x44 }),
  )(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe("bflt");
  expect(inspection.next_probes).toEqual([
    expect.objectContaining({
      operation: "open_binary",
      authority: "native-analysis-provider",
      rationale: expect.stringMatching(
        /text\.bin[\s\S]*raw-binary[\s\S]*0x44/u,
      ),
    }),
  ]);
  expect(inspection.next_probes[0]?.rationale).toContain("base_address");
  expect(inspection.next_probes[0]?.rationale).toMatch(
    /bFLT header, not code/u,
  );
});

it("routes an ESP flash dump with a populated NVS partition to inspect_esp_nvs", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const path = await writeBytes("flash.bin", () =>
    espFlashDump({
      bootloader: {
        at: 0,
        bytes: espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS }),
      },
      parts: [{ at: 0x9000, bytes: espNvsPartition() }],
    }),
  )(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe("esp-flash-image");
  expect(inspection.next_probes).toEqual([
    expect.objectContaining({
      operation: "inspect_esp_nvs",
      authority: "artifact-bytes",
      rationale: expect.stringContaining("partition_offset 36864"),
    }),
  ]);
});

it("inventories a synthetic Linux romfs image regardless of file extension", async () => {
  const directory = await createTestTempDirectory("rea-romfs-standalone-");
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
  const path = await writeBytes("rootfs.bin", () => paddedBytes)(directory);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );

  expect(inspection.subject.root_format).toBe("romfs");
  const inventory = inspection.substeps[0]?.evidence.normalized_result;
  expect(
    inventory?.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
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
  expect(
    inventory?.occurrences.find((row) => row.logical_path === "current")
      ?.link_target,
  ).toEqual({
    text: "/etc/version",
    hex: Buffer.from("/etc/version").toString("hex"),
  });
  expect(
    inventory?.limitations.some((line) => line.includes("trailing byte")),
  ).toBe(false);
  expect(
    inventory?.limitations.some((line) =>
      line.includes("omitted character-device"),
    ),
  ).toBe(true);
});

it("retains the ar prefix and exact reader-limit recovery through public inspection", async () => {
  const directory = await createTestTempDirectory("rea-ar-admission-");
  const path = join(directory, "archive.a");
  await writeFile(
    path,
    arArchive([
      { name: "first.o", data: Buffer.from("first") },
      { name: "second.o", data: Buffer.from("second") },
    ]),
  );
  const refused = projectCliAnalysisResult(
    await runProviderAnalysis(path, "inspect_artifact", {
      artifact_limits: { ar: { header_count: 1 } },
    }),
  );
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
  const evidence = parseEvidence(
    projectCliAnalysisResult(
      await runProviderAnalysis(path, "inspect_artifact", {
        artifact_limits: { ar: { header_count: 2 } },
      }),
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  const source = inspection.substeps.find(
    (step) => step.operation === "inventory_artifact",
  )?.evidence;
  const inventory = artifactInventoryResultSchema.parse(
    source?.normalized_result,
  );
  expect(
    inventory.occurrences.some(
      (row) => row.logical_path === "first.o" && row.hash_status === "verified",
    ),
  ).toBe(true);
  expect(
    inventory.occurrences.some(
      (row) =>
        row.logical_path === "second.o" && row.hash_status === "verified",
    ),
  ).toBe(true);
});

it("routes an unencrypted MCUboot image payload to open_binary and omits the probe when encrypted", async () => {
  const directory = await createTestTempDirectory("rea-standalone-format-");
  const plainPath = await writeBytes("zephyr.signed.bin", () =>
    buildMcubootImage({ loadAddress: 0x0802_0000 }),
  )(directory);
  const plainEvidence = parseEvidence(
    await runProviderAnalysis(plainPath, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const plainInspection = artifactInspectionResultSchema.parse(
    plainEvidence.normalized_result,
  );
  expect(plainInspection.subject.root_format).toBe("mcuboot");
  expect(plainInspection.next_probes).toEqual([
    expect.objectContaining({
      operation: "open_binary",
      authority: "native-analysis-provider",
      rationale: expect.stringMatching(
        /payload\.bin[\s\S]*raw-binary[\s\S]*ih_load_addr/u,
      ),
    }),
  ]);

  const encryptedPath = await writeBytes("zephyr.enc.bin", () =>
    buildMcubootImage({ flags: 0x04 }),
  )(directory);
  const encryptedEvidence = parseEvidence(
    await runProviderAnalysis(encryptedPath, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const encryptedInspection = artifactInspectionResultSchema.parse(
    encryptedEvidence.normalized_result,
  );
  expect(encryptedInspection.subject.root_format).toBe("mcuboot");
  expect(encryptedInspection.next_probes).toEqual([]);

  const compressedPath = await writeBytes("zephyr.lzma.bin", () =>
    buildMcubootImage({ flags: 0x0200 }),
  )(directory);
  const compressedEvidence = parseEvidence(
    await runProviderAnalysis(compressedPath, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const compressedInspection = artifactInspectionResultSchema.parse(
    compressedEvidence.normalized_result,
  );
  expect(compressedInspection.subject.root_format).toBe("mcuboot");
  expect(compressedInspection.next_probes).toEqual([]);
});
