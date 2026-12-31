import { describe, expect, it } from "vitest";

import { recognizeFullBuffer as recognize } from "../../tests/fixtures/artifactFormatRecognition.js";
import {
  gameBoyRomMetadataSchema,
  gbaRomMetadataSchema,
} from "./formatMetadata/handheldRomMetadata.js";
import {
  addGameBoyGlobalChecksum,
  gameBoyHeaderChecksum,
  parseGameBoyRom,
  registerGameBoyTestLogo,
} from "./gameBoyRomHeader.js";
import {
  armBranchTarget,
  gbaComplementCheck,
  parseGbaRom,
} from "./gbaRomHeader.js";
import { gameBoyRom, gbaRom } from "./handheldRom.fixture.js";

const parseGb = (rom: Buffer) =>
  parseGameBoyRom(rom, rom.length, addGameBoyGlobalChecksum(0, rom, 0));

describe("checksum vectors", () => {
  it("computes the Game Boy header checksum over 0x134..0x14C only", () => {
    const header = new Uint8Array(0x150);
    expect(gameBoyHeaderChecksum(header)).toBe(0xe7);
    header[0x134] = 0x41;
    expect(gameBoyHeaderChecksum(header)).toBe(0xa6);
    header[0x133] = 0x55;
    header[0x14d] = 0x55;
    expect(gameBoyHeaderChecksum(header)).toBe(0xa6);
  });

  it("sums the Game Boy global checksum without its own two bytes", () => {
    const rom = new Uint8Array(0x150).fill(0x01);
    rom[0x14e] = 0xff;
    rom[0x14f] = 0xff;
    expect(addGameBoyGlobalChecksum(0, rom, 0)).toBe(0x014e);
    const large = new Uint8Array(70_000).fill(0xff);
    const split = addGameBoyGlobalChecksum(
      addGameBoyGlobalChecksum(0, large.subarray(0, 0x14f), 0),
      large.subarray(0x14f),
      0x14f,
    );
    expect(split).toBe(0x5c92);
    expect(addGameBoyGlobalChecksum(0, large, 0)).toBe(0x5c92);
  });

  it("parses a zeroed header whose declared checksum is 0xE7 as a match", () => {
    const rom = new Uint8Array(0x8000);
    rom[0x14d] = 0xe7;
    rom[0x14e] = 0x00;
    rom[0x14f] = 0xe7;
    expect(parseGameBoyRom(rom, rom.length, 0xe7).metadata).toMatchObject({
      header_checksum: { status: "match", declared: 0xe7, computed: 0xe7 },
      global_checksum: { status: "match", declared: 0x00e7, computed: 0x00e7 },
    });
  });

  it("computes the GBA complement check over 0xA0..0xBC only", () => {
    const header = new Uint8Array(0xc0);
    expect(gbaComplementCheck(header)).toBe(0xe7);
    header[0xa0] = 0x41;
    expect(gbaComplementCheck(header)).toBe(0xa6);
    header[0x9f] = 0x55;
    header[0xbd] = 0x55;
    expect(gbaComplementCheck(header)).toBe(0xa6);
  });
});

