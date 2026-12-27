import { describe, expect, it } from "vitest";

import {
  NDS_FIXTURE,
  ndsDirectoryChainFnt,
  ndsRomFixture,
  resealNdsHeader,
} from "./ndsRom.fixture.js";
import { recognizeArtifactFormat } from "./artifactFormatRecognition.js";
import {
  hasNdsHeader,
  NDS_DIRECTORY_DEPTH_LIMIT,
  NDS_LIMITATION_EXAMPLES,
  NDS_MAX_DIRECTORY_DEPTH,
  NDS_PATH_BYTES_LIMIT,
  ndsCrc16,
  ndsTableReadRange,
  parseNdsHeader,
  parseNdsLayout,
  type NdsTables,
} from "./ndsRom.js";
import { ParseFailureError } from "./parseFailure.js";

const tablesOf = (rom: Buffer): NdsTables => {
  const header = parseNdsHeader(rom).metadata;
  const slice = (table: { offset: number; length: number }) =>
    rom.subarray(table.offset, table.offset + table.length);
  return {
    fnt: slice(header.fnt),
    fat: slice(header.fat),
    arm9Overlays: slice(header.arm9_overlay_table),
    arm7Overlays: slice(header.arm7_overlay_table),
    unreadableArea: rom.subarray(0x1000, 0x4000),
  };
};

const layoutOf = (rom: Buffer) =>
  parseNdsLayout(parseNdsHeader(rom), tablesOf(rom), rom.length);

