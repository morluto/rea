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

interface RichToolDescriptor {
  readonly name: string;
  readonly vs?: string | undefined;
}

const UTC_SUFFIXES = [
  "_C",
  "_CPP",
  "_CVTCIL_C",
  "_CVTCIL_CPP",
  "_LTCG_C",
  "_LTCG_CPP",
  "_LTCG_MSIL",
  "_POGO_I_C",
  "_POGO_I_CPP",
  "_POGO_O_C",
  "_POGO_O_CPP",
] as const;

const buildModernToolsetEntries = (
  baseProdId: number,
  toolVersion: string,
  utcVersion: string,
  vs?: string,
): readonly (readonly [number, RichToolDescriptor])[] => {
  const names = [
    `AliasObj${toolVersion}`,
    `Cvtpgd${utcVersion}`,
    `Cvtres${toolVersion}`,
    `Export${toolVersion}`,
    `Implib${toolVersion}`,
    `Linker${toolVersion}`,
    `Masm${toolVersion}`,
    ...UTC_SUFFIXES.map((suffix) => `Utc${utcVersion}${suffix}`),
  ];
  return names.map((name, index) => [
    baseProdId + index,
    vs === undefined ? { name } : { name, vs },
  ]);
};

const PROD_ID_TOOLS: ReadonlyMap<number, RichToolDescriptor> = new Map<
  number,
  RichToolDescriptor
