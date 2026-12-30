import {
  hasElfMagic,
  BinaryReader,
  readUint32At,
  safeUnsignedBinaryNumber,
} from "./binaryContainer.js";
import { readElfFixedHeader } from "./elfFixedHeader.js";
import {
  elfEntryHasFileRange,
  elfTableStructureFailure,
  validateElfSectionTableFields,
  type ElfTableDeclarations,
} from "./elfDeclaredRanges.js";
import {
  elfProgramHeaderWidth,
  readElfProgramHeader,
} from "./elfProgramHeader.js";
import { readElfRawTableDeclarations } from "./elfRawTableDeclarations.js";
import { err, ok, type Result } from "./result.js";
import { CoverageAccumulator } from "./coverageAccumulator.js";

const HEADER_BYTES = { 3: 40, 5: 40, 6: 48, 7: 40 } as const;
export const QUALCOMM_MBN_MAX_HEADER_BYTES = HEADER_BYTES[6];
const HASH_SEGMENT_TYPE = 2;
const ELF_HEADER_SEGMENT_TYPE = 7;
const EXTENDED_PROGRAM_COUNT = 0xffff;
const UINT32_MAX = 0xffff_ffff;
const HASH_SIZES = [32, 48, 20] as const;

type MbnVersion = 3 | 5 | 6 | 7;
type HeaderBytes = (typeof HEADER_BYTES)[MbnVersion];
type HashSize = (typeof HASH_SIZES)[number];

export interface QualcommMbnByteRange {
  readonly offset: number;
  readonly length: number;
}

export type QualcommMbnHeader = {
  readonly codeSize: number;
  readonly signatureSize: number;
  readonly certificateChainSize: number;
  readonly metadata0Size: number | null;
  readonly qtiSignatureSize: number | null;
  readonly metadata1Size: number | null;
  readonly qtiCertificateChainSize: number | null;
} & (
  | {
      readonly version: 3 | 5 | 6;
      readonly headerBytes: HeaderBytes;
      readonly imageSource: number | null;
      readonly imageSourceName: null;
      readonly imageDestination: number | null;
      readonly imageId: number;
      readonly imageSize: number;
      readonly signaturePointer: number;
      readonly certificateChainPointer: number;
      readonly commonMetadataSize: null;
    }
  | {
      readonly version: 7;
      readonly headerBytes: 40;
      readonly imageSource: null;
      readonly imageSourceName: null;
      readonly imageDestination: null;
      readonly imageId: null;
      readonly imageSize: null;
      readonly signaturePointer: null;
      readonly certificateChainPointer: null;
      readonly commonMetadataSize: number;
    }
);

export interface QualcommMbnRanges {
  readonly header: QualcommMbnByteRange;
  readonly code: QualcommMbnByteRange;
  readonly signature: QualcommMbnByteRange;
  readonly certificateChain: QualcommMbnByteRange;
  readonly commonMetadata: QualcommMbnByteRange | null;
  readonly metadata0: QualcommMbnByteRange | null;
  readonly metadata1: QualcommMbnByteRange | null;
  readonly qtiSignature: QualcommMbnByteRange | null;
  readonly qtiCertificateChain: QualcommMbnByteRange | null;
}

export interface QualcommMbnSegmentHash {
  readonly programHeaderIndex: number;
  readonly type: number;
  readonly flags: number;
  readonly segmentType: number;
  readonly fileOffset: number | null;
  readonly fileSize: number | null;
  readonly hashOffset: number;
  readonly hashSize: HashSize;
}

export interface QualcommMbnHashSegment {
  readonly programHeaderIndex: number;
  readonly offset: number | null;
  readonly fileSize: number | null;
}

export interface QualcommMbnFacet {
  readonly header: QualcommMbnHeader;
  readonly ranges: QualcommMbnRanges;
  readonly readableEnd: number;
  readonly hashSize: HashSize | null;
  readonly hashCount: number | null;
  readonly segmentHashes: readonly QualcommMbnSegmentHash[];
}

interface MbnHeaderFacts {
  readonly header: QualcommMbnHeader;
  readonly ranges: QualcommMbnRanges;
  readonly readableEnd: number;
  readonly limitations: readonly string[];
}

export interface QualcommMbnLegacyInspection extends MbnHeaderFacts {
  readonly kind: "legacy";
}