describe("DS cartridge header", () => {
  it("computes CRC-16/MODBUS", () => {
    expect(ndsCrc16(Buffer.from("123456789", "latin1"))).toBe(0x4b37);
  });

  it("recognizes the synthetic ROM by its logo CRC and checksum", () => {
    const rom = ndsRomFixture();
    expect(hasNdsHeader(rom)).toBe(true);
    expect(
      recognizeArtifactFormat({
        prefix: rom.subarray(0, 4096),
        fileSize: rom.length,
        espFlashLayout: false,
      }),
    ).toMatchObject({ state: "recognized", format: "nds" });
  });

  it("requires a complete matching header checksum when the logo bytes differ", () => {
    const rom = ndsRomFixture();
    expect(hasNdsHeader(rom.subarray(0, 0x15d))).toBe(false);
    rom[0xc0] = rom[0xc0]! ^ 1;
    expect(hasNdsHeader(rom)).toBe(false);
    resealNdsHeader(rom);
    expect(hasNdsHeader(rom.subarray(0, 0x15e))).toBe(false);
    expect(hasNdsHeader(rom.subarray(0, 0x15f))).toBe(false);
    expect(hasNdsHeader(rom.subarray(0, 0x160))).toBe(true);
  });

  it("recognizes homebrew whose logo area holds other bytes when both checksums match", () => {
    const rom = ndsRomFixture();
    rom.fill(0xe1, 0xc0, 0x15c);
    rom.writeUInt16LE(ndsCrc16(rom.subarray(0xc0, 0x15c)), 0x15c);
    rom.write("HOMEBREW", 0, "latin1");
    expect(hasNdsHeader(rom)).toBe(false);
    resealNdsHeader(rom);
    expect(hasNdsHeader(rom)).toBe(true);
    expect(hasNdsHeader(rom.subarray(0, 0x15f))).toBe(false);
    expect(hasNdsHeader(rom.subarray(0, 0x160))).toBe(true);
    const { metadata, limitations } = parseNdsHeader(rom);
    expect(metadata.logo_crc.declared).toBe(metadata.logo_crc.computed);
    expect(limitations).toEqual([]);
    rom[0x12] = 1;
    expect(hasNdsHeader(resealNdsHeader(rom))).toBe(false);
  });

  it("does not claim bytes whose stored logo CRC is neither 0xCF56 nor computed", () => {
    const rom = ndsRomFixture();
    rom.writeUInt16LE(0x1234, 0x15c);
    expect(hasNdsHeader(resealNdsHeader(rom))).toBe(false);
    expect(hasNdsHeader(Buffer.alloc(0x200))).toBe(false);
  });

  it("reports identity, CPU binaries and table locations as declared", () => {
    const { metadata, limitations } = parseNdsHeader(ndsRomFixture());
    expect(limitations).toEqual([]);
    expect(metadata).toMatchObject({
      title: "REA TEST",
      game_code: "REAE",
      maker_code: "01",
      unit: "nds",
      rom_version: 1,
      arm9: {
        rom_offset: NDS_FIXTURE.arm9.offset,
        entry_address: NDS_FIXTURE.arm9.entry,
        ram_address: NDS_FIXTURE.arm9.ram,
        size: NDS_FIXTURE.arm9.size,
      },
      arm7: {
        rom_offset: NDS_FIXTURE.arm7.offset,
        size: NDS_FIXTURE.arm7.size,
      },
      fnt: { offset: NDS_FIXTURE.fnt, length: NDS_FIXTURE.fntSize },
      logo_crc: { declared: 0xcf56, computed: 0xcf56 },
    });
    expect(metadata.header_crc.declared).toBe(metadata.header_crc.computed);
  });

  it("reports nonzero reserved header bytes and marks coverage unknown", () => {
    const rom = ndsRomFixture();
    rom[0x15] = 0x42;
    rom[0x1b] = 0x7f;
    resealNdsHeader(rom);
    const { limitations } = parseNdsHeader(rom);
    expect(limitations).toEqual([
      "DS header reserved bytes at 0x0015..0x001b contain 2 nonzero byte(s), the first at offset 0x15; they are not interpreted.",
    ]);
    expect(layoutOf(rom)).toMatchObject({
      complete: false,
      limitations: [
        "DS header reserved bytes at 0x0015..0x001b contain 2 nonzero byte(s), the first at offset 0x15; they are not interpreted.",
      ],
    });
  });

  it("reports a header CRC mismatch as a limitation, not a refusal", () => {
    const rom = ndsRomFixture();
    rom.writeUInt16LE(rom.readUInt16LE(0x15e) ^ 0xffff, 0x15e);
    expect(hasNdsHeader(rom)).toBe(true);
    const { metadata, limitations } = parseNdsHeader(rom);
    expect(metadata.header_crc.declared).not.toBe(metadata.header_crc.computed);
    expect(limitations).toEqual([
      expect.stringContaining("DS header CRC does not match"),
    ]);
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toEqual([
      expect.stringContaining("header fields may be corrupt"),
    ]);
  });

  it("reports a non-printable byte in a header text field with its raw bytes", () => {
    const rom = ndsRomFixture();
    rom[3] = 0x01;
    rom[0x11] = 0x80;
    const { metadata, limitations } = parseNdsHeader(rom);
    expect(metadata.title).toBe("REA?TEST");
    expect(metadata.maker_code).toBe("0?");
    expect(limitations).toContainEqual(
      "DS header title at 0x0000 is not clean NUL-padded ASCII; raw bytes 52 45 41 01 54 45 53 54 00 00 00 00; the shown text replaces unprintable bytes with ? and drops bytes after the first NUL.",
    );
    expect(limitations).toContainEqual(
      "DS header maker_code at 0x0010 is not clean NUL-padded ASCII; raw bytes 30 80; the shown text replaces unprintable bytes with ? and drops bytes after the first NUL.",
    );
    expect(limitations).toContainEqual(
      expect.stringContaining("DS header CRC does not match"),
    );
  });

  it("reports non-zero bytes after a NUL in a header text field with its raw bytes", () => {
    const rom = ndsRomFixture();
    rom[10] = 0x58;
    rom[0x0e] = 0x00;
    const { metadata, limitations } = parseNdsHeader(rom);
    expect(metadata.title).toBe("REA TEST");
    expect(metadata.game_code).toBe("RE");
    expect(limitations).toContainEqual(
      "DS header title at 0x0000 is not clean NUL-padded ASCII; raw bytes 52 45 41 20 54 45 53 54 00 00 58 00; the shown text replaces unprintable bytes with ? and drops bytes after the first NUL.",
    );
    expect(limitations).toContainEqual(
      "DS header game_code at 0x000c is not clean NUL-padded ASCII; raw bytes 52 45 00 45; the shown text replaces unprintable bytes with ? and drops bytes after the first NUL.",
    );
    expect(limitations).toContainEqual(
      expect.stringContaining("DS header CRC does not match"),
    );
  });

  it.each([0x15e, 0x15f, 0x160, 0x1ff])(
    "recognizes a %i-byte cartridge header and reports its missing bytes",
    (size) => {
      const prefix = ndsRomFixture().subarray(0, size);
      expect(
        recognizeArtifactFormat({
          prefix,
          fileSize: size,
          espFlashLayout: false,
        }),
      ).toMatchObject({ state: "recognized", format: "nds" });
      expect(() => parseNdsHeader(prefix)).toThrow(
        expect.objectContaining({
          failure: expect.objectContaining({
            kind: "truncated",
            format: "nds",
            offset: 0,
            field: "header",
            extent: { availableBytes: size, requiredBytes: 0x200 },
          }),
        }),
      );
    },
  );

  it("refuses an unknown unit code as malformed", () => {
    const rom = ndsRomFixture();
    rom[0x12] = 1;
    expect(() => parseNdsHeader(rom)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "malformed",
          field: "unit_code",
        }),
      }),
    );
  });
});