>([
  [0x0001, { name: "Import0" }],
  [0x0002, { name: "Linker510", vs: "VS 97" }],
  [0x0003, { name: "Cvtomf510", vs: "VS 97" }],
  [0x0004, { name: "Linker600", vs: "VS 98" }],
  [0x0005, { name: "Cvtomf600", vs: "VS 98" }],
  [0x0006, { name: "Cvtres500" }],
  [0x0007, { name: "Utc11_Basic", vs: "VS 97" }],
  [0x0008, { name: "Utc11_C", vs: "VS 97" }],
  [0x0009, { name: "Utc12_Basic", vs: "VS 98" }],
  [0x000a, { name: "Utc12_C", vs: "VS 98" }],
  [0x000b, { name: "Utc12_CPP", vs: "VS 98" }],
  [0x000c, { name: "AliasObj60", vs: "VS 98" }],
  [0x000d, { name: "VisualBasic60", vs: "VS 98" }],
  [0x000e, { name: "Masm613", vs: "VS 98" }],
  [0x000f, { name: "Masm710", vs: "VS 2003" }],
  [0x0010, { name: "Linker511", vs: "VS 97" }],
  [0x0011, { name: "Cvtomf511", vs: "VS 97" }],
  [0x0012, { name: "Masm614", vs: "VS 98" }],
  [0x0013, { name: "Linker512", vs: "VS 97" }],
  [0x0014, { name: "Cvtomf512", vs: "VS 97" }],
  [0x0015, { name: "Utc12_C_Std", vs: "VS 98" }],
  [0x0016, { name: "Utc12_CPP_Std", vs: "VS 98" }],
  [0x0017, { name: "Utc12_C_Book", vs: "VS 98" }],
  [0x0018, { name: "Utc12_CPP_Book", vs: "VS 98" }],
  [0x0019, { name: "Implib700", vs: "VS 2002" }],
  [0x001a, { name: "Cvtomf700", vs: "VS 2002" }],
  [0x001b, { name: "Utc13_Basic", vs: "VS 2002" }],
  [0x001c, { name: "Utc13_C", vs: "VS 2002" }],
  [0x001d, { name: "Utc13_CPP", vs: "VS 2002" }],
  [0x001e, { name: "Linker610", vs: "VS 98" }],
  [0x001f, { name: "Cvtomf610", vs: "VS 98" }],
  [0x0020, { name: "Linker601", vs: "VS 98" }],
  [0x0021, { name: "Cvtomf601", vs: "VS 98" }],
  [0x0022, { name: "Utc12_1_Basic", vs: "VS 98" }],
  [0x0023, { name: "Utc12_1_C", vs: "VS 98" }],
  [0x0024, { name: "Utc12_1_CPP", vs: "VS 98" }],
  [0x0025, { name: "Linker620", vs: "VS 98" }],
  [0x0026, { name: "Cvtomf620", vs: "VS 98" }],
  [0x0027, { name: "AliasObj70", vs: "VS 2002" }],
  [0x0028, { name: "Linker621", vs: "VS 98" }],
  [0x0029, { name: "Cvtomf621", vs: "VS 98" }],
  [0x002a, { name: "Masm615", vs: "VS 98" }],
  [0x002b, { name: "Utc13_LTCG_C", vs: "VS 2002" }],
  [0x002c, { name: "Utc13_LTCG_CPP", vs: "VS 2002" }],
  [0x002d, { name: "Masm620", vs: "VS 98" }],
  [0x002e, { name: "ILAsm100", vs: "VS 98" }],
  [0x002f, { name: "Utc12_2_Basic", vs: "VS 98" }],
  [0x0030, { name: "Utc12_2_C", vs: "VS 98" }],
  [0x0031, { name: "Utc12_2_CPP", vs: "VS 98" }],
  [0x0032, { name: "Utc12_2_C_Std", vs: "VS 98" }],
  [0x0033, { name: "Utc12_2_CPP_Std", vs: "VS 98" }],
  [0x0034, { name: "Utc12_2_C_Book", vs: "VS 98" }],
  [0x0035, { name: "Utc12_2_CPP_Book", vs: "VS 98" }],
  [0x0036, { name: "Implib622", vs: "VS 98" }],
  [0x0037, { name: "Cvtomf622", vs: "VS 98" }],
  [0x0038, { name: "Cvtres501", vs: "VS 97" }],
  [0x0039, { name: "Utc13_C_Std", vs: "VS 2002" }],
  [0x003a, { name: "Utc13_CPP_Std", vs: "VS 2002" }],
  [0x003b, { name: "Cvtpgd1300", vs: "VS 2002" }],
  [0x003c, { name: "Linker622", vs: "VS 98" }],
  [0x003d, { name: "Linker700", vs: "VS 2002" }],
  [0x003e, { name: "Export622", vs: "VS 98" }],
  [0x003f, { name: "Export700", vs: "VS 2002" }],
  [0x0040, { name: "Masm700", vs: "VS 2002" }],
  [0x0041, { name: "Utc13_POGO_I_C", vs: "VS 2002" }],
  [0x0042, { name: "Utc13_POGO_I_CPP", vs: "VS 2002" }],
  [0x0043, { name: "Utc13_POGO_O_C", vs: "VS 2002" }],
  [0x0044, { name: "Utc13_POGO_O_CPP", vs: "VS 2002" }],
  [0x0045, { name: "Cvtres700", vs: "VS 2002" }],
  [0x0046, { name: "Cvtres710p", vs: "VS 2003" }],
  [0x0047, { name: "Linker710p", vs: "VS 2003" }],
  [0x0048, { name: "Cvtomf710p", vs: "VS 2003" }],
  [0x0049, { name: "Export710p", vs: "VS 2003" }],
  [0x004a, { name: "Implib710p", vs: "VS 2003" }],
  [0x004b, { name: "Masm710p", vs: "VS 2003" }],
  [0x004c, { name: "Utc1310p_C", vs: "VS 2003" }],
  [0x004d, { name: "Utc1310p_CPP", vs: "VS 2003" }],
  [0x004e, { name: "Utc1310p_C_Std", vs: "VS 2003" }],
  [0x004f, { name: "Utc1310p_CPP_Std", vs: "VS 2003" }],
  [0x0050, { name: "Utc1310p_LTCG_C", vs: "VS 2003" }],
  [0x0051, { name: "Utc1310p_LTCG_CPP", vs: "VS 2003" }],
  [0x0052, { name: "Utc1310p_POGO_I_C", vs: "VS 2003" }],
  [0x0053, { name: "Utc1310p_POGO_I_CPP", vs: "VS 2003" }],
  [0x0054, { name: "Utc1310p_POGO_O_C", vs: "VS 2003" }],
  [0x0055, { name: "Utc1310p_POGO_O_CPP", vs: "VS 2003" }],
  [0x0056, { name: "Linker624", vs: "VS 98" }],
  [0x0057, { name: "Cvtomf624", vs: "VS 98" }],
  [0x0058, { name: "Export624", vs: "VS 98" }],
  [0x0059, { name: "Implib624", vs: "VS 98" }],
  [0x005a, { name: "Linker710", vs: "VS 2003" }],
  [0x005b, { name: "Cvtomf710", vs: "VS 2003" }],
  [0x005c, { name: "Export710", vs: "VS 2003" }],
  [0x005d, { name: "Implib710", vs: "VS 2003" }],
  [0x005e, { name: "Cvtres710", vs: "VS 2003" }],
  [0x005f, { name: "Utc1310_C", vs: "VS 2003" }],
  [0x0060, { name: "Utc1310_CPP", vs: "VS 2003" }],
  [0x0061, { name: "Utc1310_C_Std", vs: "VS 2003" }],
  [0x0062, { name: "Utc1310_CPP_Std", vs: "VS 2003" }],
  [0x0063, { name: "Utc1310_LTCG_C", vs: "VS 2003" }],
  [0x0064, { name: "Utc1310_LTCG_CPP", vs: "VS 2003" }],
  [0x0065, { name: "Utc1310_POGO_I_C", vs: "VS 2003" }],
  [0x0066, { name: "Utc1310_POGO_I_CPP", vs: "VS 2003" }],
  [0x0067, { name: "Utc1310_POGO_O_C", vs: "VS 2003" }],
  [0x0068, { name: "Utc1310_POGO_O_CPP", vs: "VS 2003" }],
  [0x0069, { name: "AliasObj710", vs: "VS 2003" }],
  [0x006a, { name: "AliasObj710p", vs: "VS 2003" }],
  [0x006b, { name: "Cvtpgd1310", vs: "VS 2003" }],
  [0x006c, { name: "Cvtpgd1310p", vs: "VS 2003" }],
  [0x006d, { name: "Utc1400_C", vs: "VS 2005" }],
  [0x006e, { name: "Utc1400_CPP", vs: "VS 2005" }],
  [0x006f, { name: "Utc1400_C_Std", vs: "VS 2005" }],
  [0x0070, { name: "Utc1400_CPP_Std", vs: "VS 2005" }],
  [0x0071, { name: "Utc1400_LTCG_C", vs: "VS 2005" }],
  [0x0072, { name: "Utc1400_LTCG_CPP", vs: "VS 2005" }],
  [0x0073, { name: "Utc1400_POGO_I_C", vs: "VS 2005" }],
  [0x0074, { name: "Utc1400_POGO_I_CPP", vs: "VS 2005" }],
  [0x0075, { name: "Utc1400_POGO_O_C", vs: "VS 2005" }],
  [0x0076, { name: "Utc1400_POGO_O_CPP", vs: "VS 2005" }],
  [0x0077, { name: "Cvtpgd1400", vs: "VS 2005" }],
  [0x0078, { name: "Linker800", vs: "VS 2005" }],
  [0x0079, { name: "Cvtomf800", vs: "VS 2005" }],
  [0x007a, { name: "Export800", vs: "VS 2005" }],
  [0x007b, { name: "Implib800", vs: "VS 2005" }],
  [0x007c, { name: "Cvtres800", vs: "VS 2005" }],
  [0x007d, { name: "Masm800", vs: "VS 2005" }],
  [0x007e, { name: "AliasObj800", vs: "VS 2005" }],
  [0x007f, { name: "PhoenixPrerelease" }],
  [0x0080, { name: "Utc1400_CVTCIL_C", vs: "VS 2005" }],
  [0x0081, { name: "Utc1400_CVTCIL_CPP", vs: "VS 2005" }],
  [0x0082, { name: "Utc1400_LTCG_MSIL", vs: "VS 2005" }],
  [0x0083, { name: "Utc1500_C", vs: "VS 2008" }],
  [0x0084, { name: "Utc1500_CPP", vs: "VS 2008" }],
  [0x0085, { name: "Utc1500_C_Std", vs: "VS 2008" }],
  [0x0086, { name: "Utc1500_CPP_Std", vs: "VS 2008" }],
  [0x0087, { name: "Utc1500_CVTCIL_C", vs: "VS 2008" }],
  [0x0088, { name: "Utc1500_CVTCIL_CPP", vs: "VS 2008" }],
  [0x0089, { name: "Utc1500_LTCG_C", vs: "VS 2008" }],
  [0x008a, { name: "Utc1500_LTCG_CPP", vs: "VS 2008" }],
  [0x008b, { name: "Utc1500_LTCG_MSIL", vs: "VS 2008" }],
  [0x008c, { name: "Utc1500_POGO_I_C", vs: "VS 2008" }],
  [0x008d, { name: "Utc1500_POGO_I_CPP", vs: "VS 2008" }],
  [0x008e, { name: "Utc1500_POGO_O_C", vs: "VS 2008" }],
  [0x008f, { name: "Utc1500_POGO_O_CPP", vs: "VS 2008" }],
  [0x0090, { name: "Cvtpgd1500", vs: "VS 2008" }],
  [0x0091, { name: "Linker900", vs: "VS 2008" }],
  [0x0092, { name: "Export900", vs: "VS 2008" }],
  [0x0093, { name: "Implib900", vs: "VS 2008" }],
  [0x0094, { name: "Cvtres900", vs: "VS 2008" }],
  [0x0095, { name: "Masm900", vs: "VS 2008" }],
  [0x0096, { name: "AliasObj900", vs: "VS 2008" }],
  [0x0097, { name: "Resource" }],
  [0x0098, { name: "AliasObj1000", vs: "VS 2010" }],
  [0x0099, { name: "Cvtpgd1600", vs: "VS 2010" }],
  [0x009a, { name: "Cvtres1000", vs: "VS 2010" }],
  [0x009b, { name: "Export1000", vs: "VS 2010" }],
  [0x009c, { name: "Implib1000", vs: "VS 2010" }],
  [0x009d, { name: "Linker1000", vs: "VS 2010" }],
  [0x009e, { name: "Masm1000", vs: "VS 2010" }],
  ...UTC_SUFFIXES.map(
    (suffix, index): readonly [number, RichToolDescriptor] => [
      0x009f + index,
      { name: `Phx1600${suffix}` },
    ],
  ),
  ...UTC_SUFFIXES.map(
    (suffix, index): readonly [number, RichToolDescriptor] => [
      0x00aa + index,
      { name: `Utc1600${suffix}`, vs: "VS 2010" },
    ],
  ),
  ...buildModernToolsetEntries(0x00b5, "1010", "1610", "VS 2010"),
  ...buildModernToolsetEntries(0x00c7, "1100", "1700", "VS 2012"),
  ...buildModernToolsetEntries(0x00d9, "1200", "1800", "VS 2013"),
  ...buildModernToolsetEntries(0x00eb, "1210", "1810", "VS 2013"),
  ...buildModernToolsetEntries(0x00fd, "1400", "1900"),
]);