export interface QualcommMbnElfInspection {
  readonly kind: "elf";
  readonly elfClass: 32 | 64;
  readonly byteOrder: "little" | "big";
  readonly machine: number;
  readonly programHeaderCount: number | null;
  readonly hashSegment: QualcommMbnHashSegment | null;
  readonly furtherHashSegments: readonly number[] | null;
  readonly facet: QualcommMbnFacet | null;
  readonly limitations: readonly string[];
}

export type QualcommMbnInspection =
  | QualcommMbnLegacyInspection
  | QualcommMbnElfInspection
  | {
      readonly kind: "truncated";
      readonly version: MbnVersion;
      readonly availableBytes: number;
      readonly requiredBytes: number;
    }
  | { readonly kind: "unrecognized"; readonly detail: string };

export interface QualcommMbnByteSpan {
  readonly kind: "span";
  readonly offset: number;
  readonly length: number;
}

interface ProgramRow {
  readonly index: number;
  readonly type: number;
  readonly flags: number;
  readonly segmentType: number;
  readonly fileOffset: number | null;
  readonly fileSize: number | null;
}

type ParsedHeader =
  | (MbnHeaderFacts & { readonly kind: "header" })
  | { readonly kind: "truncated-version"; readonly version: MbnVersion }
  | { readonly kind: "rejected" };

const sumBounded = (
  values: readonly number[],
  ceiling: number,
): number | null => {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0 || total > ceiling - value)
      return null;
    total += value;
  }
  return total;
};

const sumUint32 = (values: readonly number[]): number | null =>
  sumBounded(values, UINT32_MAX);

const sumSafe = (values: readonly number[]): number | null =>
  sumBounded(values, Number.MAX_SAFE_INTEGER);

const rangeLimitation = (
  role: string,
  offset: number,
  length: number,
  boundDescription: string,
): string =>
  `${role} range ${String(offset)}+${String(length)} exceeds ${boundDescription}`;

const exceedsEnd = (offset: number, length: number, end: number): boolean =>
  length > 0 && (offset > end || length > end - offset);

const unrecognized = (detail: string): QualcommMbnInspection => ({
  kind: "unrecognized",
  detail,
});

const pointerOk = (
  range: QualcommMbnByteRange,
  pointer: number,
  at: number,
): boolean => pointer === at || (range.length === 0 && pointer === 0);

const v3PointersPlausible = (
  raw: Exclude<QualcommMbnHeader, { version: 7 }>,
  ranges: QualcommMbnRanges,
): boolean => {
  const { code, signature, certificateChain, header } = ranges;
  const relative = signature.offset - header.offset;
  const destination = raw.imageDestination ?? 0;
  return [
    signature.offset,
    relative,
    destination + (signature.offset - code.offset),
    destination + relative,
  ].some((start) => {
    const cert = sumUint32([start, signature.length]);
    return (
      cert !== null &&
      pointerOk(signature, raw.signaturePointer, start) &&
      pointerOk(certificateChain, raw.certificateChainPointer, cert)
    );
  });
};

const readRawHeader = (
  bytes: Buffer,
  availableBytes: number,
  layout: "legacy" | "elf",
): QualcommMbnHeader | { readonly truncatedVersion: MbnVersion } | null => {
  if (availableBytes < 8) return null;
  const version = readUint32At(bytes, 4, true);
  if (version === 7 && layout !== "elf") return null;
  if (version !== 3 && version !== 5 && version !== 6 && version !== 7)
    return null;
  const headerBytes = HEADER_BYTES[version];
  if (availableBytes < headerBytes) return { truncatedVersion: version };
  const reader = new BinaryReader(bytes, true, "qualcomm-mbn");
  if (version === 7)
    return {
      imageId: null,
      version,
      imageSource: null,
      imageSourceName: null,
      imageDestination: null,
      imageSize: null,
      codeSize: reader.u32(20),
      signaturePointer: null,
      signatureSize: reader.u32(32),
      certificateChainPointer: null,
      certificateChainSize: reader.u32(36),
      commonMetadataSize: reader.u32(8),
      metadata0Size: reader.u32(12),
      metadata1Size: reader.u32(16),
      qtiSignatureSize: reader.u32(24),
      qtiCertificateChainSize: reader.u32(28),
      headerBytes: HEADER_BYTES[version],
    };
  return {
    imageId: reader.u32(0),
    version,
    imageSource: version === 3 ? reader.u32(8) : null,
    imageSourceName: null,
    imageDestination: version === 3 ? reader.u32(12) : null,
    imageSize: reader.u32(16),
    codeSize: reader.u32(20),
    signaturePointer: reader.u32(24),
    signatureSize: reader.u32(28),
    certificateChainPointer: reader.u32(32),
    certificateChainSize: reader.u32(36),
    commonMetadataSize: null,
    metadata0Size: version === 6 ? reader.u32(40) : null,
    metadata1Size: version === 6 ? reader.u32(44) : null,
    qtiSignatureSize: version !== 3 ? reader.u32(8) : null,
    qtiCertificateChainSize: version !== 3 ? reader.u32(12) : null,
    headerBytes,
  };
};