describe("DS ROM layout", () => {
  it("lists binaries, the overlay and named files with their ranges", () => {
    const layout = layoutOf(ndsRomFixture());
    expect(layout.complete).toBe(true);
    expect(layout.limitations).toEqual([]);
    expect(
      layout.regions.map(({ path, offset, length }) => ({
        path,
        offset,
        length,
      })),
    ).toEqual([
      { path: "arm9.bin", offset: 0x4000, length: 0x100 },
      { path: "arm7.bin", offset: 0x4100, length: 0x80 },
      { path: "overlays/arm9/overlay_0000.bin", offset: 0x4200, length: 0x40 },
      { path: "data/readme.txt", offset: 0x4240, length: 30 },
      { path: "data/data/a.bin", offset: 0x425e, length: 8 },
    ]);
    expect(layout.metadata).toMatchObject({
      file_count: 3,
      directory_count: 2,
      arm9_overlay_count: 1,
      arm7_overlay_count: 0,
    });
    expect(layout.regions[2]?.metadata.overlay).toMatchObject({
      overlay_id: 0,
      ram_address: 0x0210_0000,
      ram_size: 0x40,
      bss_size: 0x10,
    });
  });

  it("accepts a ROM with an empty overlay table", () => {
    const layout = layoutOf(ndsRomFixture({ overlays: false }));
    expect(layout.complete).toBe(true);
    expect(layout.metadata.arm9_overlay_count).toBe(0);
    expect(layout.regions.map((region) => region.path)).toContain(
      "fat/00000.bin",
    );
  });

  it("reports nonzero bytes in the cartridge unreadable area", () => {
    const rom = ndsRomFixture();
    rom.write("HIDDEN", 0x1000, "latin1");
    rom[0x3fff] = 1;
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toEqual([
      "7 nonzero byte(s) in the DS cartridge unreadable area, the first at offset 4096, were not exposed as entries.",
    ]);
  });

  it("does not report declared bytes inside the cartridge unreadable area", () => {
    const rom = ndsRomFixture();
    rom.write("HIDDEN", 0x1000, "latin1");
    rom[0x1006] = 1;
    rom.writeUInt32LE(0x1000, 0x20);
    rom.writeUInt32LE(6, 0x2c);
    const layout = layoutOf(resealNdsHeader(rom));
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toEqual([
      "1 nonzero byte(s) in the DS cartridge unreadable area, the first at offset 4102, were not exposed as entries.",
    ]);
  });

  it("leaves coverage unknown when the declared header extends past the file", () => {
    const rom = ndsRomFixture();
    rom.writeUInt32LE(0x1_0000, 0x84);
    resealNdsHeader(rom);
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toContain(
      `DS header_size 65536 extends past the ${String(rom.length)}-byte file; the header area beyond the file was not read.`,
    );
  });

  it("accepts a declared header size equal to the file length", () => {
    const rom = ndsRomFixture();
    rom.writeUInt32LE(rom.length, 0x84);
    resealNdsHeader(rom);
    expect(layoutOf(rom).complete).toBe(true);
  });

  it("reports a payload appended past the declared cartridge capacity", () => {
    const base = ndsRomFixture();
    const capacity = 128 * 1024;
    const payload = Buffer.from("REA-APPENDED-PAYLOAD", "latin1");
    const rom = Buffer.concat([
      base,
      Buffer.alloc(capacity - base.length, 0xff),
      payload,
    ]);
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toEqual([
      `${String(payload.length)} byte(s) after the declared ${String(capacity)}-byte cartridge capacity, starting at offset ${String(capacity)}, were not exposed as entries.`,
    ]);
    expect(layout.regions.map(({ path }) => path)).toEqual([
      "arm9.bin",
      "arm7.bin",
      "overlays/arm9/overlay_0000.bin",
      "data/readme.txt",
      "data/data/a.bin",
    ]);
  });

  it.each([
    ["DREA", false],
    ["KREA", true],
  ] as const)(
    "bounds DSi-only game code %s when it denotes a cartridge",
    (code, complete) => {
      const base = ndsRomFixture();
      base[0x12] = 3;
      base.write(code, 0x0c, "latin1");
      resealNdsHeader(base);
      const capacity = 128 * 1024;
      const layout = layoutOf(
        Buffer.concat([
          base,
          Buffer.alloc(capacity - base.length, 0xff),
          Buffer.of(0x21),
        ]),
      );
      expect(layout.complete).toBe(complete);
      expect(layout.limitations).toEqual(
        complete
          ? []
          : [
              "1 byte(s) after the declared 131072-byte cartridge capacity, starting at offset 131072, were not exposed as entries.",
            ],
      );
    },
  );

  it.each([
    // Untrimmed: 0xFF from the used size up to the 128 KiB chip.
    ["an untrimmed dump padded to the cartridge capacity", 128 * 1024],
    ["a trimmed dump that keeps the signature after the used area", null],
  ])("keeps %s complete", (_name, size) => {
    const base = ndsRomFixture();
    const tail = size === null ? 0x88 : size - base.length;
    const layout = layoutOf(Buffer.concat([base, Buffer.alloc(tail, 0xff)]));
    expect(layout.limitations).toEqual([]);
    expect(layout.complete).toBe(true);
  });

  it("omits a FAT entry that ends past the file and reports it", () => {
    const rom = ndsRomFixture();
    rom.writeUInt32LE(rom.length + 100, NDS_FIXTURE.fat + 2 * 8 + 4);
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.regions.map((region) => region.path)).not.toContain(
      "data/data/a.bin",
    );
    expect(layout.limitations).toContainEqual(
      expect.stringContaining("DS FAT entry 2 spans"),
    );
    expect(layout.limitations).toHaveLength(1);
  });

  it("reports unknown coverage when the FNT main table is truncated", () => {
    const rom = ndsRomFixture();
    const fnt = Buffer.alloc(9);
    fnt.writeUInt32LE(8, 0);
    fnt.writeUInt16LE(2, 6);
    const layout = parseNdsLayout(
      parseNdsHeader(rom),
      { ...tablesOf(rom), fnt },
      rom.length,
    );
    expect(layout.complete).toBe(false);
    expect(layout.metadata.directory_count).toBe(1);
    expect(layout.limitations).toContain(
      "DS FNT main table is missing 1 of its 2 declared directory rows.",
    );
    expect(layout.limitations).toContain(
      "DS FNT root subtable starts inside the declared main table.",
    );
  });

  it("stops at a directory loop instead of walking it again", () => {
    const rom = ndsRomFixture();
    const dataSub = NDS_FIXTURE.fnt + rom.readUInt32LE(NDS_FIXTURE.fnt + 8);
    const loop = Buffer.concat([
      Buffer.from([0x80 | 4]),
      Buffer.from("back", "latin1"),
      Buffer.from([0x00, 0xf0, 0]),
    ]);
    loop.copy(rom, dataSub);
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toContainEqual(
      expect.stringContaining(
        "DS FNT directory 61440 is reached more than once",
      ),
    );
    expect(layout.metadata.directory_count).toBe(2);
  });

  it("lists a file whose name is not a portable segment by its ID", () => {
    const rom = ndsRomFixture();
    const rootSub = NDS_FIXTURE.fnt + rom.readUInt32LE(NDS_FIXTURE.fnt);
    rom.write("../me", rootSub + 1, "latin1");
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.regions.map((region) => region.path)).toContain(
      "fat/00001.bin",
    );
    expect(layout.limitations).toContainEqual(
      expect.stringContaining("is not a portable path segment"),
    );
  });

  it.each(["a:b", "a*b", "CON", "nul.txt", "CONOUT$.x", "end.", "end "])(
    "lists a Windows-unsafe FNT file name %j by its FAT ID",
    (unsafeName) => {
      const rom = ndsRomFixture();
      const fnt = NDS_FIXTURE.fnt;
      const rootSub = 16;
      const root = Buffer.concat([
        Buffer.from([unsafeName.length]),
        Buffer.from(unsafeName, "latin1"),
        Buffer.from([0x80 | 4]),
        Buffer.from("data", "latin1"),
        Buffer.from([0x01, 0xf0, 0]),
      ]);
      const dataSub = rootSub + root.length;
      const data = Buffer.concat([
        Buffer.from([5]),
        Buffer.from("a.bin", "latin1"),
        Buffer.from([0]),
      ]);
      rom.fill(0, fnt + rootSub, fnt + NDS_FIXTURE.fntSize);
      rom.writeUInt32LE(dataSub, fnt + 8);
      root.copy(rom, fnt + rootSub);
      data.copy(rom, fnt + dataSub);

      const layout = layoutOf(rom);
      expect(layout.complete).toBe(false);
      const paths = layout.regions.map((region) => region.path);
      expect(paths).not.toContain(`data/${unsafeName}`);
      expect(paths).toContain("fat/00001.bin");
      expect(paths).toContain("data/data/a.bin");
      expect(layout.limitations).toContainEqual(
        expect.stringContaining(
          `DS FNT name ${JSON.stringify(unsafeName)} in directory 61440 is not a portable path segment`,
        ),
      );
    },
  );

  it("lists files under a Windows-unsafe subdirectory name by their FAT IDs", () => {
    const rom = ndsRomFixture();
    const rootSub = NDS_FIXTURE.fnt + rom.readUInt32LE(NDS_FIXTURE.fnt);
    rom.write("d:ir", rootSub + 11 + 1, "latin1");
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    const paths = layout.regions.map((region) => region.path);
    expect(paths).not.toContain("data/d:ir/a.bin");
    expect(paths).toContain("fat/00002.bin");
    expect(layout.limitations).toContainEqual(
      expect.stringContaining('DS FNT name "d:ir" in directory 61440'),
    );
  });

  it("leaves coverage unknown when a directory repeats a name", () => {
    const rom = ndsRomFixture();
    const fnt = NDS_FIXTURE.fnt;
    const dataSub = fnt + rom.readUInt32LE(fnt + 8);
    Buffer.concat([
      Buffer.from([5]),
      Buffer.from("a.bin", "latin1"),
      Buffer.from([0]),
    ]).copy(rom, dataSub + 6);
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toContainEqual(
      expect.stringContaining('names "a.bin" twice'),
    );
    expect(layout.regions.map((region) => region.path)).toContain(
      "data/data/a.bin",
    );
  });

  it("leaves coverage unknown when an overlay claims an FNT file ID", () => {
    const rom = ndsRomFixture();
    rom.writeUInt32LE(1, NDS_FIXTURE.arm9OverlayTable + 24);
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toEqual([
      expect.stringContaining(
        'DS FNT file "readme.txt" is file 1, which another entry already claimed',
      ),
    ]);
    const paths = layout.regions.map((region) => region.path);
    expect(paths).toContain("overlays/arm9/overlay_0000.bin");
    expect(paths).not.toContain("data/readme.txt");
    expect(paths).toContain("fat/00000.bin");
    expect(paths).toContain("data/data/a.bin");
  });

  it("leaves coverage unknown when directory file ID ranges overlap", () => {
    const rom = ndsRomFixture();
    rom.writeUInt16LE(1, NDS_FIXTURE.fnt + 12);
    const layout = layoutOf(rom);
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toEqual([
      expect.stringContaining(
        'DS FNT file "data/a.bin" is file 1, which another entry already claimed',
      ),
    ]);
    const paths = layout.regions.map((region) => region.path);
    expect(paths).toContain("data/readme.txt");
    expect(paths).not.toContain("data/data/a.bin");
    expect(paths).toContain("fat/00002.bin");
    expect(paths).toContain("overlays/arm9/overlay_0000.bin");
  });

  it("leaves coverage unknown when two overlays share one file ID", () => {
    const rom = ndsRomFixture();
    const tables = tablesOf(rom);
    const arm9 = Buffer.from(tables.arm9Overlays ?? Buffer.alloc(0));
    const sharedArm9 = Buffer.from(arm9);
    sharedArm9.writeUInt32LE(1, 0);
    const sharedArm7 = Buffer.from(arm9);
    sharedArm7.writeUInt32LE(7, 0);
    const layout = parseNdsLayout(
      parseNdsHeader(rom),
      {
        ...tables,
        arm9Overlays: Buffer.concat([arm9, sharedArm9]),
        arm7Overlays: sharedArm7,
      },
      rom.length,
    );
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toEqual([
      expect.stringContaining(
        "DS ARM9 overlay 1 names file 0, which another entry already claimed",
      ),
      expect.stringContaining(
        "DS ARM7 overlay 7 names file 0, which another entry already claimed",
      ),
    ]);
    expect(layout.regions.map((region) => region.path)).toEqual([
      "arm9.bin",
      "arm7.bin",
      "overlays/arm9/overlay_0000.bin",
      "data/readme.txt",
      "data/data/a.bin",
    ]);
  });

  it("clamps table reads to the file and the ID-space ceiling", () => {
    expect(
      ndsTableReadRange("FAT", { offset: 50, length: 100 }, 120, 1000),
    ).toEqual({
      offset: 50,
      length: 70,
      limitations: [expect.stringContaining("the file ends after 70")],
    });
    expect(
      ndsTableReadRange("FAT", { offset: 200, length: 8 }, 120, 1000),
    ).toEqual({
      offset: undefined,
      limitations: [expect.stringContaining("starts past")],
    });
    expect(
      ndsTableReadRange("FAT", { offset: 0, length: 100 }, 120, 16),
    ).toEqual({
      offset: 0,
      length: 16,
      limitations: [expect.stringContaining("16-bit file ID space")],
    });
    expect(
      ndsTableReadRange("FAT", { offset: 0xffff_ffff, length: 0 }, 120, 16),
    ).toEqual({ offset: undefined, limitations: [] });
  });

  it("itemizes a bounded number of repeated limitations and counts the rest", () => {
    const rom = ndsRomFixture();
    const bad = 100;
    const fat = Buffer.alloc(bad * 8);
    for (let id = 0; id < bad; id++)
      fat.writeUInt32LE(rom.length + 1, id * 8 + 4);
    const names = Buffer.concat([
      ...Array.from({ length: bad }, (_, index) =>
        Buffer.from(`\x03${index.toString(16).padStart(2, "0")}/`, "latin1"),
      ),
      Buffer.from([0]),
    ]);
    const fnt = Buffer.alloc(8 + names.length);
    fnt.writeUInt32LE(8, 0);
    fnt.writeUInt16LE(1, 6);
    names.copy(fnt, 8);
    const layout = parseNdsLayout(
      parseNdsHeader(rom),
      { ...tablesOf(rom), fat, fnt },
      rom.length,
    );
    expect(layout.complete).toBe(false);
    const fatLines = layout.limitations.filter((line) =>
      line.startsWith("DS FAT entry "),
    );
    const nameLines = layout.limitations.filter((line) =>
      line.includes("is not a portable path segment"),
    );
    expect(fatLines).toHaveLength(NDS_LIMITATION_EXAMPLES);
    expect(nameLines).toHaveLength(NDS_LIMITATION_EXAMPLES);
    expect(layout.limitations).toContain(
      `DS FAT entry: ${String(bad - NDS_LIMITATION_EXAMPLES)} more limitations of this kind are not itemized.`,
    );
    expect(layout.limitations).toContain(
      `DS FNT name: ${String(bad - NDS_LIMITATION_EXAMPLES)} more limitations of this kind are not itemized.`,
    );
  });

  it.each([
    { name: "a shared short subtable", start: 33, directories: 3 },
    { name: "a start inside the main table", start: 16, directories: 3 },
    { name: "a start past the FNT", start: 65, directories: 3 },
    { name: "a start shared with the root", start: 24, directories: 1 },
  ])(
    "retains reached directories but withholds names for $name",
    ({ start, directories }) => {
      const rom = ndsRomFixture();
      const tables = tablesOf(rom);
      const fnt = Buffer.alloc(64);
      Buffer.from([0x81, 0x61, 1, 0xf0, 0x81, 0x62, 2, 0xf0, 0]).copy(fnt, 24);
      fnt.writeUInt32LE(24, 0);
      fnt.writeUInt16LE(3, 6);
      for (const [row, fileId] of [
        [8, 1],
        [16, 2],
      ] as const) {
        fnt.writeUInt32LE(start, row);
        fnt.writeUInt16LE(fileId, row + 4);
        fnt.writeUInt16LE(0xf000, row + 6);
      }
      Buffer.from([1, 0x78, 0]).copy(fnt, 33);
      const layout = parseNdsLayout(
        parseNdsHeader(rom),
        { ...tables, fnt },
        rom.length,
      );
      expect(layout.complete).toBe(false);
      expect(layout.metadata.directory_count).toBe(directories);
      expect(layout.regions.map(({ path }) => path)).toEqual([
        "arm9.bin",
        "arm7.bin",
        "overlays/arm9/overlay_0000.bin",
        "fat/00001.bin",
        "fat/00002.bin",
      ]);
    },
  );

  it.each([
    {
      name: "entry crosses the next start",
      first: [2, 0x78],
      fileId: 1,
      diagnostic: "FNT entry in directory",
    },
    {
      name: "terminator is missing",
      first: [1, 0x78],
      fileId: 0,
      diagnostic: "FNT subtable for directory",
    },
  ])(
    "keeps the next FNT sibling when $name",
    ({ first, fileId, diagnostic }) => {
      const rom = ndsRomFixture();
      const fnt = Buffer.alloc(38);
      fnt.writeUInt32LE(24, 0);
      fnt.writeUInt16LE(3, 6);
      fnt.writeUInt32LE(33, 8);
      fnt.writeUInt16LE(fileId, 12);
      fnt.writeUInt16LE(0xf000, 14);
      fnt.writeUInt32LE(35, 16);
      fnt.writeUInt16LE(2, 20);
      fnt.writeUInt16LE(0xf000, 22);
      Buffer.from([0x81, 0x61, 1, 0xf0, 0x81, 0x62, 2, 0xf0, 0]).copy(fnt, 24);
      Buffer.from(first).copy(fnt, 33);
      Buffer.from([1, 0x79, 0]).copy(fnt, 35);

      const layout = parseNdsLayout(
        parseNdsHeader(rom),
        { ...tablesOf(rom), fnt },
        rom.length,
      );
      expect(layout.complete).toBe(false);
      expect(layout.limitations).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            `${diagnostic} 61441 runs past its subtable bounds`,
          ),
        ]),
      );
      expect(layout.regions.map(({ path }) => path)).toEqual([
        "arm9.bin",
        "arm7.bin",
        "overlays/arm9/overlay_0000.bin",
        "data/b/y",
        "fat/00001.bin",
      ]);
    },
  );

  it("rejects a shared subtable while retaining reached directories", () => {
    const rom = ndsRomFixture();
    const directories = 64;
    const root = Buffer.concat([
      ...Array.from({ length: directories - 1 }, (_, index) => {
        const entry = Buffer.alloc(5);
        entry[0] = 0x80 | 2;
        entry.write(index.toString(16).padStart(2, "0"), 1, "latin1");
        entry.writeUInt16LE(0xf001 + index, 3);
        return entry;
      }),
      Buffer.from([0]),
    ]);
    const shared = Buffer.concat([
      ...Array.from({ length: 40 }, () =>
        Buffer.from([4, 0x66, 0x69, 0x6c, 0x65]),
      ),
      Buffer.from([0]),
    ]);
    const main = directories * 8;
    const fnt = Buffer.alloc(main + root.length + shared.length);
    fnt.writeUInt32LE(main, 0);
    fnt.writeUInt16LE(directories, 6);
    for (let index = 1; index < directories; index++) {
      fnt.writeUInt32LE(main + root.length, index * 8);
      fnt.writeUInt16LE(0xf000, index * 8 + 6);
    }
    root.copy(fnt, main);
    shared.copy(fnt, main + root.length);
    const layout = parseNdsLayout(
      parseNdsHeader(rom),
      { ...tablesOf(rom), fnt },
      rom.length,
    );
    expect(layout.complete).toBe(false);
    expect(layout.limitations).toContainEqual(
      expect.stringContaining("DS FNT subtables overlap"),
    );
    expect(layout.metadata.directory_count).toBe(directories);
    expect(
      layout.limitations.filter((line) => line.includes("subtables overlap")),
    ).toHaveLength(NDS_LIMITATION_EXAMPLES);
    expect(layout.limitations).toContain(
      `DS FNT subtable: ${String(directories - 1 - NDS_LIMITATION_EXAMPLES)} more limitations of this kind are not itemized.`,
    );
    expect(layout.regions.some(({ path }) => path.startsWith("data/"))).toBe(
      false,
    );
  });

  it("refuses FNT directory chains deeper than the directory-depth allowance", () => {
    const rom = ndsRomFixture();
    const depth = NDS_MAX_DIRECTORY_DEPTH + 1;
    const fnt = ndsDirectoryChainFnt(depth);

    expect(() =>
      parseNdsLayout(
        parseNdsHeader(rom),
        { ...tablesOf(rom), fnt },
        rom.length,
      ),
    ).toThrow(ParseFailureError);
    try {
      parseNdsLayout(
        parseNdsHeader(rom),
        { ...tablesOf(rom), fnt },
        rom.length,
      );
    } catch (cause) {
      expect(cause).toBeInstanceOf(ParseFailureError);
      expect((cause as ParseFailureError).failure).toMatchObject({
        kind: "limit",
        format: "nds",
        limit: {
          name: NDS_DIRECTORY_DEPTH_LIMIT,
          maximum: NDS_MAX_DIRECTORY_DEPTH,
          required: depth,
        },
      });
    }
  });

  it("refuses expanded FNT member paths above the path-byte allowance before retaining them", () => {
    const rom = ndsRomFixture();
    const levels = 10;
    const files = 20;
    const directoryCount = levels + 1;
    const mainBytes = directoryCount * 8;
    const dirName = "d".repeat(100);
    const subtables: Buffer[] = [];
    const subtableOffsets: number[] = [];
    let cursor = mainBytes;
    for (let level = 0; level < levels; level++) {
      subtableOffsets.push(cursor);
      const sub = Buffer.alloc(1 + dirName.length + 2 + 1);
      sub[0] = 0x80 | dirName.length;
      sub.write(dirName, 1, "latin1");
      sub.writeUInt16LE(0xf000 + level + 1, 1 + dirName.length);
      sub[sub.length - 1] = 0;
      subtables.push(sub);
      cursor += sub.length;
    }
    subtableOffsets.push(cursor);
    const leafParts: Buffer[] = [];
    for (let index = 0; index < files; index++) {
      const name = `f${String(index).padStart(2, "0")}.bin`;
      leafParts.push(Buffer.from([name.length]), Buffer.from(name, "latin1"));
    }
    leafParts.push(Buffer.from([0]));
    const leaf = Buffer.concat(leafParts);
    subtables.push(leaf);
    cursor += leaf.length;

    const fnt = Buffer.alloc(cursor);
    for (let index = 0; index < directoryCount; index++) {
      fnt.writeUInt32LE(subtableOffsets[index]!, index * 8);
      fnt.writeUInt16LE(0, index * 8 + 4);
      fnt.writeUInt16LE(
        index === 0 ? directoryCount : 0xf000 + index - 1,
        index * 8 + 6,
      );
    }
    Buffer.concat(subtables).copy(fnt, mainBytes);

    const fat = Buffer.alloc(files * 8);
    for (let id = 0; id < files; id++) {
      fat.writeUInt32LE(NDS_FIXTURE.files, id * 8);
      fat.writeUInt32LE(NDS_FIXTURE.files + 8, id * 8 + 4);
    }

    let caught: unknown;
    try {
      parseNdsLayout(
        parseNdsHeader(rom),
        { fnt, fat, arm9Overlays: undefined, arm7Overlays: undefined },
        rom.length,
        [],
        { maxPathBytes: 4096 },
      );
    } catch (cause) {
      caught = cause;
    }
    expect(caught).toBeInstanceOf(ParseFailureError);
    expect((caught as ParseFailureError).failure).toMatchObject({
      kind: "limit",
      format: "nds",
      limit: {
        name: NDS_PATH_BYTES_LIMIT,
        maximum: 4096,
      },
    });
  });
});
