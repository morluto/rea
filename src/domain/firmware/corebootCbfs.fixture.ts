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
  /** Optional explicit cbfs_file.offset (e.g. 4096 for aligned XIP stages/FSP). */
  readonly dataOffset?: number;
  /** Optional raw attribute bytes (overrides generated BCZL/StgH/hsaH attributes). */
  readonly rawAttributes?: Buffer;
}

export interface CorebootCbfsFixtureOptions {
  readonly includeFmap?: boolean;
  readonly fmapOffset?: number;
  readonly cbfsStart?: number;
  readonly fmapName?: string;
  readonly includeMasterHeader?: boolean;
  readonly writeEofPointer?: boolean;
  readonly alignment?: number;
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

/**
 * Build a synthetic Coreboot SELF payload (`CODE` + optional `DATA` + `ENTR`)
 * using Coreboot's exact 28-byte `struct cbfs_payload_segment` layout.
 */
export const buildSyntheticSelfPayload = (
  entryPoint = 0x0010_0000n,
  codeBytes = Buffer.from([0x90, 0x90, 0xc3, 0x00]),
  extraDataSegments: readonly Buffer[] = [],
): Buffer => {
  const segBytes = 28;
  const segCount = 1 + extraDataSegments.length + 1; // CODE + DATA* + ENTR
  const headerBytes = segCount * segBytes;
  const totalData =
    codeBytes.length + extraDataSegments.reduce((s, d) => s + d.length, 0);
  const buf = Buffer.alloc(headerBytes + totalData);
  let dataCursor = headerBytes;

  // Segment 0: CODE (28 bytes: type, compression, offset, load_addr[8], len, mem_len)
  buf.write("CODE", 0, "ascii");
  buf.writeUInt32BE(0, 4); // compression = none
  buf.writeUInt32BE(dataCursor, 8); // offset
  buf.writeBigUInt64BE(entryPoint, 12);
  buf.writeUInt32BE(codeBytes.length, 20);
  buf.writeUInt32BE(codeBytes.length, 24); // mem_len
  codeBytes.copy(buf, dataCursor);
  dataCursor += codeBytes.length;

  // Optional DATA segments
  for (let i = 0; i < extraDataSegments.length; i++) {
    const seg = extraDataSegments[i]!;
    const segOff = (1 + i) * segBytes;
    buf.write("DATA", segOff, "ascii");
    buf.writeUInt32BE(0, segOff + 4);
    buf.writeUInt32BE(dataCursor, segOff + 8);
    buf.writeBigUInt64BE(entryPoint + BigInt(0x1000 * (i + 1)), segOff + 12);
    buf.writeUInt32BE(seg.length, segOff + 20);
    buf.writeUInt32BE(seg.length, segOff + 24);
    seg.copy(buf, dataCursor);
    dataCursor += seg.length;
  }

  // Final segment: ENTR
  const entrOff = (1 + extraDataSegments.length) * segBytes;
  buf.write("ENTR", entrOff, "ascii");
  buf.writeUInt32BE(0, entrOff + 4);
  buf.writeUInt32BE(0, entrOff + 8);
  buf.writeBigUInt64BE(entryPoint, entrOff + 12);
  buf.writeUInt32BE(0, entrOff + 20);
  buf.writeUInt32BE(0, entrOff + 24);
  return buf;
};

const encodeLarchiveEntry = (entry: CorebootCbfsFixtureEntry): Buffer => {
  const nameBuf = Buffer.from(`${entry.name}\0`, "utf8");
  const nameAlignedLen = alignUp(24 + nameBuf.length, 4) - 24;
  let attrsBuf: Buffer;
  if (entry.rawAttributes !== undefined) {
    attrsBuf = entry.rawAttributes;
  } else {
    const attrParts: Buffer[] = [];
    if (
      entry.compression !== undefined ||
      entry.decompressedSize !== undefined
    ) {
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
    attrsBuf = Buffer.concat(attrParts);
  }

  const attrOff = attrsBuf.length > 0 ? 24 + nameAlignedLen : 0;
  const minDataOff = alignUp(24 + nameAlignedLen + attrsBuf.length, 4);
  const dataOff =
    entry.dataOffset !== undefined
      ? Math.max(minDataOff, entry.dataOffset)
      : minDataOff;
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
  const fmapOffset = options.fmapOffset ?? 0;
  const includeMasterHeader = options.includeMasterHeader ?? true;
  const writeEofPointer = options.writeEofPointer ?? true;
  const alignment = options.alignment ?? COREBOOT_CBFS_DEFAULT_ALIGNMENT;
  const romSize = options.romSize ?? 0x4000;
  const cbfsStart = options.cbfsStart ?? (includeFmap ? 0x200 : 0x000);
  const rom = Buffer.alloc(romSize, 0xff);

  if (includeFmap) {
    const areas = [
      { name: "BIOS", offset: 0, size: romSize, flags: 0x01 },
      {
        name: "FMAP",
        offset: fmapOffset,
        size: cbfsStart - fmapOffset,
        flags: 0x05,
      },
      {
        name: "COREBOOT",
        offset: cbfsStart,
        size: romSize - cbfsStart,
        flags: 0x01,
      },
    ];
    rom.fill(
      0,
      fmapOffset,
      fmapOffset +
        COREBOOT_FMAP_HEADER_BYTES +
        areas.length * COREBOOT_FMAP_AREA_BYTES,
    );
    rom.write("__FMAP__", fmapOffset, "ascii");
    rom[fmapOffset + 8] = 1;
    rom[fmapOffset + 9] = 1;
    rom.writeBigUInt64LE(0x0000_0000_ffff_c000n, fmapOffset + 10);
    rom.writeUInt32LE(romSize, fmapOffset + 18);
    rom.write(options.fmapName ?? "FLASH", fmapOffset + 22, "ascii");
    rom.writeUInt16LE(areas.length, fmapOffset + 54);
    for (let i = 0; i < areas.length; i++) {
      const a = areas[i]!;
      const off =
        fmapOffset + COREBOOT_FMAP_HEADER_BYTES + i * COREBOOT_FMAP_AREA_BYTES;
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
    mh.writeUInt32BE(alignment, 16);
    mh.writeUInt32BE(cbfsStart, 20);
    mh.writeUInt32BE(options.architecture ?? 0x0000_0001, 24); // x86
    const mhFile = encodeLarchiveEntry({
      name: "cbfs master header",
      type: 0x02,
      data: mh,
    });
    const mhDataOff = cursor + mhFile.readUInt32BE(20);
    mhFile.copy(rom, cursor);
    if (writeEofPointer) {
      // Write x86 top-of-ROM relative pointer to ORBC at EOF - 4.
      rom.writeInt32LE(mhDataOff - romSize, romSize - 4);
    }
    cursor = alignUp(cursor + mhFile.length, alignment);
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
    cursor = alignUp(cursor + encoded.length, alignment);
  }

  return rom;
};
