import {
  PEF_CONTAINER_HEADER_BYTES,
  PEF_EXPORTED_KEY_BYTES,
  PEF_EXPORTED_SYMBOL_BYTES,
  PEF_IMPORTED_LIBRARY_BYTES,
  PEF_IMPORTED_SYMBOL_BYTES,
  PEF_LOADER_HEADER_BYTES,
  PEF_SECTION_HEADER_BYTES,
} from "./pef.js";

export interface PefFixtureImportedLibrary {
  readonly name: string;
  readonly oldImpVersion?: number;
  readonly currentVersion?: number;
  readonly importedSymbolCount?: number;
  readonly firstImportedSymbol?: number;
  readonly options?: number;
}

export interface PefFixtureImportedSymbol {
  readonly name: string;
  readonly symbolClass?: number;
  readonly weak?: boolean;
}

export interface PefFixtureExportedSymbol {
  readonly name: string;
  readonly symbolClass?: number;
  readonly symbolValue?: number;
  readonly sectionIndex?: number;
}

export interface PefFixtureLoaderOptions {
  readonly mainSection?: number;
  readonly mainOffset?: number;
  readonly initSection?: number;
  readonly initOffset?: number;
  readonly termSection?: number;
  readonly termOffset?: number;
  readonly relocSectionCount?: number;
  readonly exportHashTablePower?: number;
  readonly importedLibraries?: readonly PefFixtureImportedLibrary[];
  readonly importedSymbols?: readonly PefFixtureImportedSymbol[];
  readonly exportedSymbols?: readonly PefFixtureExportedSymbol[];
  readonly rawBytes?: Buffer;
}

export interface PefFixtureSectionOptions {
  readonly name?: string;
  readonly nameOffsetOverride?: number;
  readonly defaultAddress?: number;
  readonly totalSize?: number;
  readonly unpackedSize?: number;
  readonly packedSizeOverride?: number;
  readonly containerOffsetOverride?: number;
  readonly sectionKind: number;
  readonly shareKind?: number;
  readonly alignment?: number;
  readonly reservedA?: number;
  readonly data?: Buffer;
}

export interface PefFixtureOptions {
  readonly architecture?: string | Buffer;
  readonly formatVersion?: number;
  readonly dateTimeStamp?: number;
  readonly oldDefVersion?: number;
  readonly oldImpVersion?: number;
  readonly currentVersion?: number;
  readonly instSectionCount?: number;
  readonly sectionCountOverride?: number;
  readonly reservedA?: number;
  readonly sections?: readonly PefFixtureSectionOptions[];
  readonly loader?: PefFixtureLoaderOptions;
}

/** Sample synthetic PowerPC machine words (`li r3, 0; blr`). */
export const SAMPLE_PPC_CODE = Buffer.from([
  0x38, 0x60, 0x00, 0x00, 0x4e, 0x80, 0x00, 0x20,
]);

/** Sample synthetic constant section payload. */
export const SAMPLE_CONST_DATA = Buffer.from("ClassicMacPEF\0", "ascii");

/** Sample synthetic pattern-initialized data (`pidata`) opcode stream. */
export const SAMPLE_PIDATA = Buffer.from([0x04, 0x00, 0x00, 0x00]);

/** Synthetic HFS-epoch timestamp: 2001-03-24T00:00:00.000Z. */
export const SAMPLE_HFS_TIMESTAMP = 3_068_236_800;