const fileRanges = (
  raw: QualcommMbnHeader,
  base: number,
): QualcommMbnRanges => {
  let offset = base;
  const next = (length: number): QualcommMbnByteRange => {
    const range = { offset, length };
    offset += length;
    return range;
  };
  const optional = (length: number | null): QualcommMbnByteRange | null =>
    length === null ? null : next(length);
  return {
    header: next(raw.headerBytes),
    commonMetadata: optional(raw.commonMetadataSize),
    metadata0: optional(raw.metadata0Size),
    metadata1: optional(raw.metadata1Size),
    code: next(raw.codeSize),
    qtiSignature: optional(raw.qtiSignatureSize),
    qtiCertificateChain: optional(raw.qtiCertificateChainSize),
    signature: next(raw.signatureSize),
    certificateChain: next(raw.certificateChainSize),
  };
};

const imageEnd = ({ certificateChain }: QualcommMbnRanges) =>
  certificateChain.offset + certificateChain.length;

const checkedImageLength = (
  raw: QualcommMbnHeader,
  ranges: QualcommMbnRanges,
): number | null => {
  const { offset, length: headerBytes } = ranges.header;
  const length = imageEnd(ranges) - offset;
  const payload = length - headerBytes;
  if (payload > UINT32_MAX || sumSafe([offset, length]) === null) return null;
  if (raw.version === 7) return length;
  if (raw.version === 3 && !v3PointersPlausible(raw, ranges)) return null;
  return raw.imageSize === payload ? length : null;
};

type HeaderBounds =
  | { readonly layout: "legacy"; readonly end: number }
  | {
      readonly layout: "elf";
      readonly base: number;
      readonly end: number;
      readonly description: string;
    };

const decodeMbnHeader = (bytes: Buffer, bounds: HeaderBounds): ParsedHeader => {
  const { layout, end } = bounds;
  const base = layout === "elf" ? bounds.base : 0;
  if (!Number.isSafeInteger(end) || base > end) return { kind: "rejected" };
  const raw = readRawHeader(bytes, Math.min(bytes.length, end - base), layout);
  if (raw !== null && "truncatedVersion" in raw)
    return { kind: "truncated-version", version: raw.truncatedVersion };
  if (raw === null || raw.codeSize === 0) return { kind: "rejected" };
  const ranges = fileRanges(raw, base);
  const imageLength = checkedImageLength(raw, ranges);
  if (imageLength === null) return { kind: "rejected" };
  const named = [
    ["image", { offset: base, length: imageLength }],
    ["common metadata", ranges.commonMetadata],
    ["metadata 0", ranges.metadata0],
    ["metadata 1", ranges.metadata1],
    [layout === "elf" ? "hash table" : "code", ranges.code],
    ["QTI signature", ranges.qtiSignature],
    ["QTI certificate chain", ranges.qtiCertificateChain],
    ["signature", ranges.signature],
    ["certificate chain", ranges.certificateChain],
  ] as const;
  const boundDescription =
    layout === "elf" ? bounds.description : `the ${String(end)}-byte file`;
  const limitations = named.flatMap(([name, range]) =>
    range !== null && exceedsEnd(range.offset, range.length, end)
      ? [rangeLimitation(name, range.offset, range.length, boundDescription)]
      : [],
  );
  return {
    kind: "header",
    header: raw,
    ranges,
    readableEnd: end,
    limitations,
  };
};

const readLegacyHeader = (bytes: Buffer, fileSize: number): ParsedHeader => {
  const parsed = decodeMbnHeader(bytes, { layout: "legacy", end: fileSize });
  if (parsed.kind === "truncated-version") return parsed;
  return parsed.kind === "header" &&
    !exceedsEnd(parsed.ranges.code.offset, parsed.ranges.code.length, fileSize)
    ? parsed
    : { kind: "rejected" };
};

