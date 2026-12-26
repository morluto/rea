import { describe, expect, it } from "vitest";

import {
  PEF_CONTAINER_HEADER_BYTES,
  PEF_LOADER_BYTES_LIMIT,
  PEF_MAX_INLINE_EXPORTED_SYMBOLS,
  PEF_MAX_INLINE_IMPORTED_LIBRARIES,
  PEF_MAX_INLINE_IMPORTED_SYMBOLS,
  PEF_MAX_LOADER_BYTES,
  PEF_MAX_SECTIONS,
  PEF_MAX_STRING_BYTES,
  PEF_SECTION_COUNT_LIMIT,
  PEF_SECTION_HEADER_BYTES,
  hasApplePefMagic,
  inspectApplePef,
  type PefByteSource,
} from "./pef.js";
import {
  SAMPLE_CONST_DATA,
  SAMPLE_HFS_TIMESTAMP,
  SAMPLE_PIDATA,
  SAMPLE_PPC_CODE,
  applePefContainer,
  pefLoaderSection,
} from "./pef.fixture.js";

const fromBuffer = (bytes: Buffer): PefByteSource => ({
  length: bytes.length,
  read: (offset, length) =>
    Promise.resolve(bytes.subarray(offset, offset + length)),
});

describe("apple PEF domain parser", () => {
  it("recognizes Joy!peff magic independent of architecture", () => {
    expect(hasApplePefMagic(applePefContainer({ architecture: "pwpc" }))).toBe(
      true,
    );
    expect(hasApplePefMagic(applePefContainer({ architecture: "m68k" }))).toBe(
      true,
    );
    expect(
      hasApplePefMagic(
        applePefContainer({
          architecture: Buffer.from([0x00, 0x01, 0x02, 0x03]),
        }),
      ),
    ).toBe(true);
    expect(hasApplePefMagic(Buffer.from("Joy!pef"))).toBe(false);
    expect(hasApplePefMagic(Buffer.from("not-peff"))).toBe(false);
  });

  it("parses container header, section headers, section names, and CFM loader tables", async () => {
    const container = applePefContainer({
      architecture: "pwpc",
      dateTimeStamp: SAMPLE_HFS_TIMESTAMP,
      oldDefVersion: 0x0100_0000,
      oldImpVersion: 0x0101_0000,
      currentVersion: 0x0102_0000,
      loader: {
        mainSection: 0,
        mainOffset: 0x04,
        initSection: 0,
        initOffset: 0x00,
        termSection: -1,
        termOffset: 0,
      },
    });

    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.limitations).toEqual([]);
    expect(result.facts).toMatchObject({
      kind: "apple-pef",
      tag1: "Joy!",
      tag2: "peff",
      architecture: "pwpc",
      architecture_hex: null,
      format_version: 1,
      date_time_stamp: SAMPLE_HFS_TIMESTAMP,
      date_time_stamp_iso: "2001-03-24T00:00:00.000Z",
      old_def_version: 0x0100_0000,
      old_imp_version: 0x0101_0000,
      current_version: 0x0102_0000,
      section_count: 3,
      inst_section_count: 2,
      reserved_a: 0,
    });

    expect(result.facts.sections).toMatchObject([
      {
        index: 0,
        name: "__text",
        section_kind: "code",
        section_kind_code: 0,
        share_kind: "global",
        share_kind_code: 4,
        alignment_power: 4,
        alignment_bytes: 16,
        packed_size: SAMPLE_PPC_CODE.length,
        in_bounds: true,
      },
      {
        index: 1,
        name: "__const",
        section_kind: "constant",
        section_kind_code: 3,
        share_kind: "global",
        alignment_power: 2,
        alignment_bytes: 4,
        packed_size: SAMPLE_CONST_DATA.length,
        in_bounds: true,
      },
      {
        index: 2,
        name: null,
        name_offset: -1,
        section_kind: "loader",
        section_kind_code: 4,
        in_bounds: true,
      },
    ]);

    expect(result.facts.loader).toMatchObject({
      section_index: 2,
      main_section: 0,
      main_offset: 4,
      init_section: 0,
      init_offset: 0,
      term_section: -1,
      term_offset: 0,
      imported_library_count: 2,
      total_imported_symbol_count: 3,
      exported_symbol_count: 2,
      omitted_imported_libraries: 0,
      omitted_imported_symbols: 0,
      omitted_exported_symbols: 0,
      imported_libraries: [
        {
          name: "InterfaceLib",
          options: 0x80,
          option_names: ["init-before"],
          unknown_options: 0,
          imported_symbol_count: 2,
          first_imported_symbol: 0,
        },
        {
          name: "StdCLib",
          options: 0x40,
          option_names: ["weak"],
          unknown_options: 0,
          imported_symbol_count: 1,
          first_imported_symbol: 2,
        },
      ],
      imported_symbols: [
        { name: "NewWindow", symbol_class: "tvector", weak: false },
        { name: "DisposeWindow", symbol_class: "tvector", weak: false },
        { name: "malloc", symbol_class: "tvector", weak: true },
      ],
      exported_symbols: [
        {
          name: "main",
          name_length: 4,
          symbol_class: "tvector",
          symbol_value: 0,
          section_index: 0,
        },
        {
          name: "kAppVersion",
          name_length: 11,
          symbol_class: "data",
          symbol_value: 4,
          section_index: 1,
        },
      ],
    });

    expect(result.entries.map((entry) => entry.path)).toEqual([
      "header.bin",
      "sections/0-code-text.bin",
      "sections/1-constant-const.bin",
      "sections/2-loader.bin",
    ]);
    expect(result.entries[1]?.executable).toBe(true);
    expect(result.entries[2]?.executable).toBe(false);
  });

  it("handles m68k, zero timestamp, absolute/re-exported symbols, and unknown codes", async () => {
    const container = applePefContainer({
      architecture: "m68k",
      formatVersion: 2,
      dateTimeStamp: 0,
      reservedA: 7,
      sections: [
        {
          sectionKind: 6,
          shareKind: 1,
          alignment: 3,
          data: Buffer.from([0x4e, 0x75]),
        },
        {
          sectionKind: 2,
          shareKind: 5,
          data: SAMPLE_PIDATA,
        },
        {
          sectionKind: 99,
          shareKind: 99,
          reservedA: 1,
          data: Buffer.from([0xaa]),
        },
        {
          sectionKind: 4,
          shareKind: 4,
          data: pefLoaderSection({
            relocSectionCount: 1,
            importedLibraries: [
              {
                name: "CustomLib",
                options: 0xc5,
                importedSymbolCount: 1,
                firstImportedSymbol: 0,
              },
            ],
            importedSymbols: [{ name: "OddSym", symbolClass: 9, weak: true }],
            exportedSymbols: [
              {
                name: "AbsSym",
                symbolClass: 0,
                symbolValue: 0x1000,
                sectionIndex: -2,
              },
              {
                name: "ReExp",
                symbolClass: 4,
                symbolValue: 0,
                sectionIndex: -3,
              },
              {
                name: "HighBit",
                symbolClass: 0x82,
                symbolValue: 0,
                sectionIndex: -2,
              },
            ],
          }),
        },
      ],
    });

    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.facts.architecture).toBe("m68k");
    expect(result.facts.architecture_hex).toBeNull();
    expect(result.facts.date_time_stamp_iso).toBeNull();
    expect(result.facts.sections[0]).toMatchObject({
      section_kind: "executable-data",
      share_kind: "process",
    });
    expect(result.entries.find((e) => e.section_index === 0)?.executable).toBe(
      true,
    );
    expect(result.facts.sections[2]).toMatchObject({
      section_kind: "unknown",
      section_kind_code: 99,
      share_kind: "unknown",
      share_kind_code: 99,
    });
    expect(result.facts.loader?.imported_libraries[0]).toMatchObject({
      option_names: ["weak", "init-before"],
      unknown_options: 0x05,
    });
    expect(result.facts.loader?.imported_symbols[0]).toMatchObject({
      symbol_class: "unknown",
      symbol_class_code: 9,
      weak: true,
    });
    expect(result.facts.loader?.exported_symbols).toMatchObject([
      { name: "AbsSym", section_index: -2, symbol_value: 0x1000 },
      { name: "ReExp", section_index: -3, symbol_class: "glue" },
      { name: "HighBit", symbol_class: "unknown", symbol_class_code: 0x82 },
    ]);
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("format version 2"),
        expect.stringContaining("non-zero reservedA"),
        expect.stringContaining("pidata"),
        expect.stringContaining("relocations are not applied"),
        expect.stringContaining("unknown section kind 99"),
        expect.stringContaining("unknown share kind 99"),
        expect.stringContaining("unknown option bits 0x05"),
        expect.stringContaining("unknown symbol class 9"),
        expect.stringContaining(
          "PEF exported symbol 2 has unknown symbol class 130",
        ),
      ]),
    );
  });

  it("preserves non-standard and non-printable 4-byte architectures with hex", async () => {
    const printable = await inspectApplePef(
      fromBuffer(applePefContainer({ architecture: "x86 " })),
    );
    expect(printable.kind).toBe("apple-pef");
    if (printable.kind === "apple-pef") {
      expect(printable.facts.architecture).toBe("x86 ");
      expect(printable.facts.architecture_hex).toBe("78383620");
    }

    const binary = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          architecture: Buffer.from([0x00, 0x01, 0xfe, 0xff]),
        }),
      ),
    );
    expect(binary.kind).toBe("apple-pef");
    if (binary.kind === "apple-pef") {
      expect(binary.facts.architecture).toBeNull();
      expect(binary.facts.architecture_hex).toBe("0001feff");
    }
  });

  it("caps inline loader libraries, imports, and exports with explicit omission counts", async () => {
    const importedLibraries = Array.from(
      { length: PEF_MAX_INLINE_IMPORTED_LIBRARIES + 3 },
      (_, index) => ({ name: `Lib${index}` }),
    );
    const importedSymbols = Array.from(
      { length: PEF_MAX_INLINE_IMPORTED_SYMBOLS + 5 },
      (_, index) => ({ name: `imp_${index}` }),
    );
    const exportedSymbols = Array.from(
      { length: PEF_MAX_INLINE_EXPORTED_SYMBOLS + 4 },
      (_, index) => ({ name: `exp_${index}`, sectionIndex: 0 }),
    );
    const container = applePefContainer({
      loader: { importedLibraries, importedSymbols, exportedSymbols },
    });

    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.facts.loader).toMatchObject({
      imported_library_count: PEF_MAX_INLINE_IMPORTED_LIBRARIES + 3,
      omitted_imported_libraries: 3,
      total_imported_symbol_count: PEF_MAX_INLINE_IMPORTED_SYMBOLS + 5,
      omitted_imported_symbols: 5,
      exported_symbol_count: PEF_MAX_INLINE_EXPORTED_SYMBOLS + 4,
      omitted_exported_symbols: 4,
    });
    expect(result.facts.loader?.imported_libraries).toHaveLength(
      PEF_MAX_INLINE_IMPORTED_LIBRARIES,
    );
    expect(result.facts.loader?.imported_symbols).toHaveLength(
      PEF_MAX_INLINE_IMPORTED_SYMBOLS,
    );
    expect(result.facts.loader?.exported_symbols).toHaveLength(
      PEF_MAX_INLINE_EXPORTED_SYMBOLS,
    );
  });

  it("marks out-of-range sections and truncated loader tables as limitations", async () => {
    const container = applePefContainer({
      sections: [
        {
          name: "trunc_code",
          sectionKind: 0,
          shareKind: 4,
          packedSizeOverride: 4096,
          data: SAMPLE_PPC_CODE,
        },
        {
          sectionKind: 4,
          shareKind: 4,
          data: Buffer.alloc(20),
        },
      ],
    });
    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.facts.sections[0]?.in_bounds).toBe(false);
    expect(result.facts.loader).toBeNull();
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("declared range extends past"),
        expect.stringContaining("truncated before the 56-byte loader header"),
      ]),
    );
  });

  it("reports the file offset and byte bounds of a truncated loader header", async () => {
    const container = applePefContainer({
      sections: [{ sectionKind: 4, shareKind: 4, data: Buffer.alloc(20) }],
    });
    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;
    expect(result.limitations).toContain(
      `PEF loader section 0 at file offset ${result.facts.sections[0]?.container_offset} is truncated before the 56-byte loader header: 20 byte(s) are available and 56 byte(s) are required.`,
    );
  });

  it("ends loader string names at the next loader table", async () => {
    const loaderContainer = (loader: Buffer): Buffer =>
      applePefContainer({
        sections: [{ sectionKind: 4, shareKind: 4, data: loader }],
      });

    const unterminated = pefLoaderSection({
      importedLibraries: [{ name: "InterfaceLib" }],
      importedSymbols: [{ name: "Tail", symbolClass: 2 }],
      exportedSymbols: [],
    });
    const exportHashOffset = unterminated.readUInt32BE(44);
    unterminated[exportHashOffset - 1] = 0x58;
    const importResult = await inspectApplePef(
      fromBuffer(loaderContainer(unterminated)),
    );
    expect(importResult.kind).toBe("apple-pef");
    if (importResult.kind !== "apple-pef") return;
    expect(importResult.facts.loader?.imported_symbols[0]?.name).toBeNull();
    expect(importResult.limitations).toEqual([
      expect.stringContaining("PEF imported symbol 0 name"),
    ]);

    const overlong = pefLoaderSection();
    const hashOffset = overlong.readUInt32BE(44);
    const hashPower = overlong.readUInt32BE(48);
    const keyOffset = hashOffset + (1 << hashPower) * 4 + 4;
    const key = overlong.readUInt32BE(keyOffset);
    overlong.writeUInt32BE(
      ((((key >>> 16) + 8) << 16) | (key & 0xffff)) >>> 0,
      keyOffset,
    );
    const exportResult = await inspectApplePef(
      fromBuffer(loaderContainer(overlong)),
    );
    expect(exportResult.kind).toBe("apple-pef");
    if (exportResult.kind !== "apple-pef") return;
    expect(exportResult.facts.loader?.exported_symbols[0]?.name).toBe("main");
    expect(exportResult.facts.loader?.exported_symbols[1]?.name).toBeNull();
    expect(exportResult.limitations).toEqual([
      expect.stringContaining("PEF exported symbol 1 section index 1"),
      expect.stringContaining("PEF exported symbol 1 name"),
    ]);
  });

  it.each(["shared", "inside", "separate", "empty"] as const)(
    "keeps the %s loader string range distinct from the zero-export hash slot",
    async (mode) => {
      const empty = mode === "empty";
      const strings = empty ? 56 : mode === "inside" ? 82 : 80;
      const hash = mode === "separate" ? 84 : empty ? 56 : 80;
      const loader = Buffer.alloc(hash + 4);
      for (const offset of [0, 8, 16]) loader.writeInt32BE(-1, offset);
      loader.writeUInt32BE(empty ? 0 : 1, 24);
      loader.writeUInt32BE(strings, 36);
      loader.writeUInt32BE(strings, 40);
      loader.writeUInt32BE(hash, 44);
      if (mode === "separate") loader[80] = 0x41;
      const result = await inspectApplePef(
        fromBuffer(
          applePefContainer({
            sections: [{ sectionKind: 4, shareKind: 4, data: loader }],
          }),
        ),
      );
      expect(result.kind).toBe("apple-pef");
      if (result.kind !== "apple-pef") return;
      expect(
        result.entries.some(
          (entry) => entry.role === "section" && entry.length === loader.length,
        ),
      ).toBe(true);
      if (mode === "shared" || mode === "inside") {
        expect(result.facts.loader?.imported_libraries[0]?.name).toBeNull();
        expect(result.limitations).toEqual(
          expect.arrayContaining([
            expect.stringContaining("overlaps the export hash table"),
          ]),
        );
      } else {
        expect(
          result.facts.loader?.imported_libraries.map(({ name }) => name),
        ).toEqual(empty ? [] : ["A"]);
        expect(result.limitations).toEqual([]);
      }
    },
  );

  it.each([
    {
      name: "equal start",
      firstOffset: 0,
      blocks: 1,
      selectedBlock: 0,
      overlap: true,
    },
    {
      name: "byte offset",
      firstOffset: 4,
      blocks: 1,
      selectedBlock: 0,
      overlap: true,
    },
    {
      name: "second block",
      firstOffset: 0,
      blocks: 2,
      selectedBlock: 1,
      overlap: true,
    },
    {
      name: "after stream",
      firstOffset: 0,
      blocks: 1,
      selectedBlock: 1,
      overlap: false,
    },
    {
      name: "zero count",
      firstOffset: 0,
      blocks: 0,
      selectedBlock: 0,
      overlap: false,
    },
  ])(
    "excludes occupied relocation bytes: $name",
    async ({ firstOffset, blocks, selectedBlock, overlap }) => {
      const start = 92 + firstOffset;
      const strings = start + selectedBlock * 2;
      const hash = Math.ceil(Math.max(start + blocks * 2, strings + 2) / 4) * 4;
      const loader = Buffer.alloc(hash + 4);
      for (const offset of [0, 8, 16]) loader.writeInt32BE(-1, offset);
      loader.writeUInt32BE(1, 24);
      loader.writeUInt32BE(1, 32);
      loader.writeUInt32BE(92, 36);
      loader.writeUInt32BE(strings, 40);
      loader.writeUInt32BE(hash, 44);
      loader.writeUInt32BE(blocks, 84);
      loader.writeUInt32BE(firstOffset, 88);
      for (let block = 0; block < blocks; block++)
        loader.writeUInt16BE(0x4000, start + block * 2);
      if (!overlap) loader[strings] = 0x41;
      const result = await inspectApplePef(
        fromBuffer(
          applePefContainer({
            sections: [
              { sectionKind: 0, shareKind: 4, data: SAMPLE_PPC_CODE },
              { sectionKind: 4, shareKind: 4, data: loader },
            ],
          }),
        ),
      );
      expect(result.kind).toBe("apple-pef");
      if (result.kind !== "apple-pef") return;
      expect(result.facts.loader?.imported_libraries[0]?.name).toBe(
        overlap ? null : "A",
      );
      expect(
        result.limitations.some((note) =>
          note.includes("overlaps the relocation instruction"),
        ),
      ).toBe(overlap);
      expect(
        result.entries.some(
          (entry) => entry.role === "section" && entry.length === loader.length,
        ),
      ).toBe(true);
    },
  );

  it.each(["header", "instructions"] as const)(
    "retains loader facts for truncated relocation %s",
    async (part) => {
      const loader = Buffer.alloc(100);
      for (const offset of [0, 8, 16]) loader.writeInt32BE(-1, offset);
      loader.writeUInt32BE(1, 24);
      loader.writeUInt32BE(part === "header" ? 2 : 1, 32);
      loader.writeUInt32BE(92, 36);
      loader.writeUInt32BE(92, 40);
      loader.writeUInt32BE(96, 44);
      loader.writeUInt32BE(1, 84);
      loader.writeUInt32BE(part === "instructions" ? 1000 : 0, 88);
      loader[92] = 0x41;
      const result = await inspectApplePef(
        fromBuffer(
          applePefContainer({
            sections: [
              { sectionKind: 0, shareKind: 4, data: SAMPLE_PPC_CODE },
              { sectionKind: 4, shareKind: 4, data: loader },
            ],
          }),
        ),
      );
      expect(result.kind).toBe("apple-pef");
      if (result.kind !== "apple-pef") return;
      expect(result.facts.loader).not.toBeNull();
      expect(result.facts.loader?.imported_libraries[0]?.name).toBe(
        part === "header" ? null : "A",
      );
      expect(result.limitations).toEqual(
        expect.arrayContaining([
          part === "header"
            ? "PEF relocation header table at file offset 184 is truncated: 20 byte(s) are available and 24 byte(s) are required."
            : "PEF relocation instruction range extends beyond the loader section.",
        ]),
      );
      expect(
        result.entries.some(
          (entry) => entry.role === "section" && entry.length === loader.length,
        ),
      ).toBe(true);
    },
  );

  it.each([4, 5, 7, 8])(
    "ignores memory sizes for non-instantiated section kind %s",
    async (sectionKind) => {
      const data =
        sectionKind === 4
          ? pefLoaderSection({
              mainSection: -1,
              initSection: -1,
              termSection: -1,
              importedLibraries: [
                { name: "InterfaceLib", importedSymbolCount: 0 },
              ],
              importedSymbols: [],
              exportedSymbols: [],
            })
          : Buffer.from([1, 2, 3, 4]);
      const result = await inspectApplePef(
        fromBuffer(
          applePefContainer({
            instSectionCount: 0,
            sections: [
              {
                sectionKind,
                shareKind: 4,
                totalSize: 0,
                unpackedSize: 0,
                data,
              },
            ],
          }),
        ),
      );
      expect(result.kind).toBe("apple-pef");
      if (result.kind !== "apple-pef") return;
      expect(result.limitations).toEqual([]);
      expect(result.facts.sections[0]).toMatchObject({
        total_size: 0,
        unpacked_size: 0,
        packed_size: data.length,
      });
      expect(
        result.entries.some(
          (entry) => entry.role === "section" && entry.length === data.length,
        ),
      ).toBe(true);
      if (sectionKind === 4)
        expect(result.facts.loader?.imported_libraries[0]?.name).toBe(
          "InterfaceLib",
        );
    },
  );

  it("keeps a non-UTF-8 section name inside the fallback header extent", async () => {
    const nameBytes = Buffer.from([0xff, 0xfe, 0x41, 0x00]);
    const container = applePefContainer({
      sections: [{ name: "abc", sectionKind: 0, shareKind: 4 }],
    });
    const sectionTableEnd =
      PEF_CONTAINER_HEADER_BYTES + PEF_SECTION_HEADER_BYTES;
    nameBytes.copy(container, sectionTableEnd);

    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.facts.sections[0]?.name).toBeNull();
    expect(result.limitations).toEqual([
      expect.stringContaining(
        "PEF section 0 name at offset 0 could not be decoded.",
      ),
    ]);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      path: "header.bin",
      length: sectionTableEnd + nameBytes.length,
    });
  });

  it("keeps section names within the string ceiling", async () => {
    const atCeiling = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [
            {
              name: "a".repeat(PEF_MAX_STRING_BYTES),
              sectionKind: 0,
              shareKind: 4,
              data: SAMPLE_PPC_CODE,
            },
          ],
        }),
      ),
    );
    expect(atCeiling.kind).toBe("apple-pef");
    if (atCeiling.kind !== "apple-pef") return;
    expect(atCeiling.facts.sections[0]?.name).toHaveLength(
      PEF_MAX_STRING_BYTES,
    );

    const overCeiling = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [
            {
              name: "a".repeat(PEF_MAX_STRING_BYTES + 1),
              sectionKind: 0,
              shareKind: 4,
              data: SAMPLE_PPC_CODE,
            },
          ],
        }),
      ),
    );
    expect(overCeiling.kind).toBe("apple-pef");
    if (overCeiling.kind !== "apple-pef") return;
    expect(overCeiling.facts.sections[0]?.name).toBeNull();
    expect(overCeiling.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "PEF section 0 name at offset 0 could not be decoded.",
        ),
      ]),
    );
    expect(
      overCeiling.entries.filter((entry) => entry.role === "section"),
    ).toHaveLength(1);
  });

  it("keeps section facts for an empty loader whose offset is past EOF", async () => {
    const container = applePefContainer({
      sections: [
        { name: "code", sectionKind: 0, shareKind: 4, data: SAMPLE_PPC_CODE },
        {
          sectionKind: 4,
          shareKind: 4,
          packedSizeOverride: 0,
          containerOffsetOverride: 0x10000,
          data: Buffer.alloc(0),
        },
      ],
    });
    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;
    expect(result.facts.loader).toBeNull();
    expect(result.facts.sections).toHaveLength(2);
    expect(result.facts.sections[1]?.in_bounds).toBe(true);
    expect(
      result.entries.filter((entry) => entry.role === "section"),
    ).toHaveLength(1);
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("truncated before the 56-byte loader header"),
      ]),
    );
  });

  it("notes a truncated export hash table when the loader has no exports", async () => {
    const exportlessLoader = (bodyBytes: number): Buffer => {
      const loader = Buffer.alloc(bodyBytes);
      for (const offset of [0, 8, 16]) loader.writeInt32BE(-1, offset);
      loader.writeUInt32BE(56, 40);
      loader.writeUInt32BE(56, 44);
      loader.writeUInt32BE(0, 48);
      return loader;
    };
    const inspectLoader = (loader: Buffer) =>
      inspectApplePef(
        fromBuffer(
          applePefContainer({
            sections: [{ sectionKind: 4, shareKind: 4, data: loader }],
          }),
        ),
      );

    const truncated = await inspectLoader(exportlessLoader(56));
    expect(truncated.kind).toBe("apple-pef");
    if (truncated.kind !== "apple-pef") return;
    expect(truncated.facts.loader?.exported_symbols).toEqual([]);
    expect(truncated.limitations).toContain(
      "PEF loader export table at file offset 136 is truncated: 0 byte(s) are available and 4 byte(s) are required.",
    );

    const complete = await inspectLoader(exportlessLoader(60));
    expect(complete.kind).toBe("apple-pef");
    if (complete.kind !== "apple-pef") return;
    expect(complete.facts.loader?.exported_symbols).toEqual([]);
    expect(complete.limitations).toEqual([]);
  });

  it("notes a loader string table that overlaps the imported tables", async () => {
    const loader = pefLoaderSection();
    loader.writeUInt32BE(56, 40);
    const result = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [{ sectionKind: 4, shareKind: 4, data: loader }],
        }),
      ),
    );
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "string table offset 56 overlaps the imported library",
        ),
      ]),
    );
  });

  it("notes an imported library referencing symbols past the imported symbol table", async () => {
    const container = applePefContainer({
      loader: {
        importedLibraries: [
          { name: "GhostLib", importedSymbolCount: 1, firstImportedSymbol: 3 },
        ],
      },
    });

    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.limitations).toEqual([
      expect.stringContaining(
        "PEF imported library 0 references imported symbols 3..3 past the 3-entry imported symbol table.",
      ),
    ]);
    expect(result.facts.loader?.imported_libraries[0]).toMatchObject({
      name: "GhostLib",
      imported_symbol_count: 1,
      first_imported_symbol: 3,
    });
  });

  it("notes a loader main section index outside the container", async () => {
    const container = applePefContainer({ loader: { mainSection: 99 } });

    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.facts.section_count).toBe(3);
    expect(result.facts.loader?.main_section).toBe(99);
    expect(result.limitations).toEqual([
      expect.stringContaining(
        "PEF loader main section index 99 is outside the 3-section container.",
      ),
    ]);
  });

  it("notes an instantiated section count above the total section count", async () => {
    const container = applePefContainer({ sections: [], instSectionCount: 1 });

    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.facts.section_count).toBe(0);
    expect(result.facts.inst_section_count).toBe(1);
    expect(result.limitations).toEqual([
      "PEF container declares 1 instantiated sections, more than its 0 total sections.",
    ]);
  });

  it("notes conflicting declared section sizes while keeping raw values intact", async () => {
    const totalBelowUnpacked = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [
            {
              name: "__text",
              sectionKind: 0,
              shareKind: 4,
              totalSize: 1,
              unpackedSize: SAMPLE_PPC_CODE.length,
              data: SAMPLE_PPC_CODE,
            },
          ],
        }),
      ),
    );
    expect(totalBelowUnpacked.kind).toBe("apple-pef");
    if (totalBelowUnpacked.kind !== "apple-pef") return;
    expect(totalBelowUnpacked.facts.sections[0]).toMatchObject({
      total_size: 1,
      unpacked_size: 8,
      packed_size: 8,
    });
    expect(totalBelowUnpacked.limitations).toEqual([
      "PEF section 0 declares totalSize 1 below unpackedSize 8.",
    ]);

    const packedDiffersFromUnpacked = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [
            {
              name: "__text",
              sectionKind: 0,
              shareKind: 4,
              totalSize: SAMPLE_PPC_CODE.length,
              unpackedSize: 1,
              data: SAMPLE_PPC_CODE,
            },
          ],
        }),
      ),
    );
    expect(packedDiffersFromUnpacked.kind).toBe("apple-pef");
    if (packedDiffersFromUnpacked.kind !== "apple-pef") return;
    expect(packedDiffersFromUnpacked.facts.sections[0]).toMatchObject({
      total_size: 8,
      unpacked_size: 1,
      packed_size: 8,
    });
    expect(packedDiffersFromUnpacked.limitations).toEqual([
      "PEF section 0 code declares packedSize 8 that differs from unpackedSize 1.",
    ]);

    const nonInstantiatedAndUnknown = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [
            {
              sectionKind: 5,
              shareKind: 4,
              totalSize: 0,
              unpackedSize: 4,
              data: Buffer.alloc(4),
            },
            {
              sectionKind: 7,
              shareKind: 4,
              totalSize: 0,
              unpackedSize: 2,
              data: Buffer.alloc(4),
            },
            {
              sectionKind: 99,
              shareKind: 4,
              totalSize: 1,
              unpackedSize: 8,
              data: Buffer.alloc(4),
            },
          ],
        }),
      ),
    );
    expect(nonInstantiatedAndUnknown.kind).toBe("apple-pef");
    if (nonInstantiatedAndUnknown.kind !== "apple-pef") return;
    expect(nonInstantiatedAndUnknown.limitations).toEqual([
      "PEF section 2 has unknown section kind 99.",
    ]);
  });

  it("allows valid pattern-initialized-data with packedSize < unpackedSize and flags totalSize < unpackedSize", async () => {
    const validPidata = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [
            {
              sectionKind: 2,
              shareKind: 1,
              totalSize: 32,
              unpackedSize: 16,
              data: SAMPLE_PIDATA,
            },
          ],
        }),
      ),
    );
    expect(validPidata.kind).toBe("apple-pef");
    if (validPidata.kind !== "apple-pef") return;
    expect(validPidata.facts.sections[0]).toMatchObject({
      total_size: 32,
      unpacked_size: 16,
      packed_size: SAMPLE_PIDATA.length,
    });
    expect(validPidata.limitations).toEqual([
      "PEF pattern-initialized data (pidata) sections are exposed as stored opcodes and are not expanded.",
    ]);

    const shortTotalPidata = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [
            {
              sectionKind: 2,
              shareKind: 1,
              totalSize: 8,
              unpackedSize: 16,
              data: SAMPLE_PIDATA,
            },
          ],
        }),
      ),
    );
    expect(shortTotalPidata.kind).toBe("apple-pef");
    if (shortTotalPidata.kind !== "apple-pef") return;
    expect(shortTotalPidata.limitations).toEqual([
      "PEF section 0 declares totalSize 8 below unpackedSize 16.",
      "PEF pattern-initialized data (pidata) sections are exposed as stored opcodes and are not expanded.",
    ]);
  });

  it("adds no loader reference notes for a valid container", async () => {
    const container = applePefContainer({
      loader: {
        mainSection: -1,
        initSection: 0,
        termSection: 2,
        importedLibraries: [
          {
            name: "InterfaceLib",
            importedSymbolCount: 2,
            firstImportedSymbol: 0,
          },
          { name: "StdCLib", importedSymbolCount: 1, firstImportedSymbol: 2 },
        ],
        exportedSymbols: [
          { name: "main", symbolClass: 2, symbolValue: 0, sectionIndex: 0 },
          {
            name: "AbsSym",
            symbolClass: 0,
            symbolValue: 0x1000,
            sectionIndex: -2,
          },
          { name: "ReExp", symbolClass: 4, symbolValue: 0, sectionIndex: -3 },
        ],
      },
    });

    const result = await inspectApplePef(fromBuffer(container));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;

    expect(result.limitations).toEqual([]);
    expect(result.facts.loader).toMatchObject({
      main_section: -1,
      init_section: 0,
      term_section: 2,
      exported_symbols: [
        { name: "main", section_index: 0 },
        { name: "AbsSym", section_index: -2 },
        { name: "ReExp", section_index: -3 },
      ],
    });
  });

  it("refuses in-bounds section counts and loader sizes past fixed ceilings", async () => {
    const tooManySections = Buffer.concat([
      applePefContainer({
        sections: [],
        sectionCountOverride: PEF_MAX_SECTIONS + 1,
      }),
      Buffer.alloc((PEF_MAX_SECTIONS + 1) * PEF_SECTION_HEADER_BYTES),
    ]);
    await expect(
      inspectApplePef(fromBuffer(tooManySections)),
    ).rejects.toMatchObject({
      kind: "limit",
      failure: {
        limit: { name: PEF_SECTION_COUNT_LIMIT, maximum: PEF_MAX_SECTIONS },
      },
    });

    const hugeLoader = applePefContainer({
      sections: [
        {
          sectionKind: 4,
          shareKind: 4,
          data: Buffer.alloc(PEF_MAX_LOADER_BYTES + 1),
        },
      ],
    });
    await expect(inspectApplePef(fromBuffer(hugeLoader))).rejects.toMatchObject(
      {
        kind: "limit",
        failure: {
          limit: {
            name: PEF_LOADER_BYTES_LIMIT,
            maximum: PEF_MAX_LOADER_BYTES,
          },
        },
      },
    );
  });

  it("reports truncation before fixed ceilings for out-of-range extents", async () => {
    const truncatedSectionTable = applePefContainer({
      sections: [],
      sectionCountOverride: PEF_MAX_SECTIONS + 1,
    });
    await expect(
      inspectApplePef(fromBuffer(truncatedSectionTable)),
    ).rejects.toMatchObject({ kind: "truncated" });

    const outOfRangeLoader = applePefContainer({
      sections: [
        { name: "code", sectionKind: 0, shareKind: 4, data: SAMPLE_PPC_CODE },
        {
          sectionKind: 4,
          shareKind: 4,
          packedSizeOverride: PEF_MAX_LOADER_BYTES + 1,
          data: Buffer.alloc(64),
        },
      ],
    });
    const result = await inspectApplePef(fromBuffer(outOfRangeLoader));
    expect(result.kind).toBe("apple-pef");
    if (result.kind !== "apple-pef") return;
    expect(result.facts.loader).toBeNull();
    expect(result.facts.sections).toHaveLength(2);
    expect(result.facts.sections[0]?.in_bounds).toBe(true);
    expect(result.facts.sections[1]?.in_bounds).toBe(false);
    expect(
      result.entries.filter((entry) => entry.role === "section"),
    ).toHaveLength(2);
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "extends past the end of the file and could not be parsed",
        ),
      ]),
    );
  });

  it("returns unrecognized for non-PEF bytes and throws truncated for short headers", async () => {
    expect(await inspectApplePef(fromBuffer(Buffer.from("ELF")))).toMatchObject(
      { kind: "unrecognized" },
    );
    await expect(
      inspectApplePef(fromBuffer(Buffer.from("Joy!peffpwpc"))),
    ).rejects.toMatchObject({ kind: "truncated" });
  });

  it("reports file offsets and byte bounds on truncated imported library, imported symbol, and export symbol tables", async () => {
    const loader = pefLoaderSection({
      importedLibraries: [
        { name: "LibA", importedSymbolCount: 1, firstImportedSymbol: 0 },
      ],
      importedSymbols: [{ name: "SymA", symbolClass: 2 }],
      exportedSymbols: [{ name: "ExpA", symbolClass: 2 }],
    });
    const loaderOffset =
      applePefContainer({
        sections: [{ sectionKind: 4, shareKind: 4, data: loader }],
      }).length - loader.length;

    const shortLibs = Buffer.from(loader.subarray(0, 64));
    const libRes = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [{ sectionKind: 4, shareKind: 4, data: shortLibs }],
        }),
      ),
    );
    expect(libRes.kind).toBe("apple-pef");
    if (libRes.kind === "apple-pef")
      expect(libRes.limitations).toContain(
        `PEF loader imported library table at file offset ${loaderOffset + 56} is truncated: 8 byte(s) are available and 24 byte(s) are required.`,
      );

    const shortImpSyms = Buffer.from(loader.subarray(0, 82));
    const symRes = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [{ sectionKind: 4, shareKind: 4, data: shortImpSyms }],
        }),
      ),
    );
    expect(symRes.kind).toBe("apple-pef");
    if (symRes.kind === "apple-pef")
      expect(symRes.limitations).toContain(
        `PEF loader imported symbol table at file offset ${loaderOffset + 80} is truncated: 2 byte(s) are available and 4 byte(s) are required.`,
      );

    const shortExpSyms = Buffer.from(loader.subarray(0, loader.length - 4));
    const expSymOffset = shortExpSyms.length - 6;
    const expRes = await inspectApplePef(
      fromBuffer(
        applePefContainer({
          sections: [{ sectionKind: 4, shareKind: 4, data: shortExpSyms }],
        }),
      ),
    );
    expect(expRes.kind).toBe("apple-pef");
    if (expRes.kind === "apple-pef")
      expect(expRes.limitations).toContain(
        `PEF loader export symbol table at file offset ${loaderOffset + expSymOffset} is truncated: 6 byte(s) are available and 10 byte(s) are required.`,
      );
  });
});
