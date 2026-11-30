import {
  PSP_PBP_SLOTS,
  type PspPbpSlot,
} from "./formatMetadata/packageAndGameMetadata.js";
import { PSP_PBP_HEADER_BYTES, PSP_SFO_HEADER_BYTES } from "./pspPbp.js";

/** One synthetic PARAM.SFO entry for test fixtures. */
export type ParamSfoFixtureEntry =
  | {
      readonly key: string;
      readonly format: "utf8";
      readonly value: string;
      readonly maxLen?: number;
    }
  | {
      readonly key: string;
      readonly format: "utf8-non-terminated";
      readonly value: string;
      readonly maxLen?: number;
    }
  | {
      readonly key: string;
      readonly format: "uint32";
      readonly value: number;
    }
  | {
      readonly key: string;
      readonly format: "raw";
      readonly dataFormat: number;
      readonly bytes: Buffer;
      readonly maxLen?: number;
    };

const align4 = (value: number): number => (value + 3) & ~3;

/** Build a synthetic `\x00PSF` (`PARAM.SFO`) table from explicit entries. */
export const buildParamSfoFixture = (
  entries: readonly ParamSfoFixtureEntry[],
  version = 0x0000_0101,
): Buffer => {
  const keyChunks: Buffer[] = [];
  const keyOffsets: number[] = [];
  let keyCursor = 0;
  for (const entry of entries) {
    keyOffsets.push(keyCursor);
    const keyBuf = Buffer.concat([
      Buffer.from(entry.key, "utf8"),
      Buffer.from([0]),
    ]);
    keyChunks.push(keyBuf);
    keyCursor += keyBuf.length;
  }
  const keyTableRaw = Buffer.concat(keyChunks);
  const keyTablePaddedLen = align4(keyTableRaw.length);
  const keyTable = Buffer.alloc(keyTablePaddedLen);
  keyTableRaw.copy(keyTable);

  const dataChunks: Buffer[] = [];
  const dataMeta: {
    readonly formatCode: number;
    readonly dataLen: number;
    readonly dataMaxLen: number;
    readonly dataOffset: number;
  }[] = [];
  let dataCursor = 0;

  for (const entry of entries) {
    let formatCode: number;
    let payload: Buffer;
    let maxLen: number;
    if (entry.format === "utf8") {
      formatCode = 0x0204;
      payload = Buffer.concat([
        Buffer.from(entry.value, "utf8"),
        Buffer.from([0]),
      ]);
      maxLen = entry.maxLen ?? align4(payload.length);
    } else if (entry.format === "utf8-non-terminated") {
      formatCode = 0x0004;
      payload = Buffer.from(entry.value, "utf8");
      maxLen = entry.maxLen ?? align4(Math.max(payload.length, 4));
    } else if (entry.format === "uint32") {
      formatCode = 0x0404;
      payload = Buffer.alloc(4);
      payload.writeUInt32LE(entry.value >>> 0, 0);
      maxLen = 4;
    } else {
      formatCode = entry.dataFormat;
      payload = entry.bytes;
      maxLen = entry.maxLen ?? align4(Math.max(payload.length, 4));
    }
    const slot = Buffer.alloc(maxLen);
    payload.copy(slot);
    dataMeta.push({
      formatCode,
      dataLen: payload.length,
      dataMaxLen: maxLen,
      dataOffset: dataCursor,
    });
    dataChunks.push(slot);
    dataCursor += maxLen;
  }

  const indexBytes = entries.length * 16;
  const keyTableStart = PSP_SFO_HEADER_BYTES + indexBytes;
  const dataTableStart = keyTableStart + keyTable.length;

  const header = Buffer.alloc(PSP_SFO_HEADER_BYTES);
  header.set([0x00, 0x50, 0x53, 0x46], 0);
  header.writeUInt32LE(version >>> 0, 4);
  header.writeUInt32LE(keyTableStart, 8);
  header.writeUInt32LE(dataTableStart, 12);
  header.writeUInt32LE(entries.length, 16);

  const indexTable = Buffer.alloc(indexBytes);
  for (let index = 0; index < entries.length; index += 1) {
    const base = index * 16;
    const meta = dataMeta[index]!;
    indexTable.writeUInt16LE(keyOffsets[index]!, base);
    indexTable.writeUInt16LE(meta.formatCode, base + 2);
    indexTable.writeUInt32LE(meta.dataLen, base + 4);
    indexTable.writeUInt32LE(meta.dataMaxLen, base + 8);
    indexTable.writeUInt32LE(meta.dataOffset, base + 12);
  }

  return Buffer.concat([header, indexTable, keyTable, ...dataChunks]);
};