const trailingImageLimitations = ({
  ranges,
  readableEnd,
}: MbnHeaderFacts): readonly string[] => {
  const end = imageEnd(ranges);
  const trailing = readableEnd - end;
  return trailing > 0
    ? [
        `${String(trailing)} byte(s) after the declared MBN image at offset ${String(end)} were not exposed as entries.`,
      ]
    : [];
};

const inspectLegacy = (
  bytes: Buffer,
  fileSize: number,
): QualcommMbnInspection => {
  const parsed = readLegacyHeader(bytes, fileSize);
  if (
    parsed.kind === "truncated-version" &&
    fileSize < HEADER_BYTES[parsed.version]
  )
    return {
      kind: "truncated",
      version: parsed.version,
      availableBytes: fileSize,
      requiredBytes: HEADER_BYTES[parsed.version],
    };
  if (parsed.kind !== "header")
    return unrecognized("bytes are not a Qualcomm MBN header");
  return {
    ...parsed,
    kind: "legacy",
    limitations: [...parsed.limitations, ...trailingImageLimitations(parsed)],
  };
};

export const hasQualcommMbnHeader = (
  bytes: Buffer,
  fileSize = bytes.length,
): boolean =>
  !hasElfMagic(bytes) && readLegacyHeader(bytes, fileSize).kind === "header";

interface ElfPreface extends ElfTableDeclarations {
  readonly kind: "preface";
}

const readElfPreface = (
  prefix: Buffer,
  fileSize: number,
): ElfPreface | QualcommMbnInspection => {
  const header = readElfFixedHeader(prefix, fileSize);
  if (!header.ok) return unrecognized(header.error);
  const tables = readElfRawTableDeclarations(prefix, header.value);
  if (!tables.ok) return unrecognized(tables.error.message);
  return { kind: "preface", header: header.value, ...tables.value };
};

interface ElfFindings {
  readonly limitations: readonly string[];
  readonly furtherHashSegments: readonly number[] | null;
}

const elfFindings = (
  limitations: readonly string[],
  furtherHashSegments: readonly number[] | null = null,
): ElfFindings => ({ limitations, furtherHashSegments });

const elfInspection = (
  preface: ElfPreface,
  hashSegment: QualcommMbnHashSegment | null,
  facet: QualcommMbnFacet | null,
  findings: ElfFindings,
): QualcommMbnElfInspection => ({
  kind: "elf",
  elfClass: preface.header.elfClass,
  byteOrder: preface.header.byteOrder,
  machine: preface.header.machine,
  programHeaderCount:
    preface.programs.count === EXTENDED_PROGRAM_COUNT
      ? null
      : preface.programs.count,
  hashSegment,
  furtherHashSegments: findings.furtherHashSegments,
  facet,
  limitations: findings.limitations,
});

const unreadElfTable = (preface: ElfPreface, limitation: string) =>
  elfInspection(preface, null, null, elfFindings([limitation]));

const tablePastFile = (fileSize: number): string =>
  `program header table extends past the ${String(fileSize)}-byte file`;

export const qualcommMbnElfTableSpan = (
  prefix: Buffer,
  fileSize: number,
): QualcommMbnByteSpan | QualcommMbnInspection => {
  const preface = readElfPreface(prefix, fileSize);
  if (preface.kind !== "preface") return preface;
  if (preface.programs.count === EXTENDED_PROGRAM_COUNT)
    return unreadElfTable(
      preface,
      "program header count 65535 is the ELF extended numbering sentinel; the hash segment is unknown",
    );
  const offset = safeUnsignedBinaryNumber(preface.programs.offset);
  const expected = elfProgramHeaderWidth(preface.header.elfClass);
  if (offset === null)
    return unreadElfTable(
      preface,
      "program header offset does not fit in a safe integer; the hash segment is unknown",
    );
  if (preface.programs.count > 0 && preface.programs.width !== expected)
    return unreadElfTable(
      preface,
      `program header entry size ${String(preface.programs.width)} is not the ELF${String(preface.header.elfClass)} size; the hash segment is unknown`,
    );
  const bytes = preface.programs.count * preface.programs.width;
  if (
    !Number.isSafeInteger(bytes) ||
    offset > fileSize ||
    bytes > fileSize - offset
  )
    return unreadElfTable(preface, tablePastFile(fileSize));
  if (preface.programs.count === 0)
    return elfInspection(preface, null, null, elfFindings([], []));
  return { kind: "span", offset, length: bytes };
};