/** Build a synthetic PEF loader section payload with imports and exports. */
export const pefLoaderSection = (
  options: PefFixtureLoaderOptions = {},
): Buffer => {
  if (options.rawBytes !== undefined) return Buffer.from(options.rawBytes);
  const libraries = options.importedLibraries ?? [
    {
      name: "InterfaceLib",
      oldImpVersion: 0x0800_0000,
      currentVersion: 0x0850_0000,
      importedSymbolCount: 2,
      firstImportedSymbol: 0,
      options: 0x80, // init-before
    },
    {
      name: "StdCLib",
      oldImpVersion: 0x0100_0000,
      currentVersion: 0x0102_0000,
      importedSymbolCount: 1,
      firstImportedSymbol: 2,
      options: 0x40, // weak
    },
  ];
  const importedSymbols = options.importedSymbols ?? [
    { name: "NewWindow", symbolClass: 2, weak: false },
    { name: "DisposeWindow", symbolClass: 2, weak: false },
    { name: "malloc", symbolClass: 2, weak: true },
  ];
  const exportedSymbols = options.exportedSymbols ?? [
    { name: "main", symbolClass: 2, symbolValue: 0x0000_0000, sectionIndex: 0 },
    {
      name: "kAppVersion",
      symbolClass: 1,
      symbolValue: 0x0000_0004,
      sectionIndex: 1,
    },
  ];

  // Build loader string table for null-terminated import names and sized export names.
  const stringChunks: Buffer[] = [];
  let stringCursor = 0;
  const appendCString = (value: string): number => {
    const start = stringCursor;
    const encoded = Buffer.from(`${value}\0`, "utf8");
    stringChunks.push(encoded);
    stringCursor += encoded.length;
    return start;
  };
  const appendSizedString = (
    value: string,
  ): { offset: number; length: number } => {
    const start = stringCursor;
    const encoded = Buffer.from(value, "utf8");
    stringChunks.push(encoded);
    stringCursor += encoded.length;
    return { offset: start, length: encoded.length };
  };

  const libNameOffsets = libraries.map((lib) => appendCString(lib.name));
  const impSymNameOffsets = importedSymbols.map((sym) =>
    appendCString(sym.name),
  );
  const expSymStrings = exportedSymbols.map((sym) =>
    appendSizedString(sym.name),
  );
  const stringTable = Buffer.concat(stringChunks);

  const hashPower = options.exportHashTablePower ?? 1;
  const hashSlotCount = 1 << hashPower;
  const relocSectionCount = options.relocSectionCount ?? 0;

  const librariesOffset = PEF_LOADER_HEADER_BYTES;
  const impSymbolsOffset =
    librariesOffset + libraries.length * PEF_IMPORTED_LIBRARY_BYTES;
  const relocHeadersOffset =
    impSymbolsOffset + importedSymbols.length * PEF_IMPORTED_SYMBOL_BYTES;
  const relocInstrOffset = relocHeadersOffset + relocSectionCount * 12;
  const loaderStringsOffset = relocInstrOffset;
  const exportHashOffset = loaderStringsOffset + stringTable.length;
  const exportKeyOffset = exportHashOffset + hashSlotCount * 4;
  const exportSymbolOffset =
    exportKeyOffset + exportedSymbols.length * PEF_EXPORTED_KEY_BYTES;
  const totalBytes =
    exportSymbolOffset + exportedSymbols.length * PEF_EXPORTED_SYMBOL_BYTES;

  const out = Buffer.alloc(totalBytes);
  out.writeInt32BE(options.mainSection ?? 0, 0);
  out.writeUInt32BE(options.mainOffset ?? 0, 4);
  out.writeInt32BE(options.initSection ?? -1, 8);
  out.writeUInt32BE(options.initOffset ?? 0, 12);
  out.writeInt32BE(options.termSection ?? -1, 16);
  out.writeUInt32BE(options.termOffset ?? 0, 20);
  out.writeUInt32BE(libraries.length, 24);
  out.writeUInt32BE(importedSymbols.length, 28);
  out.writeUInt32BE(relocSectionCount, 32);
  out.writeUInt32BE(relocInstrOffset, 36);
  out.writeUInt32BE(loaderStringsOffset, 40);
  out.writeUInt32BE(exportHashOffset, 44);
  out.writeUInt32BE(hashPower, 48);
  out.writeUInt32BE(exportedSymbols.length, 52);

  for (let index = 0; index < libraries.length; index += 1) {
    const lib = libraries[index]!;
    const base = librariesOffset + index * PEF_IMPORTED_LIBRARY_BYTES;
    out.writeUInt32BE(libNameOffsets[index]!, base);
    out.writeUInt32BE(lib.oldImpVersion ?? 0, base + 4);
    out.writeUInt32BE(lib.currentVersion ?? 0, base + 8);
    out.writeUInt32BE(lib.importedSymbolCount ?? 0, base + 12);
    out.writeUInt32BE(lib.firstImportedSymbol ?? 0, base + 16);
    out[base + 20] = lib.options ?? 0;
  }

  for (let index = 0; index < importedSymbols.length; index += 1) {
    const sym = importedSymbols[index]!;
    const classByte =
      ((sym.symbolClass ?? 0) & 0x7f) | (sym.weak === true ? 0x80 : 0);
    const word =
      ((classByte << 24) | (impSymNameOffsets[index]! & 0x00ff_ffff)) >>> 0;
    out.writeUInt32BE(
      word,
      impSymbolsOffset + index * PEF_IMPORTED_SYMBOL_BYTES,
    );
  }

  stringTable.copy(out, loaderStringsOffset);

  for (let index = 0; index < exportedSymbols.length; index += 1) {
    const sym = exportedSymbols[index]!;
    const str = expSymStrings[index]!;
    const key = (((str.length & 0xffff) << 16) | (index & 0xffff)) >>> 0;
    out.writeUInt32BE(key, exportKeyOffset + index * PEF_EXPORTED_KEY_BYTES);

    const recordBase = exportSymbolOffset + index * PEF_EXPORTED_SYMBOL_BYTES;
    const classAndName =
      ((((sym.symbolClass ?? 0) & 0xff) << 24) | (str.offset & 0x00ff_ffff)) >>>
      0;
    out.writeUInt32BE(classAndName, recordBase);
    out.writeUInt32BE(sym.symbolValue ?? 0, recordBase + 4);
    out.writeInt16BE(sym.sectionIndex ?? 0, recordBase + 8);
  }

  return out;
};