const inferModernVsVersion = (buildNumber: number): string | undefined => {
  if (buildNumber >= 23026 && buildNumber <= 24299) return "VS 2015";
  if (buildNumber >= 25017 && buildNumber <= 27099) return "VS 2017";
  if (buildNumber >= 27508 && buildNumber <= 30199) return "VS 2019";
  if (buildNumber >= 30401 && buildNumber <= 35299) return "VS 2022";
  if (buildNumber >= 35503 && buildNumber <= 37099) return "VS 2026";
  return undefined;
};

const inferRichRecordVsVersion = (
  prodId: number,
  buildNumber: number,
  descriptor: RichToolDescriptor | undefined,
): string | undefined => {
  if (descriptor?.vs !== undefined) return descriptor.vs;
  if (prodId >= 0x00fd && prodId <= 0x010e) {
    return inferModernVsVersion(buildNumber);
  }
  if (prodId === 0x0006) {
    if (buildNumber === 1668) return "VS 97";
    if (buildNumber === 1720 || buildNumber === 1736) return "VS 98";
  }
  return undefined;
};

const resolveLimit = (value: number | undefined, fallback: number): number =>
  value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.max(0, Math.floor(value));

const dansLookupKey = (xorKey: number, offset: number): number =>
  xorKey * 2 + ((offset >>> 2) & 1);