const walkPrograms = (
  table: Buffer,
  preface: ElfPreface,
): readonly ProgramRow[] | null => {
  const width = elfProgramHeaderWidth(preface.header.elfClass);
  if (table.length % width !== 0) return null;
  const little = preface.header.byteOrder === "little";
  const rows: ProgramRow[] = [];
  for (let index = 0; index < table.length / width; index += 1) {
    const parsed = readElfProgramHeader(
      table.subarray(index * width, (index + 1) * width),
      preface.header.elfClass,
      little,
    );
    if (!parsed.ok) return null;
    rows.push({
      index,
      type: parsed.value.type,
      flags: parsed.value.flags,
      segmentType: (parsed.value.flags >>> 24) & 7,
      fileOffset: safeUnsignedBinaryNumber(parsed.value.offset),
      fileSize: safeUnsignedBinaryNumber(parsed.value.fileSize),
    });
  }
  return rows;
};

const locatedHash = (row: ProgramRow): QualcommMbnHashSegment => ({
  programHeaderIndex: row.index,
  offset: row.fileOffset,
  fileSize: row.fileSize,
});

const hashHeaderSpan = (
  row: ProgramRow,
  fileSize: number,
): Result<QualcommMbnByteSpan, string> => {
  if (row.fileOffset === null || row.fileSize === null)
    return err(
      `hash segment program header ${String(row.index)} file offset or size does not fit in a safe integer`,
    );
  if (row.fileSize === 0)
    return err(
      `hash segment program header ${String(row.index)} declares no file bytes`,
    );
  const remaining = row.fileOffset > fileSize ? 0 : fileSize - row.fileOffset;
  if (remaining < HEADER_BYTES[5])
    return err(
      `hash segment program header ${String(row.index)} has ${String(remaining)} bytes left in the ${String(fileSize)}-byte file, fewer than 40`,
    );
  const available = Math.min(row.fileSize, remaining);
  if (available < HEADER_BYTES[5])
    return err(
      `hash segment program header ${String(row.index)} declares ${String(row.fileSize)} file bytes, fewer than a 40-byte MBN header`,
    );
  return ok({
    kind: "span",
    offset: row.fileOffset,
    length: Math.min(QUALCOMM_MBN_MAX_HEADER_BYTES, available),
  });
};

const selectElfHashSegment = (
  prefix: Buffer,
  table: Buffer,
  fileSize: number,
) => {
  const preface = readElfPreface(prefix, fileSize);
  if (preface.kind !== "preface") return preface;
  const rows = walkPrograms(table, preface);
  if (rows === null)
    return unreadElfTable(
      preface,
      "program header table could not be read; the hash segment is unknown",
    );
  const [first, ...rest] = rows.filter(
    (row) => row.segmentType === HASH_SEGMENT_TYPE,
  );
  if (first === undefined)
    return elfInspection(preface, null, null, elfFindings([], []));
  return {
    kind: "hash-segment" as const,
    preface,
    rows,
    first,
    extras: {
      furtherHashSegments: rest.map((row) => row.index),
      limitations: rest.map(
        (row) =>
          `program header ${String(row.index)} is also a hash segment; REA reports program header ${String(first.index)}`,
      ),
    },
  };
};

export const qualcommMbnHashHeaderSpan = (
  prefix: Buffer,
  table: Buffer,
  fileSize: number,
): QualcommMbnByteSpan | QualcommMbnInspection => {
  const selected = selectElfHashSegment(prefix, table, fileSize);
  if (selected.kind !== "hash-segment") return selected;
  const { preface, rows, first, extras } = selected;
  const span = hashHeaderSpan(first, fileSize);
  if (span.ok) return span.value;
  return elfInspection(
    preface,
    locatedHash(first),
    null,
    elfFindings(
      [
        span.error,
        ...elfLayoutLimitations(preface, rows, fileSize),
        ...extras.limitations,
      ],
      extras.furtherHashSegments,
    ),
  );
};

interface HashCandidate {
  readonly hashSize: HashSize;
  readonly hashCount: number;
}

type ChosenHash =
  | {
      readonly kind: "matched";
      readonly hashSize: HashSize;
      readonly hashCount: number;
    }
  | {
      readonly kind: "mismatched";
      readonly candidates: readonly HashCandidate[];
    }
  | { readonly kind: "indivisible" };