/** Default synthetic PARAM.SFO representing a non-copyrighted homebrew title. */
export const defaultParamSfoFixture = (): Buffer =>
  buildParamSfoFixture([
    { key: "APP_VER", format: "utf8", value: "01.00", maxLen: 8 },
    { key: "BOOTABLE", format: "uint32", value: 1 },
    { key: "CATEGORY", format: "utf8", value: "MG", maxLen: 4 },
    { key: "DISC_ID", format: "utf8", value: "UCJS10041", maxLen: 16 },
    { key: "PARENTAL_LEVEL", format: "uint32", value: 1 },
    { key: "PSP_SYSTEM_VER", format: "utf8", value: "6.61", maxLen: 8 },
    {
      key: "TITLE",
      format: "utf8",
      value: "Synthetic Homebrew Demo",
      maxLen: 128,
    },
  ]);

/** Minimal 52-byte little-endian ELF32 MIPS Allegrex header for synthetic DATA.PSP. */
export const minimalPspElfFixture = (): Buffer => {
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46], 0); // \x7fELF
  elf[4] = 1; // ELFCLASS32
  elf[5] = 1; // ELFDATA2LSB
  elf[6] = 1; // EV_CURRENT
  elf.writeUInt16LE(2, 16); // ET_EXEC
  elf.writeUInt16LE(8, 18); // EM_MIPS
  elf.writeUInt32LE(1, 20); // EV_CURRENT
  elf.writeUInt32LE(0x0890_0000, 24); // e_entry
  elf.writeUInt32LE(0x10a2_3001, 36); // PSPSDK Allegrex e_flags
  elf.writeUInt16LE(52, 40); // e_ehsize
  return elf;
};

/** Synthetic `~PSP` encrypted PRX stub (no real Sony ciphertext). */
export const encryptedPrxStubFixture = (size = 64): Buffer => {
  const prx = Buffer.alloc(Math.max(4, size), 0xaa);
  prx.set([0x7e, 0x50, 0x53, 0x50], 0); // ~PSP
  return prx;
};

/** Minimal synthetic 1x1 PNG-signature byte sequence for ICON0.PNG tests. */
export const syntheticIconBytes = (): Buffer =>
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

export interface PspPbpFixtureOptions {
  readonly version?: number;
  readonly headerGapBytes?: number;
  readonly sections?: Partial<Record<PspPbpSlot, Buffer>>;
}

/** Build a synthetic `\x00PBP` container with caller-supplied slot payloads. */
export const buildPspPbpFixture = (
  options: PspPbpFixtureOptions = {},
): Buffer => {
  const version = options.version ?? 0x0001_0000;
  const headerGapBytes = options.headerGapBytes ?? 0;
  const sections: Partial<Record<PspPbpSlot, Buffer>> = options.sections ?? {
    "PARAM.SFO": defaultParamSfoFixture(),
    "ICON0.PNG": syntheticIconBytes(),
    "DATA.PSP": minimalPspElfFixture(),
  };

  const header = Buffer.alloc(PSP_PBP_HEADER_BYTES);
  header.set([0x00, 0x50, 0x42, 0x50], 0);
  header.writeUInt32LE(version >>> 0, 4);

  let cursor = PSP_PBP_HEADER_BYTES + headerGapBytes;
  const chunks: Buffer[] = [header];
  if (headerGapBytes > 0) chunks.push(Buffer.alloc(headerGapBytes, 0x5a));

  for (let index = 0; index < PSP_PBP_SLOTS.length; index += 1) {
    const slot = PSP_PBP_SLOTS[index]!;
    header.writeUInt32LE(cursor, 8 + index * 4);
    const payload = sections[slot];
    if (payload !== undefined && payload.length > 0) {
      chunks.push(payload);
      cursor += payload.length;
    }
  }

  return Buffer.concat(chunks);
};

/**
 * Build a `\x00PSF` table whose entries all share one key and one data range,
 * so decoded metadata grows with the entry count rather than the table size.
 */
export const repeatedRangeParamSfoFixture = (
  entryCount: number,
  dataLen: number,
  dataFormat = 0x9999,
): Buffer => {
  const keyTableStart = PSP_SFO_HEADER_BYTES + entryCount * 16;
  const keyTable = Buffer.from("K\0\0\0", "latin1");
  const dataTableStart = keyTableStart + keyTable.length;
  const bytes = Buffer.alloc(dataTableStart + dataLen, 0x41);
  bytes.set([0x00, 0x50, 0x53, 0x46], 0);
  bytes.writeUInt32LE(0x0000_0101, 4);
  bytes.writeUInt32LE(keyTableStart, 8);
  bytes.writeUInt32LE(dataTableStart, 12);
  bytes.writeUInt32LE(entryCount, 16);
  for (let index = 0; index < entryCount; index += 1) {
    const offset = PSP_SFO_HEADER_BYTES + index * 16;
    bytes.writeUInt16LE(0, offset);
    bytes.writeUInt16LE(dataFormat, offset + 2);
    bytes.writeUInt32LE(dataLen, offset + 4);
    bytes.writeUInt32LE(dataLen, offset + 8);
    bytes.writeUInt32LE(0, offset + 12);
  }
  keyTable.copy(bytes, keyTableStart);
  return bytes;
};
