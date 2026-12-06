import {
  COREBOOT_CBFS_DEFAULT_ALIGNMENT,
  COREBOOT_CBFS_HEADER_MAGIC,
  COREBOOT_CBFS_HEADER_VERSION2,
  COREBOOT_FMAP_AREA_BYTES,
  COREBOOT_FMAP_HEADER_BYTES,
  alignUp,
} from "./corebootCbfs.js";

export interface CorebootCbfsFixtureEntry {
  readonly name: string;
  readonly type: number;
  readonly data: Buffer;
  readonly compression?: "none" | "lzma" | "lz4" | "zstd";
  readonly decompressedSize?: number;
  readonly stageHeader?: {
    readonly loadAddress: bigint;
    readonly entryOffset: number;
    readonly memoryLength: number;
  };
  readonly sha256Hex?: string;
}

export interface CorebootCbfsFixtureOptions {
  readonly includeFmap?: boolean;
  readonly fmapName?: string;
  readonly includeMasterHeader?: boolean;
  readonly architecture?: number;
  readonly romSize?: number;
  readonly entries?: readonly CorebootCbfsFixtureEntry[];
}

const COMPRESSION_CODES: Record<
  NonNullable<CorebootCbfsFixtureEntry["compression"]>,
  number
> = {
  none: 0,
  lzma: 1,
  lz4: 2,
  zstd: 3,
};

/** Build a synthetic Coreboot SELF payload (`CODE` + `ENTR`) header + code body. */
export const buildSyntheticSelfPayload = (
  entryPoint = 0x0010_0000n,
  codeBytes = Buffer.from([0x90, 0x90, 0xc3, 0x00]),
): Buffer => {
  const segCount = 2; // CODE + ENTR
  const headerBytes = segCount * 24;
  const buf = Buffer.alloc(headerBytes + codeBytes.length);
  // Segment 0: CODE
  buf.write("CODE", 0, "ascii");
  buf.writeUInt32BE(0, 4); // compression = none
  buf.writeUInt32BE(headerBytes, 8); // offset
  buf.writeBigUInt64BE(entryPoint, 12);
  buf.writeUInt32BE(codeBytes.length, 20);
  // Segment 1: ENTR
  buf.write("ENTR", 24, "ascii");
  buf.writeUInt32BE(0, 28);
  buf.writeUInt32BE(0, 32);
  buf.writeBigUInt64BE(entryPoint, 36);
  buf.writeUInt32BE(0, 44);
  codeBytes.copy(buf, headerBytes);
  return buf;
};

const encodeLarchiveEntry = (entry: CorebootCbfsFixtureEntry): Buffer => {
  const nameBuf = Buffer.from(`${entry.name}\0`, "utf8");
  const nameAlignedLen = alignUp(24 + nameBuf.length, 4) - 24;
  const attrParts: Buffer[] = [];

  if (entry.compression !== undefined || entry.decompressedSize !== undefined) {
    const attr = Buffer.alloc(16);
    attr.write("BCZL", 0, "ascii");
    attr.writeUInt32BE(16, 4);
    attr.writeUInt32BE(COMPRESSION_CODES[entry.compression ?? "none"], 8);
    attr.writeUInt32BE(entry.decompressedSize ?? entry.data.length, 12);
    attrParts.push(attr);
  }
  if (entry.stageHeader !== undefined) {
    const attr = Buffer.alloc(24);
    attr.write("StgH", 0, "ascii");
    attr.writeUInt32BE(24, 4);
    attr.writeBigUInt64BE(entry.stageHeader.loadAddress, 8);
    attr.writeUInt32BE(entry.stageHeader.entryOffset, 16);
    attr.writeUInt32BE(entry.stageHeader.memoryLength, 20);
    attrParts.push(attr);
  }
  if (entry.sha256Hex !== undefined) {
    const digest = Buffer.from(entry.sha256Hex, "hex");
    const attr = Buffer.alloc(12 + digest.length);
    attr.write("hsaH", 0, "ascii");
    attr.writeUInt32BE(attr.length, 4);
    attr.writeUInt32BE(2, 8); // VB2_HASH_SHA256
    digest.copy(attr, 12);
    attrParts.push(attr);
  }

  const attrsBuf = Buffer.concat(attrParts);
  const attrOff = attrsBuf.length > 0 ? 24 + nameAlignedLen : 0;
  const dataOff = alignUp(24 + nameAlignedLen + attrsBuf.length, 4);
  const totalLen = dataOff + entry.data.length;
  const out = Buffer.alloc(totalLen, 0x00);

  out.write("LARCHIVE", 0, "ascii");
  out.writeUInt32BE(entry.data.length, 8);
  out.writeUInt32BE(entry.type >>> 0, 12);
  out.writeUInt32BE(attrOff, 16);
  out.writeUInt32BE(dataOff, 20);
  nameBuf.copy(out, 24);
  if (attrsBuf.length > 0) attrsBuf.copy(out, attrOff);
  entry.data.copy(out, dataOff);
  return out;
};