const chooseHash = (codeSize: number, programCount: number): ChosenHash => {
  const candidates: HashCandidate[] = [];
  for (const hashSize of HASH_SIZES) {
    if (codeSize % hashSize !== 0) continue;
    const hashCount = codeSize / hashSize;
    if (hashCount === programCount)
      return { kind: "matched", hashSize, hashCount };
    candidates.push({ hashSize, hashCount });
  }
  return candidates.length === 0
    ? { kind: "indivisible" }
    : { kind: "mismatched", candidates };
};

const segmentHashes = (
  rows: readonly ProgramRow[],
  codeOffset: number,
  hashSize: HashSize,
): readonly QualcommMbnSegmentHash[] | null => {
  const hashes: QualcommMbnSegmentHash[] = [];
  for (const row of rows) {
    const hashOffset = sumSafe([codeOffset, row.index * hashSize]);
    if (hashOffset === null) return null;
    hashes.push({
      programHeaderIndex: row.index,
      type: row.type,
      flags: row.flags,
      segmentType: row.segmentType,
      fileOffset: row.fileOffset,
      fileSize: row.fileSize,
      hashOffset,
      hashSize,
    });
  }
  return hashes;
};

const formatHashCandidates = (candidates: readonly HashCandidate[]): string => {
  const parts = candidates.map(
    ({ hashCount, hashSize }) =>
      `${String(hashCount)} ${String(hashSize)}-byte`,
  );
  if (parts.length === 1)
    return `${parts[0]!} ${candidates[0]!.hashCount === 1 ? "hash" : "hashes"}`;
  if (parts.length === 2) return `${parts[0]!} or ${parts[1]!} hashes`;
  return `${parts.slice(0, -1).join(", ")}, or ${parts[parts.length - 1]!} hashes`;
};

const hashLimitations = (
  codeSize: number,
  programCount: number,
  chosen: ChosenHash,
  hashes: readonly QualcommMbnSegmentHash[] | null,
): string[] => {
  if (chosen.kind === "indivisible")
    return [
      `code size ${String(codeSize)} is not a whole number of 32-byte, 48-byte, or 20-byte hashes`,
    ];
  if (chosen.kind === "mismatched")
    return [
      `code size ${String(codeSize)} does not match the ${String(programCount)} program ${programCount === 1 ? "header" : "headers"} (fits ${formatHashCandidates(chosen.candidates)}); hash size and count are unknown`,
    ];
  if (hashes === null) return ["hash offsets do not fit in a safe integer"];
  return [];
};

const facetFromHeader = (
  parsed: Extract<ParsedHeader, { readonly kind: "header" }>,
  rows: readonly ProgramRow[],
): { readonly facet: QualcommMbnFacet; readonly limitations: string[] } => {
  const chosen = chooseHash(parsed.header.codeSize, rows.length);
  const hashes =
    chosen.kind === "matched" &&
    !exceedsEnd(
      parsed.ranges.code.offset,
      parsed.ranges.code.length,
      parsed.readableEnd,
    )
      ? segmentHashes(rows, parsed.ranges.code.offset, chosen.hashSize)
      : [];
  return {
    facet: {
      header: parsed.header,
      ranges: parsed.ranges,
      readableEnd: parsed.readableEnd,
      hashSize: chosen.kind === "matched" ? chosen.hashSize : null,
      hashCount: chosen.kind === "matched" ? chosen.hashCount : null,
      segmentHashes: hashes ?? [],
    },
    limitations: [
      ...parsed.limitations,
      ...hashLimitations(parsed.header.codeSize, rows.length, chosen, hashes),
    ],
  };
};

const truncatedHashHeader = (
  row: ProgramRow,
  version: MbnVersion,
  offset: number,
  fileSize: number,
): string => {
  const left = fileSize - offset;
  const bound =
    row.fileSize !== null && row.fileSize <= left
      ? `program header ${String(row.index)} declares ${String(row.fileSize)} file bytes`
      : `the ${String(fileSize)}-byte file ends ${String(left)} bytes after offset ${String(offset)}`;
  return `hash segment version ${String(version)} needs ${String(HEADER_BYTES[version])} header bytes; ${bound}`;
};