const locateValidatedRichHeader = (
  reader: BinaryReader,
  scanEnd: number,
): {
  readonly dansOffset: number;
  readonly richOffset: number;
  readonly xorKey: number;
} | null => {
  const dansByKeyAndParity = new Map<number, number>();
  for (let offset = 0x40; offset <= scanEnd - 8; offset += 4) {
    const dansCandidate = offset - 16;
    if (dansCandidate >= 0x40) {
      const candidateKey = reader.u32(dansCandidate + 4);
      if (
        reader.u32(dansCandidate + 8) === candidateKey &&
        reader.u32(dansCandidate + 12) === candidateKey &&
        (reader.u32(dansCandidate) ^ candidateKey) >>> 0 === DANS_MAGIC
      ) {
        dansByKeyAndParity.set(
          dansLookupKey(candidateKey, dansCandidate),
          dansCandidate,
        );
      }
    }

    if (reader.u32(offset) === RICH_MAGIC) {
      const xorKey = reader.u32(offset + 4);
      const dansOffset = dansByKeyAndParity.get(dansLookupKey(xorKey, offset));
      if (dansOffset !== undefined) {
        return { dansOffset, richOffset: offset, xorKey };
      }
    }
  }
  return null;
};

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

  const located = locateValidatedRichHeader(reader, scanEnd);
  if (located === null) {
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

  const { dansOffset, richOffset, xorKey } = located;
  const recordsByteLength = richOffset - (dansOffset + 16);
  const declaredRecordCount = recordsByteLength / 8;
  const retainedCount = Math.min(declaredRecordCount, maxRecords);
  const records: PeRichRecord[] = [];
  for (let index = 0; index < retainedCount; index += 1) {
    const offset = dansOffset + 16 + index * 8;
    const dword1 = (reader.u32(offset) ^ xorKey) >>> 0;
    const count = (reader.u32(offset + 4) ^ xorKey) >>> 0;

    const prodId = (dword1 >>> 16) & 0xffff;
    const buildNumber = dword1 & 0xffff;

    const descriptor = PROD_ID_TOOLS.get(prodId);
    records.push({
      prodId,
      buildNumber,
      count,
      toolName: descriptor?.name,
      vsVersion: inferRichRecordVsVersion(prodId, buildNumber, descriptor),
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