/** Build a synthetic Classic Mac OS PEF (`Joy!peff`) container for tests and demos. */
export const applePefContainer = (options: PefFixtureOptions = {}): Buffer => {
  const sections: readonly PefFixtureSectionOptions[] = options.sections ?? [
    {
      name: "__text",
      sectionKind: 0,
      shareKind: 4,
      alignment: 4,
      defaultAddress: 0x0000_0000,
      data: SAMPLE_PPC_CODE,
    },
    {
      name: "__const",
      sectionKind: 3,
      shareKind: 4,
      alignment: 2,
      defaultAddress: 0x0000_1000,
      data: SAMPLE_CONST_DATA,
    },
    {
      sectionKind: 4,
      shareKind: 4,
      alignment: 2,
      data: pefLoaderSection(options.loader),
    },
  ];

  // Build section name table for named sections.
  const nameChunks: Buffer[] = [];
  let nameCursor = 0;
  const nameOffsets: number[] = [];
  for (const section of sections) {
    if (section.nameOffsetOverride !== undefined) {
      nameOffsets.push(section.nameOffsetOverride);
    } else if (section.name !== undefined) {
      nameOffsets.push(nameCursor);
      const encoded = Buffer.from(`${section.name}\0`, "utf8");
      nameChunks.push(encoded);
      nameCursor += encoded.length;
    } else {
      nameOffsets.push(-1);
    }
  }
  const nameTable = Buffer.concat(nameChunks);

  const sectionTableBytes = sections.length * PEF_SECTION_HEADER_BYTES;
  const dataStartUnaligned =
    PEF_CONTAINER_HEADER_BYTES + sectionTableBytes + nameTable.length;
  // Pad to 16-byte boundary before section payloads when any section has data.
  const dataStart = (dataStartUnaligned + 15) & ~15;

  const sectionOffsets: number[] = [];
  const dataChunks: Buffer[] = [];
  let cursor = dataStart;
  for (const section of sections) {
    const payload = section.data ?? Buffer.alloc(0);
    if (section.containerOffsetOverride !== undefined) {
      sectionOffsets.push(section.containerOffsetOverride);
    } else if (payload.length > 0) {
      sectionOffsets.push(cursor);
      dataChunks.push(payload);
      cursor += payload.length;
    } else {
      sectionOffsets.push(0);
    }
  }

  const header = Buffer.alloc(PEF_CONTAINER_HEADER_BYTES);
  header.write("Joy!peff", 0, "ascii");
  const arch = options.architecture ?? "pwpc";
  if (typeof arch === "string") header.write(arch.slice(0, 4), 8, "ascii");
  else arch.subarray(0, 4).copy(header, 8);
  header.writeUInt32BE(options.formatVersion ?? 1, 12);
  header.writeUInt32BE(options.dateTimeStamp ?? SAMPLE_HFS_TIMESTAMP, 16);
  header.writeUInt32BE(options.oldDefVersion ?? 0, 20);
  header.writeUInt32BE(options.oldImpVersion ?? 0, 24);
  header.writeUInt32BE(options.currentVersion ?? 0x0100_0000, 28);
  header.writeUInt16BE(options.sectionCountOverride ?? sections.length, 32);
  const defaultInstCount = sections.filter(
    (s) =>
      s.sectionKind === 0 ||
      s.sectionKind === 1 ||
      s.sectionKind === 2 ||
      s.sectionKind === 3 ||
      s.sectionKind === 6,
  ).length;
  header.writeUInt16BE(options.instSectionCount ?? defaultInstCount, 34);
  header.writeUInt32BE(options.reservedA ?? 0, 36);

  const sectionHeaders = Buffer.alloc(sectionTableBytes);
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]!;
    const payload = section.data ?? Buffer.alloc(0);
    const base = index * PEF_SECTION_HEADER_BYTES;
    sectionHeaders.writeInt32BE(nameOffsets[index]!, base);
    sectionHeaders.writeUInt32BE(section.defaultAddress ?? 0, base + 4);
    sectionHeaders.writeUInt32BE(section.totalSize ?? payload.length, base + 8);
    sectionHeaders.writeUInt32BE(
      section.unpackedSize ?? payload.length,
      base + 12,
    );
    sectionHeaders.writeUInt32BE(
      section.packedSizeOverride ?? payload.length,
      base + 16,
    );
    sectionHeaders.writeUInt32BE(sectionOffsets[index]!, base + 20);
    sectionHeaders[base + 24] = section.sectionKind & 0xff;
    sectionHeaders[base + 25] = (section.shareKind ?? 4) & 0xff;
    sectionHeaders[base + 26] = (section.alignment ?? 2) & 0xff;
    sectionHeaders[base + 27] = (section.reservedA ?? 0) & 0xff;
  }

  const padding =
    dataChunks.length > 0
      ? Buffer.alloc(Math.max(0, dataStart - dataStartUnaligned))
      : Buffer.alloc(0);

  return Buffer.concat([
    header,
    sectionHeaders,
    nameTable,
    padding,
    ...dataChunks,
  ]);
};