const elfLayoutLimitations = (
  preface: ElfPreface,
  rows: readonly ProgramRow[],
  fileSize: number,
): string[] => {
  const limitations: string[] = [];
  let declaredEnd = preface.header.headerSize;
  const accountTable = (
    role: string,
    { offset, width, count }: ElfTableDeclarations["programs"],
  ): void => {
    if (count === 0) return;
    const start = safeUnsignedBinaryNumber(offset);
    const bytes = width * count;
    if (start === null || !Number.isSafeInteger(bytes)) {
      limitations.push(`${role} offset or size does not fit in a safe integer`);
      declaredEnd = fileSize;
      return;
    }
    if (exceedsEnd(start, bytes, fileSize))
      limitations.push(
        rangeLimitation(
          role,
          start,
          bytes,
          `the ${String(fileSize)}-byte file`,
        ),
      );
    declaredEnd = Math.max(declaredEnd, start + bytes);
  };
  accountTable("program header table", preface.programs);
  const { sections } = preface;
  const fields = validateElfSectionTableFields(preface);
  const sectionFailure = !fields.ok
    ? fields.error
    : sections.count === 0 && sections.offset !== 0n
      ? "section header count uses ELF extended numbering; the section header table is unknown"
      : elfTableStructureFailure(
          "section",
          { ...sections, count: BigInt(sections.count) },
          preface.header,
        );
  if (sectionFailure === undefined)
    accountTable("section header table", sections);
  else {
    limitations.push(sectionFailure);
    declaredEnd = fileSize;
  }
  for (const row of rows) {
    if (row.fileSize === 0) continue;
    if (
      !elfEntryHasFileRange("program", row.type) &&
      row.segmentType !== HASH_SEGMENT_TYPE &&
      row.segmentType !== ELF_HEADER_SEGMENT_TYPE
    )
      continue;
    if (row.fileOffset === null || row.fileSize === null) {
      limitations.push(
        `program header ${String(row.index)} file offset or size does not fit in a safe integer`,
      );
      declaredEnd = Math.max(declaredEnd, fileSize);
      continue;
    }
    if (exceedsEnd(row.fileOffset, row.fileSize, fileSize))
      limitations.push(
        rangeLimitation(
          `program header ${String(row.index)} segment`,
          row.fileOffset,
          row.fileSize,
          `the ${String(fileSize)}-byte file`,
        ),
      );
    declaredEnd = Math.max(declaredEnd, row.fileOffset + row.fileSize);
  }
  if (fileSize > declaredEnd)
    limitations.push(
      `${String(fileSize - declaredEnd)} byte(s) after the examined MBN ELF segment and header-table ranges at offset ${String(declaredEnd)} were not exposed as entries.`,
    );
  return limitations;
};

export const inspectQualcommMbnElf = (input: {
  readonly prefix: Buffer;
  readonly table: Buffer;
  readonly hashHeader: Buffer;
  readonly hashOffset: number;
  readonly fileSize: number;
}): QualcommMbnInspection => {
  const selected = selectElfHashSegment(
    input.prefix,
    input.table,
    input.fileSize,
  );
  if (selected.kind !== "hash-segment") return selected;
  const { preface, rows, first, extras } = selected;
  const layout = elfLayoutLimitations(preface, rows, input.fileSize);
  const located = locatedHash(first);
  const { offset, fileSize: segmentSize } = located;
  const remaining = input.fileSize - input.hashOffset;
  const available = Math.min(segmentSize ?? 0, remaining);
  const end = input.hashOffset + available;
  const description =
    segmentSize !== null && segmentSize <= remaining
      ? `hash segment range ${String(offset)}+${String(segmentSize)} (p_filesz)`
      : `the ${String(input.fileSize)}-byte file`;
  const parsed =
    offset === input.hashOffset && segmentSize !== null
      ? decodeMbnHeader(input.hashHeader, {
          layout: "elf",
          base: offset,
          end,
          description,
        })
      : { kind: "rejected" as const };
  if (parsed.kind === "truncated-version")
    return elfInspection(
      preface,
      located,
      null,
      elfFindings(
        [
          truncatedHashHeader(
            first,
            parsed.version,
            input.hashOffset,
            input.fileSize,
          ),
          ...layout,
          ...extras.limitations,
        ],
        extras.furtherHashSegments,
      ),
    );
  if (parsed.kind === "rejected")
    return elfInspection(
      preface,
      located,
      null,
      elfFindings(
        [
          `hash segment program header ${String(first.index)} is not an MBN header`,
          ...layout,
          ...extras.limitations,
        ],
        extras.furtherHashSegments,
      ),
    );
  const facet = facetFromHeader(parsed, rows);
  return elfInspection(
    preface,
    located,
    facet.facet,
    elfFindings(
      [
        ...facet.limitations,
        ...trailingImageLimitations(parsed),
        ...layout,
        ...extras.limitations,
      ],
      extras.furtherHashSegments,
    ),
  );
};

