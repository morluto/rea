import { BinaryReader } from "../../domain/binaryContainer.js";

export interface PeRichRecord {
  readonly prodId: number;
  readonly buildNumber: number;
  readonly count: number;
  readonly toolName?: string | undefined;
  readonly vsVersion?: string | undefined;
}

export interface PeRichHeader {
  readonly xorKey: number;
  readonly offset: number;
  readonly length: number;
  readonly declaredRecordCount: number;
  readonly records: readonly PeRichRecord[];
  readonly limitations: readonly string[];
}

export interface PeRichHeaderOptions {
  readonly maxScanBytes?: number | undefined;
  readonly maxRecords?: number | undefined;
}

export interface PeRichHeaderInspection {
  readonly richHeader: PeRichHeader | null;
  readonly limitations: readonly string[];
}

export const DEFAULT_MAX_RICH_HEADER_SCAN_BYTES = 64 * 1024;
export const DEFAULT_MAX_RICH_RECORDS = 1024;

const RICH_MAGIC = 0x68636952;
const DANS_MAGIC = 0x536e6144;

const PROD_ID_TOOLS: Readonly<Record<number, { name: string; vs: string }>> = {
  0x0001: { name: "Import0", vs: "Unknown" },
  0x0002: { name: "Linker", vs: "VS 97" },
  0x0003: { name: "Cvtres", vs: "VS 97" },
  0x0004: { name: "Utc_C", vs: "VS 97" },
  0x0005: { name: "Utc_CPP", vs: "VS 97" },
  0x0006: { name: "Masmin", vs: "VS 97" },
  0x0014: { name: "Utc1200_C", vs: "VS 6.0" },
  0x0015: { name: "Utc1200_CPP", vs: "VS 6.0" },
  0x0019: { name: "Linker1200", vs: "VS 6.0" },
  0x004d: { name: "Utc1400_C", vs: "VS 2005" },
  0x004e: { name: "Utc1400_CPP", vs: "VS 2005" },
  0x0050: { name: "Linker1400", vs: "VS 2005" },
  0x005c: { name: "Utc1500_C", vs: "VS 2008" },
  0x005d: { name: "Utc1500_CPP", vs: "VS 2008" },
  0x005f: { name: "Linker1500", vs: "VS 2008" },
  0x006d: { name: "Utc1600_C", vs: "VS 2010" },
  0x006e: { name: "Utc1600_CPP", vs: "VS 2010" },
  0x0070: { name: "Linker1600", vs: "VS 2010" },
  0x007b: { name: "Utc1700_C", vs: "VS 2012" },
  0x007c: { name: "Utc1700_CPP", vs: "VS 2012" },
  0x007e: { name: "Linker1700", vs: "VS 2012" },
  0x0089: { name: "Utc1800_C", vs: "VS 2013" },
  0x008a: { name: "Utc1800_CPP", vs: "VS 2013" },
  0x008c: { name: "Linker1800", vs: "VS 2013" },
  0x0093: { name: "Utc1900_C", vs: "VS 2015" },
  0x0094: { name: "Utc1900_CPP", vs: "VS 2015" },
  0x0096: { name: "Linker1900", vs: "VS 2015" },
  0x00aa: { name: "Utc1910_C", vs: "VS 2017" },
  0x00ab: { name: "Utc1910_CPP", vs: "VS 2017" },
  0x00ad: { name: "Linker1910", vs: "VS 2017" },
  0x0103: { name: "Utc1920_C", vs: "VS 2019" },
  0x0104: { name: "Utc1920_CPP", vs: "VS 2019" },
  0x0106: { name: "Linker1920", vs: "VS 2019" },
  0x010a: { name: "Utc1930_C", vs: "VS 2022" },
  0x010b: { name: "Utc1930_CPP", vs: "VS 2022" },
  0x010d: { name: "Linker1930", vs: "VS 2022" },
};

const resolveLimit = (value: number | undefined, fallback: number): number =>
  value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.max(0, Math.floor(value));

export const inspectPeRichHeader = (
  buffer: Buffer,
  options?: PeRichHeaderOptions,
): PeRichHeaderInspection => {
  if (buffer.length < 128) return { richHeader: null, limitations: [] };
  const reader = new BinaryReader(buffer, true, "pe");

  const peOffset = reader.u32(0x3c);
  if (peOffset < 64 || peOffset > buffer.length) {
    return { richHeader: null, limitations: [] };
  }

  const maxScanBytes = resolveLimit(
    options?.maxScanBytes,
    DEFAULT_MAX_RICH_HEADER_SCAN_BYTES,
  );
  const maxRecords = resolveLimit(
    options?.maxRecords,
    DEFAULT_MAX_RICH_RECORDS,
  );
  const scanEnd = Math.min(peOffset, 0x40 + maxScanBytes);

  let richOffset = -1;
  for (let offset = 0x40; offset <= scanEnd - 8; offset += 4) {
    if (reader.u32(offset) === RICH_MAGIC) {
      richOffset = offset;
      break;
    }
  }

  if (richOffset === -1 || richOffset + 8 > buffer.length) {
    return {
      richHeader: null,
      limitations:
        scanEnd < peOffset
          ? [
              `PE Rich header scan stopped after ${String(maxScanBytes)} bytes before e_lfanew (0x${peOffset.toString(16)}); any Rich header beyond that range was omitted.`,
            ]
          : [],
    };
  }

  const xorKey = reader.u32(richOffset + 4);

  let dansOffset = -1;
  for (let offset = richOffset - 4; offset >= 0x40; offset -= 4) {
    const decrypted = (reader.u32(offset) ^ xorKey) >>> 0;
    if (decrypted === DANS_MAGIC) {
      dansOffset = offset;
      break;
    }
  }

  if (dansOffset === -1 || dansOffset + 16 > richOffset) {
    return { richHeader: null, limitations: [] };
  }
  const recordsByteLength = richOffset - (dansOffset + 16);
  if (recordsByteLength % 8 !== 0) {
    return { richHeader: null, limitations: [] };
  }

  const declaredRecordCount = recordsByteLength / 8;
  const retainedCount = Math.min(declaredRecordCount, maxRecords);
  const records: PeRichRecord[] = [];
  for (let index = 0; index < retainedCount; index += 1) {
    const offset = dansOffset + 16 + index * 8;
    const dword1 = (reader.u32(offset) ^ xorKey) >>> 0;
    const count = (reader.u32(offset + 4) ^ xorKey) >>> 0;

    const prodId = (dword1 >>> 16) & 0xffff;
    const buildNumber = dword1 & 0xffff;

    const knownTool = PROD_ID_TOOLS[prodId];
    records.push({
      prodId,
      buildNumber,
      count,
      toolName: knownTool?.name,
      vsVersion: knownTool?.vs,
    });
  }

  const limitations =
    declaredRecordCount > retainedCount
      ? [
          `PE Rich header declares ${String(declaredRecordCount)} records; only the first ${String(retainedCount)} were retained (${String(declaredRecordCount - retainedCount)} omitted).`,
        ]
      : [];

  return {
    richHeader: {
      xorKey,
      offset: dansOffset,
      length: richOffset + 8 - dansOffset,
      declaredRecordCount,
      records,
      limitations,
    },
    limitations,
  };
};

export const parsePeRichHeader = (
  buffer: Buffer,
  options?: PeRichHeaderOptions,
): PeRichHeader | null => inspectPeRichHeader(buffer, options).richHeader;