describe("Game Boy cartridge header", () => {
  it("reports every header fact with matching checksums and complete coverage", () => {
    const image = parseGb(
      gameBoyRom({
        romSizeCode: 0x01,
        ramSizeCode: 0x03,
        cartridgeType: 0x1b,
        cgbFlag: 0x80,
        title: "REATEST",
        manufacturerCode: "AREJ",
        sgbFlag: 0x03,
      }),
    );
    expect(image.limitations).toEqual([]);
    expect(gameBoyRomMetadataSchema.parse(image.metadata)).toEqual({
      kind: "game-boy-rom",
      rom_bytes: 0x10000,
      entry_hex: "00c35001",
      entry_jump_target: 0x150,
      nintendo_logo: "match",
      title_raw_hex: Buffer.from("REATEST\0\0\0\0AREJ\x80", "latin1").toString(
        "hex",
      ),
      title: "REATEST",
      manufacturer_code: "AREJ",
      cgb_flag: 0x80,
      cgb: "compatible",
      sgb_flag: 0x03,
      sgb_supported: true,
      cartridge_type: 0x1b,
      mapper: "mbc5",
      features: ["ram", "battery"],
      rom_size_code: 0x01,
      declared_rom_bytes: 0x10000,
      ram_size_code: 0x03,
      declared_ram_bytes: 32 * 1024,
      destination_code: 0x01,
      destination: "overseas",
      old_licensee_code: 0x33,
      new_licensee_code: "01",
      version: 0x02,
      header_checksum: {
        status: "match",
        declared: 0x74,
        computed: 0x74,
      },
      global_checksum: {
        status: "match",
        declared: 0x0f2b,
        computed: 0x0f2b,
      },
    });
    expect(
      image.entries.map((entry) => [entry.path, entry.offset, entry.length]),
    ).toEqual([
      ["header.bin", 0x100, 0x50],
      ["program.bin", 0, 0x10000],
    ]);
  });

  it("keeps a sixteen-byte title for a DMG header and flags CGB-only images", () => {
    expect(
      parseGb(gameBoyRom({ title: "SIXTEEN BYTE TTL" })).metadata,
    ).toMatchObject({
      title: "SIXTEEN BYTE TTL",
      manufacturer_code: null,
      cgb: "none",
    });
    expect(
      parseGb(gameBoyRom({ cgbFlag: 0xc0, title: "COLOR ONLY" })).metadata,
    ).toMatchObject({
      title: "COLOR ONLY",
      cgb: "required",
      manufacturer_code: null,
    });
  });

  it("reports checksum mismatches as facts, not refusals", () => {
    const image = parseGb(
      gameBoyRom({ badHeaderChecksum: true, badGlobalChecksum: true }),
    );
    expect(image.metadata.header_checksum.status).toBe("mismatch");
    expect(image.metadata.global_checksum.status).toBe("mismatch");
    expect(image.limitations).toEqual([
      expect.stringMatching(/^Declared header checksum 0x[0-9a-f]{2} differs/u),
      expect.stringMatching(/^Declared global checksum 0x[0-9a-f]{4} differs/u),
    ]);
  });

  it("distinguishes a top-half logo match from a full mismatch", () => {
    const topHalf = parseGb(gameBoyRom({ breakLogoAt: 30 }));
    expect(topHalf.metadata.nintendo_logo).toBe("top-half");
    expect(topHalf.limitations[0]).toContain("0x11C..0x134");
    expect(parseGb(gameBoyRom({ breakLogoAt: 0 })).metadata.nintendo_logo).toBe(
      "mismatch",
    );
  });

  it("names missing and trailing bytes against the declared ROM size", () => {
    const short = parseGb(gameBoyRom({ romSizeCode: 0x01, length: 0x9000 }));
    expect(short.limitations).toContain(
      "The header declares 65536 ROM bytes; the file ends at offset 0x9000, 28672 bytes short.",
    );
    const long = parseGb(gameBoyRom({ length: 0x8010 }));
    expect(long.limitations).toContain(
      "The header declares 32768 ROM bytes; the 16 bytes from offset 0x8000 to the end of the file are outside it.",
    );
  });

  it("leaves undocumented type and size codes unknown", () => {
    const image = parseGb(
      gameBoyRom({ cartridgeType: 0x04, romSizeCode: 0x55, ramSizeCode: 0x06 }),
    );
    expect(image.metadata).toMatchObject({
      mapper: null,
      features: [],
      declared_rom_bytes: null,
      declared_ram_bytes: null,
    });
    expect(image.limitations).toHaveLength(3);
  });

  it("reads the documented special ROM sizes, RAM code 0x01 and MBC4 types", () => {
    expect(parseGb(gameBoyRom({ romSizeCode: 0x52 })).metadata).toMatchObject({
      declared_rom_bytes: 72 * 16 * 1024,
    });
    expect(parseGb(gameBoyRom({ romSizeCode: 0x53 })).metadata).toMatchObject({
      declared_rom_bytes: 80 * 16 * 1024,
    });
    expect(parseGb(gameBoyRom({ romSizeCode: 0x54 })).metadata).toMatchObject({
      declared_rom_bytes: 96 * 16 * 1024,
    });
    expect(parseGb(gameBoyRom({ ramSizeCode: 0x01 })).metadata).toMatchObject({
      declared_ram_bytes: 2048,
    });
    expect(parseGb(gameBoyRom({ cartridgeType: 0x15 })).metadata).toMatchObject(
      { mapper: "mbc4", features: [] },
    );
    expect(parseGb(gameBoyRom({ cartridgeType: 0x17 })).metadata).toMatchObject(
      { mapper: "mbc4", features: ["ram", "battery"] },
    );
  });

  it("recognizes a header cut after its logo so parsing reports the truncated extent", () => {
    const rom = gameBoyRom().subarray(0, 0x140);
    expect(() => parseGb(rom)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          format: "game-boy-rom",
          offset: 0x140,
        }),
      }),
    );
    expect(recognize(rom)).toMatchObject({
      state: "recognized",
      format: "game-boy-rom",
    });
    expect(recognize(gameBoyRom().subarray(0, 0x11c))).toMatchObject({
      state: "recognized",
      format: "game-boy-rom",
    });
    expect(recognize(gameBoyRom().subarray(0, 0x11b))).toBeUndefined();
  });

  it("recognizes by the logo and ignores a header without it", () => {
    expect(recognize(gameBoyRom())).toMatchObject({
      state: "recognized",
      format: "game-boy-rom",
    });
    expect(recognize(gameBoyRom({ breakLogoAt: 30 }))).toMatchObject({
      state: "recognized",
      format: "game-boy-rom",
    });
    expect(recognize(gameBoyRom({ breakLogoAt: 10 }))).toBeUndefined();
  });

  it("refuses a test logo of the wrong length", () => {
    expect(() => registerGameBoyTestLogo(new Uint8Array(47))).toThrow(
      "test logo must be 48 bytes",
    );
  });
});