const supplied = (
  bytes: Buffer,
  offset: number,
  length: number,
): Buffer | null => {
  if (offset > bytes.length || length > bytes.length - offset) return null;
  return bytes.subarray(offset, offset + length);
};

const inspectElfImage = (
  bytes: Buffer,
  fileSize: number,
): QualcommMbnInspection => {
  const prefix = bytes.subarray(0, Math.min(bytes.length, 64));
  const tableSpan = qualcommMbnElfTableSpan(prefix, fileSize);
  if (tableSpan.kind !== "span") return tableSpan;
  const table = supplied(bytes, tableSpan.offset, tableSpan.length);
  if (table === null)
    return unrecognized("program header table is outside the supplied bytes");
  const hashSpan = qualcommMbnHashHeaderSpan(prefix, table, fileSize);
  if (hashSpan.kind !== "span") return hashSpan;
  const hashHeader = supplied(bytes, hashSpan.offset, hashSpan.length);
  if (hashHeader === null)
    return unrecognized("hash segment header is outside the supplied bytes");
  return inspectQualcommMbnElf({
    prefix,
    table,
    hashHeader,
    hashOffset: hashSpan.offset,
    fileSize,
  });
};

export const inspectQualcommMbnImage = (
  bytes: Buffer,
  fileSize = bytes.length,
): QualcommMbnInspection =>
  hasElfMagic(bytes)
    ? inspectElfImage(bytes, fileSize)
    : inspectLegacy(bytes, fileSize);

export type QualcommMbnRegionName =
  | "header"
  | "code"
  | "hash-table"
  | "signature"
  | "certificate-chain"
  | "common-metadata"
  | "metadata0"
  | "metadata1"
  | "qti-signature"
  | "qti-certificate-chain";

export const qualcommMbnStoredRegions = (
  inspection: QualcommMbnLegacyInspection | QualcommMbnElfInspection,
): readonly {
  readonly name: QualcommMbnRegionName;
  readonly range: QualcommMbnByteRange;
}[] => {
  const layout = inspection.kind;
  const decoded = layout === "legacy" ? inspection : inspection.facet;
  if (decoded === null) return [];
  const { ranges, readableEnd } = decoded;
  const regions: readonly (readonly [
    QualcommMbnRegionName,
    QualcommMbnByteRange | null,
  ])[] = [
    ["header", ranges.header],
    [layout === "elf" ? "hash-table" : "code", ranges.code],
    ["qti-signature", ranges.qtiSignature],
    ["qti-certificate-chain", ranges.qtiCertificateChain],
    ["signature", ranges.signature],
    ["certificate-chain", ranges.certificateChain],
    ["common-metadata", ranges.commonMetadata],
    ["metadata0", ranges.metadata0],
    ["metadata1", ranges.metadata1],
  ];
  return regions.flatMap(([name, range]) =>
    range === null ||
    range.length === 0 ||
    exceedsEnd(range.offset, range.length, readableEnd)
      ? []
      : [{ name, range }],
  );
};

export const QUALCOMM_MBN_INLINE_SEGMENT_HASH_LIMIT = 64;

export const qualcommMbnInventoryCoverage = (
  inspection: QualcommMbnLegacyInspection | QualcommMbnElfInspection,
): "complete" | "unknown" => {
  const coverage = new CoverageAccumulator();
  const decoded = inspection.kind === "elf" ? inspection.facet : inspection;
  if (decoded === null) coverage.recordUnknown("no MBN header was decoded");
  else if (inspection.limitations.length === 0) coverage.recordComplete();
  else coverage.recordUnknown("the inspection has limitations");
  if (inspection.kind === "elf") {
    const further = inspection.furtherHashSegments;
    if (further === null)
      coverage.recordUnknown("further hash segments were not examined");
    else if (further.length > 0)
      coverage.recordUnknown("further hash segments are not inventoried");
    const count = inspection.programHeaderCount;
    const facet = inspection.facet;
    if (
      count === null ||
      facet?.hashCount !== count ||
      facet.segmentHashes.length !== count
    )
      coverage.recordUnknown(
        "the hash list does not match the program headers",
      );
  }
  return coverage.finalizeCompleteOrUnknown();
};