/** Build a synthetic Coreboot CBFS / FMAP ROM image. */
export const buildCorebootCbfsRom = (
  options: CorebootCbfsFixtureOptions = {},
): Buffer => {
  const includeFmap = options.includeFmap ?? true;
  const includeMasterHeader = options.includeMasterHeader ?? true;
  const romSize = options.romSize ?? 0x4000;
  const cbfsStart = includeFmap ? 0x200 : 0x000;
  const rom = Buffer.alloc(romSize, 0xff);

  if (includeFmap) {
    const areas = [
      { name: "BIOS", offset: 0, size: romSize, flags: 0x01 },
      { name: "FMAP", offset: 0, size: cbfsStart, flags: 0x05 },
      {
        name: "COREBOOT",
        offset: cbfsStart,
        size: romSize - cbfsStart,
        flags: 0x01,
      },
    ];
    rom.fill(
      0,
      0,
      COREBOOT_FMAP_HEADER_BYTES + areas.length * COREBOOT_FMAP_AREA_BYTES,
    );
    rom.write("__FMAP__", 0, "ascii");
    rom[8] = 1;
    rom[9] = 1;
    rom.writeBigUInt64LE(0x0000_0000_ffff_c000n, 10);
    rom.writeUInt32LE(romSize, 18);
    rom.write(options.fmapName ?? "FLASH", 22, "ascii");
    rom.writeUInt16LE(areas.length, 54);
    for (let i = 0; i < areas.length; i++) {
      const a = areas[i]!;
      const off = COREBOOT_FMAP_HEADER_BYTES + i * COREBOOT_FMAP_AREA_BYTES;
      rom.writeUInt32LE(a.offset, off);
      rom.writeUInt32LE(a.size, off + 4);
      rom.write(a.name, off + 8, "ascii");
      rom.writeUInt16LE(a.flags, off + 40);
    }
  }

  let cursor = cbfsStart;
  if (includeMasterHeader) {
    const mh = Buffer.alloc(32);
    mh.writeUInt32BE(COREBOOT_CBFS_HEADER_MAGIC, 0);
    mh.writeUInt32BE(COREBOOT_CBFS_HEADER_VERSION2, 4);
    mh.writeUInt32BE(romSize, 8);
    mh.writeUInt32BE(0x100, 12);
    mh.writeUInt32BE(COREBOOT_CBFS_DEFAULT_ALIGNMENT, 16);
    mh.writeUInt32BE(cbfsStart, 20);
    mh.writeUInt32BE(options.architecture ?? 0x0000_0001, 24); // x86
    const mhFile = encodeLarchiveEntry({
      name: "cbfs master header",
      type: 0x02,
      data: mh,
    });
    const mhDataOff = cursor + mhFile.readUInt32BE(20);
    mhFile.copy(rom, cursor);
    // Write x86 top-of-ROM relative pointer to ORBC at EOF - 4.
    rom.writeInt32LE(mhDataOff - romSize, romSize - 4);
    cursor = alignUp(cursor + mhFile.length, COREBOOT_CBFS_DEFAULT_ALIGNMENT);
  }

  const entries: readonly CorebootCbfsFixtureEntry[] = options.entries ?? [
    {
      name: "fallback/romstage",
      type: 0x11, // stage
      data: Buffer.from("ROMSTAGE_CODE_BYTES", "ascii"),
      compression: "none",
      stageHeader: {
        loadAddress: 0x0000_0000_fffe_0000n,
        entryOffset: 0x10,
        memoryLength: 0x2000,
      },
      sha256Hex: "a".repeat(64),
    },
    {
      name: "fallback/payload",
      type: 0x20, // SELF
      data: buildSyntheticSelfPayload(0x0010_0000n),
      compression: "none",
    },
    {
      name: "config",
      type: 0x50, // raw
      data: Buffer.from("CONFIG_BOARD_QEMU=y\n", "utf8"),
      compression: "none",
    },
    {
      name: "fallback/ramstage",
      type: 0x11,
      data: Buffer.from([0x5d, 0x00, 0x00, 0x80, 0x00, 0xaa, 0xbb, 0xcc]),
      compression: "lzma",
      decompressedSize: 4096,
    },
  ];

  for (const entry of entries) {
    const encoded = encodeLarchiveEntry(entry);
    encoded.copy(rom, cursor);
    cursor = alignUp(cursor + encoded.length, COREBOOT_CBFS_DEFAULT_ALIGNMENT);
  }

  return rom;
};