describe("Game Boy Advance cartridge header", () => {
  it("reports every header fact with a matching complement check", () => {
    const image = parseGbaRom(gbaRom(), 0x1000);
    expect(image.limitations).toEqual([]);
    expect(gbaRomMetadataSchema.parse(image.metadata)).toEqual({
      kind: "gba-rom",
      rom_bytes: 0x1000,
      entry: { instruction: 0xea00_002e, target_offset: 0xc0 },
      nintendo_logo: "match",
      title_raw_hex: Buffer.from("REA TEST\0\0\0\0", "latin1").toString("hex"),
      title: "REA TEST",
      game_code: "AREE",
      maker_code: "01",
      fixed_value: 0x96,
      unit_code: 0,
      device_type: 0,
      software_version: 1,
      complement_check: {
        status: "match",
        declared: 0x9a,
        computed: 0x9a,
      },
      multiboot_layout: "possible",
      multiboot: {
        ram_entry: { instruction: 0xea00_0006, target_offset: 0xe0 },
        boot_mode: 3,
        slave_id: 1,
        joybus_entry: { instruction: 0xea00_0010, target_offset: 0x128 },
      },
    });
    expect(
      image.entries.map((entry) => [entry.path, entry.offset, entry.length]),
    ).toEqual([
      ["header.bin", 0, 0xc0],
      ["program.bin", 0, 0x1000],
    ]);
  });

  it("reports a logo, complement and fixed-value mismatch as limitations", () => {
    const rom = gbaRom({ breakLogo: true, badComplement: true, fixedValue: 0 });
    const image = parseGbaRom(rom, rom.length);
    expect(image.metadata).toMatchObject({
      nintendo_logo: "mismatch",
      fixed_value: 0,
      complement_check: { status: "mismatch" },
    });
    expect(image.limitations).toHaveLength(3);
  });

  it("does not offer the multiboot layout past 256 KiB or without a branch at 0xC0", () => {
    const large = gbaRom({ length: 0x4_0004 });
    expect(parseGbaRom(large, large.length).metadata).toMatchObject({
      multiboot_layout: "not-applicable",
      multiboot: null,
    });
    const code = gbaRom({ ramEntryWord: 0xe3a0_0000 });
    expect(parseGbaRom(code, code.length).metadata.multiboot).toBeNull();
  });

  it("keeps multiboot fields past the end of the file unknown", () => {
    const rom = gbaRom().subarray(0, 0xc5);
    const image = parseGbaRom(rom, rom.length);
    expect(image.metadata.multiboot).toEqual({
      ram_entry: { instruction: 0xea00_0006, target_offset: 0xe0 },
      boot_mode: 0x03,
      slave_id: null,
      joybus_entry: null,
    });
    expect(image.limitations).toEqual([
      "The multiboot fields run to 0xe4; the file ends at offset 0xc5, so the fields past it are unknown.",
    ]);
    const shorter = gbaRom().subarray(0, 0xc4);
    expect(
      parseGbaRom(shorter, shorter.length).metadata.multiboot,
    ).toMatchObject({ boot_mode: null, slave_id: null });
  });

  it.each([
    ["RAM", "ram_entry", 0xc0, 0xea00_03ce],
    ["Joybus", "joybus_entry", 0xe0, 0xea00_03c6],
  ] as const)(
    "checks all four instruction bytes at the multiboot %s entry",
    (label, field, wordOffset, word) => {
      for (const available of [0, 1, 2, 3, 4]) {
        const rom = gbaRom({ length: 0x1000 + available });
        rom.writeUInt32LE(word, wordOffset);
        const image = parseGbaRom(rom, rom.length);
        expect(image.metadata.multiboot?.[field]).toEqual({
          instruction: word,
          target_offset: 0x1000,
        });
        expect(image.limitations).toEqual(
          available === 4
            ? []
            : [
                expect.stringContaining(
                  `multiboot ${label} entry branch targets offset 0x1000`,
                ),
              ],
        );
      }
    },
  );

  it.each([0xc0, 0xc1, 0xc2, 0xc3])(
    "keeps an incomplete multiboot RAM entry word at %i bytes unknown",
    (length) => {
      const rom = gbaRom({ entryWord: 0xea00_0000 }).subarray(0, length);
      const image = parseGbaRom(rom, rom.length);
      expect(image.metadata.multiboot).toBeNull();
      expect(image.metadata.multiboot_layout).toBe("not-applicable");
      expect(image.limitations).toEqual([
        `The multiboot fields run to 0xe4; the file ends at offset 0x${length.toString(16)}, so the fields past it are unknown.`,
      ]);
    },
  );

  it("distinguishes a branch before the image from one targeting offset zero", () => {
    const before = gbaRom({ entryWord: 0xeaff_fffd });
    const image = parseGbaRom(before, before.length);
    expect(image.metadata.entry).toEqual({
      instruction: 0xeaff_fffd,
      target_offset: null,
    });
    expect(image.limitations).toEqual([
      expect.stringContaining("before the start"),
    ]);

    const atStart = gbaRom({ entryWord: 0xeaff_fffe });
    const valid = parseGbaRom(atStart, atStart.length);
    expect(valid.metadata.entry.target_offset).toBe(0);
    expect(valid.limitations).toEqual([]);
  });

  it("keeps a cartridge entry whose last instruction byte is the last ROM byte", () => {
    const rom = gbaRom({ length: 0x1004, entryWord: 0xea00_03fe });
    const image = parseGbaRom(rom, rom.length);
    expect(image.metadata.entry.target_offset).toBe(0x1000);
    expect(image.limitations).toEqual([]);
  });

  it("decodes backward branches and leaves a non-branch entry unknown", () => {
    expect(armBranchTarget(0xeaff_fffe, 0xc0)).toBe(0xc0);
    expect(armBranchTarget(0xe1a0_0000, 0)).toBeNull();
    const rom = gbaRom({ entryWord: 0xe1a0_0000 });
    const image = parseGbaRom(rom, rom.length);
    expect(image.metadata.entry.target_offset).toBeNull();
    expect(image.limitations[0]).toContain("not an ARM branch");
  });

  it("recognizes a header cut after its logo so parsing reports the truncated extent", () => {
    const rom = gbaRom().subarray(0, 0xb0);
    expect(() => parseGbaRom(rom, rom.length)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          format: "gba-rom",
          offset: 0xb0,
        }),
      }),
    );
    expect(recognize(rom)).toMatchObject({
      state: "recognized",
      format: "gba-rom",
    });
    expect(recognize(gbaRom().subarray(0, 0xa0))).toMatchObject({
      state: "recognized",
      format: "gba-rom",
    });
    expect(recognize(gbaRom().subarray(0, 0xb1))).toMatchObject({
      state: "recognized",
      format: "gba-rom",
    });
    expect(recognize(gbaRom().subarray(0, 0x9f))).toBeUndefined();
    expect(
      recognize(gbaRom({ breakLogo: true }).subarray(0, 0xb0)),
    ).toBeUndefined();
    const checkable = gbaRom().subarray(0, 0xb8);
    expect(recognize(checkable)).toMatchObject({
      state: "recognized",
      format: "gba-rom",
    });
  });

  it("recognizes by the logo or the complement check, with the fixed value", () => {
    for (const rom of [
      gbaRom(),
      gbaRom({ breakLogo: true }),
      gbaRom({ badComplement: true }),
    ])
      expect(recognize(rom)).toMatchObject({
        state: "recognized",
        format: "gba-rom",
      });
    expect(
      recognize(gbaRom({ breakLogo: true, badComplement: true })),
    ).toBeUndefined();
    expect(recognize(gbaRom({ fixedValue: 0x95 }))).toBeUndefined();
  });
});
