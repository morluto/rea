import { BinaryReader } from "../binaryContainer.js";
import type { TargetFailureOf, TruncatedExtent } from "../targetFailure.js";
import {
  hasJvmClassHeader,
  isJvmClassFile,
  JVM_CLASS_IDENTITY_LIMIT_REASON,
} from "./jvmClassFile.js";

/** loader.h: load commands are 8-byte aligned in 64-bit images, 4 in 32-bit. */
export const machoLoadCommandAlignment = (wide: boolean): 4 | 8 =>
  wide ? 8 : 4;

/** Physical facts for one entry in a Mach-O FAT architecture table. */
export interface FatSliceDeclaration {
  readonly index: number;
  readonly offset: number;
  readonly size: number;
  readonly alignmentExponent: number;
  readonly cpuType: number;
  readonly cpuSubtype: number;
  /** FAT64's raw reserved field; FAT32 has no corresponding field. */
  readonly reserved: number | null;
}

/** The format every Mach-O image and universal container owner reports. */
export const MACHO_FORMAT = "macho";

/**
 * Why a Mach-O structure could not be read, as the target failure its owner
 * established: bytes that break the format, end before a structure they
 * declare, use a form outside coverage, or came up short after the file's
 * size was measured (the file changed during the read).
 */
export type MachoReadFailure = TargetFailureOf<
  "malformed" | "truncated" | "unsupported" | "changed"
>;

type MachoSite = { readonly offset?: number; readonly field?: string };

/** The Mach-O owner's failures, one constructor per kind. */
export const machoFailure = {
  malformed: (
    detail: string,
    site: MachoSite = {},
  ): TargetFailureOf<"malformed"> => ({
    kind: "malformed",
    format: MACHO_FORMAT,
    detail,
    ...site,
  }),
  truncated: (
    detail: string,
    site: MachoSite & { readonly extent?: TruncatedExtent } = {},
  ): TargetFailureOf<"truncated"> => ({
    kind: "truncated",
    format: MACHO_FORMAT,
    detail,
    ...site,
  }),
  unsupported: (
    detail: string,
    site: MachoSite = {},
  ): TargetFailureOf<"unsupported"> => ({
    kind: "unsupported",
    format: MACHO_FORMAT,
    detail,
    undecodedContent: false,
    ...site,
  }),
  changed: (
    detail: string,
    site: MachoSite = {},
  ): TargetFailureOf<"changed"> => ({
    kind: "changed",
    format: MACHO_FORMAT,
    detail,
    ...site,
  }),
} as const;

/** A FAT declaration whose own range or alignment cannot be read. */
export type FatSliceRangeFailure = Extract<
  MachoReadFailure,
  { readonly kind: "malformed" | "truncated" | "unsupported" }
>;

/**
 * A FAT header or table that runs past the measured end of the file: the
 * declared structure is intact as far as the file goes, so the file is cut
 * short rather than corrupt.
 */
export interface FatContainerTruncation {
  readonly state: "truncated";
  readonly reason: string;
  readonly extent: TruncatedExtent;
}

export type FatContainerHeader =
  | { readonly state: "not-fat" }
  | { readonly state: "needs-data"; readonly requiredBytes: number }
  | { readonly state: "malformed"; readonly reason: string }
  | FatContainerTruncation
  | {
      readonly state: "parsed";
      readonly magic: number;
      readonly count: number;
      readonly wide: boolean;
      readonly littleEndian: boolean;
      readonly tableEnd: number;
      readonly slices: readonly FatSliceDeclaration[];
      readonly rangeIssues: readonly (FatSliceRangeFailure | null)[];
    };

/** Exact slice-header observations collected by a complete, bounded reader. */
export interface FatSliceHeaderEvidence {
  readonly header: Extract<FatContainerHeader, { readonly state: "parsed" }>;
  readonly sliceHeadersByOffset: ReadonlyMap<number, MachoHeaderPrefixFacts>;
}

/** Parsed observations from the bounded prefix of a thin Mach-O header. */
export interface MachoHeaderPrefixFacts {
  /** Raw format evidence; null means fewer than four bytes were observed. */
  readonly magic: number | null;
  /** Present for a recognized four-byte thin magic, before header admission. */
  readonly format: {
    readonly wide: boolean;
    readonly littleEndian: boolean;
    readonly headerSize: 28 | 32;
  } | null;
  /** Present only for a recognized Mach-O magic and a complete 12-byte prefix. */
  readonly identity: {
    readonly cpuType: number;
    readonly cpuSubtype: number;
  } | null;
}

const machoReader = (bytes: Uint8Array, littleEndian: boolean): BinaryReader =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    littleEndian,
    "Mach-O",
  );

/** Parse only facts present in the observed prefix of a thin Mach-O header. */
export const readMachoHeaderPrefixFacts = (
  bytes: Uint8Array,
): MachoHeaderPrefixFacts => {
  if (bytes.byteLength < 4)
    return { magic: null, format: null, identity: null };
  const magic = machoReader(bytes, false).u32(0);
  const format = thinMachoFormat(magic);
  if (format === null) return { magic, format: null, identity: null };
  if (bytes.byteLength < 12) return { magic, format, identity: null };
  const fields = machoReader(bytes, format.littleEndian);
  return {
    magic,
    format,
    identity: { cpuType: fields.u32(4), cpuSubtype: fields.u32(8) },
  };
};

/** Bounded thin-header prefix length needed to read magic, CPU type, and subtype. */
export const FAT_SLICE_HEADER_PREFIX_BYTES = 12;

/**
 * Read bounded thin Mach-O header prefixes for each valid FAT slice using the
 * caller's positional range reader, optionally preserving already-observed
 * slice headers and skipping slices below `minSliceSize`.
 */
export const readFatSliceHeaders = async (
  header: Extract<FatContainerHeader, { readonly state: "parsed" }>,
  readRange: (offset: number, length: number) => Promise<Buffer>,
  options?: {
    readonly existing?: ReadonlyMap<number, MachoHeaderPrefixFacts>;
    readonly minSliceSize?: number;
    readonly includeMisaligned?: boolean;
  },
): Promise<FatSliceHeaderEvidence> => {
  const sliceHeadersByOffset = new Map<number, MachoHeaderPrefixFacts>(
    options?.existing,
  );
  const minSliceSize = options?.minSliceSize ?? 0;
  const includeMisaligned = options?.includeMisaligned === true;
  for (let index = 0; index < header.slices.length; index += 1) {
    const slice = header.slices[index];
    const rangeIssue = header.rangeIssues[index] ?? null;
    if (
      slice === undefined ||
      (rangeIssue !== null &&
        (!includeMisaligned || !isAlignmentOnlyIssue(slice, rangeIssue)))
    )
      continue;
    if (slice.size < minSliceSize) continue;
    if (options?.existing !== undefined) {
      const observed = sliceHeadersByOffset.get(slice.offset);
      if (observed !== undefined && observed.magic !== null) continue;
    }
    const observedLength = Math.min(FAT_SLICE_HEADER_PREFIX_BYTES, slice.size);
    const thinHeader = await readRange(slice.offset, observedLength);
    sliceHeadersByOffset.set(
      slice.offset,
      readMachoHeaderPrefixFacts(thinHeader),
    );
  }
  return { header, sliceHeadersByOffset };
};

/** FAT declarations decoded before the caller knows the final stream length. */
export type FatContainerTable =
  | { readonly state: "not-fat" }
  | { readonly state: "needs-data"; readonly requiredBytes: number }
  | { readonly state: "malformed"; readonly reason: string }
  | {
      readonly state: "parsed";
      readonly magic: number;
      readonly count: number;
      readonly wide: boolean;
      readonly littleEndian: boolean;
      readonly tableEnd: number;
      readonly slices: readonly FatSliceDeclaration[];
    };

export type FatContainerIdentity =
  | { readonly state: "mach-o" }
  | { readonly state: "not-mach-o" }
  | {
      readonly state: "needs-slice-header";
      readonly offsets: readonly number[];
    }
  | { readonly state: "failed"; readonly failure: FatSliceRangeFailure };

const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const FAT_CIGAM = 0xbebafeca;
const FAT_CIGAM_64 = 0xbfbafeca;
const MAX_FAT_ARCHITECTURES = 128;
const KNOWN_MACHO_CPU_TYPES: readonly number[] = [
  7, 0x01000007, 12, 0x0100000c, 0x0200000c, 18, 0x01000012,
];
const thinMachoFormat = (magic: number): MachoHeaderPrefixFacts["format"] => {
  if (![0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic))
    return null;
  const wide = magic === 0xfeedfacf || magic === 0xcffaedfe;
  return {
    wide,
    littleEndian: magic === 0xcefaedfe || magic === 0xcffaedfe,
    headerSize: wide ? 32 : 28,
  };
};

/** Raw thin/FAT signature recognition; FAT magic alone does not resolve JVM ambiguity. */
export const hasMachoMagic = (bytes: Uint8Array): boolean => {
  if (readMachoHeaderPrefixFacts(bytes).format !== null) return true;
  const fat = readFatHeaderPrefix(bytes);
  return fat.state !== "unknown" && fat.state !== "not-fat";
};

interface FatHeaderFormat {
  readonly magic: number;
  readonly wide: boolean;
  readonly littleEndian: boolean;
}

export type FatHeaderPrefix =
  | { readonly state: "unknown"; readonly requiredBytes: 4 }
  | { readonly state: "not-fat"; readonly magic: number }
  | (FatHeaderFormat &
      (
        | { readonly state: "incomplete"; readonly requiredBytes: 8 }
        | {
            readonly state: "parsed";
            readonly count: number;
            readonly tableEnd: number;
          }
      ));

/** Interpret a raw FAT magic without asserting container identity or header readiness. */
const readFatMagicFormat = (magic: number): FatHeaderFormat | null => {
  if (![FAT_MAGIC, FAT_MAGIC_64, FAT_CIGAM, FAT_CIGAM_64].includes(magic))
    return null;
  return {
    magic,
    wide: magic === FAT_MAGIC_64 || magic === FAT_CIGAM_64,
    littleEndian: magic === FAT_CIGAM || magic === FAT_CIGAM_64,
  };
};

/** Observe the fixed FAT header without table, count-limit or container-identity admission. */
export const readFatHeaderPrefix = (bytes: Uint8Array): FatHeaderPrefix => {
  if (bytes.byteLength < 4) return { state: "unknown", requiredBytes: 4 };
  const magic = machoReader(bytes, false).u32(0);
  const format = readFatMagicFormat(magic);
  if (format === null) return { state: "not-fat", magic };
  if (bytes.byteLength < 8)
    return { state: "incomplete", ...format, requiredBytes: 8 };
  const count = machoReader(bytes, format.littleEndian).u32(4);
  return {
    state: "parsed",
    ...format,
    count,
    tableEnd: 8 + count * (format.wide ? 32 : 20),
  };
};

/** Parse a bounded FAT header and table without treating the magic alone as proof. */
export const readFatContainerHeader = (
  bytes: Uint8Array,
  fileSize: number,
): FatContainerHeader => {
  const prefix = readFatHeaderPrefix(bytes);
  if (prefix.state === "unknown" || prefix.state === "not-fat")
    return { state: "not-fat" };
  if (!Number.isSafeInteger(fileSize) || fileSize < bytes.byteLength)
    return {
      state: "malformed",
      reason: "FAT file size is invalid or contradicts retained bytes",
    };
  const table = decodeFatContainerTable(bytes, prefix);
  if (table.state !== "parsed") {
    if (table.state === "needs-data" && table.requiredBytes > fileSize) {
      if (prefix.state === "incomplete")
        return fatTruncation("FAT header", fileSize, table.requiredBytes);
      // A CAFEBABE count that reads as a JVM class version may belong to a
      // class file shorter than the table it would declare. Any other FAT
      // header that declares a table past the file's end is cut short.
      return hasJvmClassHeader(bytes)
        ? { state: "not-fat" }
        : fatTruncation("FAT table", fileSize, table.requiredBytes);
    }
    return table;
  }
  if (bytes.byteLength === fileSize && isJvmClassFile(bytes))
    return { state: "not-fat" };
  if (table.tableEnd > fileSize) return { state: "not-fat" };
  return {
    ...table,
    rangeIssues: table.slices.map((slice) =>
      inspectFatSliceRange(slice, fileSize, table.tableEnd),
    ),
  };
};

const fatTruncation = (
  structure: "FAT header" | "FAT table",
  availableBytes: number,
  requiredBytes: number,
): FatContainerTruncation => ({
  state: "truncated",
  reason: `${structure} is truncated: the file has ${availableBytes} bytes and the ${structure} needs ${requiredBytes}`,
  extent: { availableBytes, requiredBytes },
});

/** Decode bounded FAT declarations without assuming the final file size. */
export const readFatContainerTable = (bytes: Uint8Array): FatContainerTable =>
  decodeFatContainerTable(bytes, readFatHeaderPrefix(bytes));

const decodeFatContainerTable = (
  bytes: Uint8Array,
  prefix: FatHeaderPrefix,
): FatContainerTable => {
  if (prefix.state === "unknown" || prefix.state === "not-fat")
    return { state: "not-fat" };
  if (prefix.state === "incomplete")
    return { state: "needs-data", requiredBytes: prefix.requiredBytes };
  const { magic, littleEndian, wide, count, tableEnd } = prefix;
  if (count === 0)
    return {
      state: "malformed",
      reason: "FAT header declares no architectures",
    };
  if (count > MAX_FAT_ARCHITECTURES) return { state: "not-fat" };
  if (tableEnd > bytes.byteLength)
    return { state: "needs-data", requiredBytes: tableEnd };
  const declarations = readFatSliceDeclarations(bytes.subarray(8, tableEnd), {
    count,
    wide,
    littleEndian,
  });
  return declarations.status === "parsed"
    ? {
        state: "parsed",
        magic,
        count,
        wide,
        littleEndian,
        tableEnd,
        slices: declarations.slices,
      }
    : { state: "malformed", reason: declarations.reason };
};

/** Confirm FAT identity from observed slice headers, not CPU declarations. */
export const classifyFatContainerIdentity = (
  header: Extract<FatContainerHeader, { readonly state: "parsed" }>,
  sliceHeaderAt: (offset: number) => number | null | undefined,
  options?: { readonly ignoreAlignmentIssues?: boolean },
): FatContainerIdentity => {
  const ignoreAlignmentIssues = options?.ignoreAlignmentIssues === true;
  const effectiveRangeIssue = (index: number): FatSliceRangeFailure | null => {
    const issue = header.rangeIssues[index] ?? null;
    if (issue === null) return null;
    const slice = header.slices[index];
    if (
      ignoreAlignmentIssues &&
      slice !== undefined &&
      isAlignmentOnlyIssue(slice, issue)
    )
      return null;
    return issue;
  };
  let invalidRange: FatSliceRangeFailure | undefined;
  for (let index = 0; index < header.slices.length; index += 1) {
    const issue = effectiveRangeIssue(index);
    if (issue !== null) {
      invalidRange = issue;
      break;
    }
  }
  // Preserve the existing malformed-range result for recognized CPU tables;
  // a valid CPU declaration by itself does not establish a Mach-O image.
  if (
    invalidRange !== undefined &&
    header.slices.some(({ cpuType }) => KNOWN_MACHO_CPU_TYPES.includes(cpuType))
  )
    return { state: "failed", failure: invalidRange };
  const missingHeaders: number[] = [];
  let observedMachO = false;
  let observedNonMachO = false;
  for (const [index, slice] of header.slices.entries()) {
    if (effectiveRangeIssue(index) !== null) continue;
    if (slice.size < 4) {
      observedNonMachO = true;
      continue;
    }
    const magic = sliceHeaderAt(slice.offset);
    if (magic === undefined || magic === null)
      missingHeaders.push(slice.offset);
    else if (thinMachoFormat(magic) !== null) observedMachO = true;
    else observedNonMachO = true;
  }
  if (observedNonMachO) return { state: "not-mach-o" };
  if (missingHeaders.length > 0)
    return { state: "needs-slice-header", offsets: missingHeaders };
  if (observedMachO)
    return invalidRange === undefined
      ? { state: "mach-o" }
      : { state: "failed", failure: invalidRange };
  return { state: "not-mach-o" };
};

/** Explicit slice observations take precedence over bytes retained in a root prefix. */
export const classifyFatContainerEvidence = (
  header: Extract<FatContainerHeader, { readonly state: "parsed" }>,
  prefix: Uint8Array,
  sliceHeadersByOffset?: ReadonlyMap<number, MachoHeaderPrefixFacts>,
  options?: { readonly ignoreAlignmentIssues?: boolean },
): FatContainerIdentity => {
  const reader = machoReader(prefix, false);
  // The classifier requests magic only from a valid range of at least four
  // bytes. An alias declaration at this offset cannot narrow that range.
  return classifyFatContainerIdentity(
    header,
    (offset) => {
      if (sliceHeadersByOffset?.has(offset))
        return sliceHeadersByOffset.get(offset)?.magic;
      return offset <= prefix.byteLength - 4 ? reader.u32(offset) : undefined;
    },
    options,
  );
};

/**
 * A malformed table is conclusive after a capped JVM scan only if one
 * range-valid slice owns a complete, matching thin header. A sibling's range
 * failure still belongs to that sibling.
 */
export const readFatJvmIdentityLimitIssue = async (
  header: Extract<FatContainerHeader, { readonly state: "parsed" }>,
  identity: FatContainerIdentity,
  readAt: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<string | null> => {
  if (identity.state !== "failed") return null;
  for (const [index, slice] of header.slices.entries()) {
    // A 28-byte header is the smallest complete thin header. Never read
    // outside the slice, even when the enclosing file has more bytes.
    if (header.rangeIssues[index] !== null || slice.size < 28) continue;
    const requested = Math.min(32, slice.size);
    const observed = await readAt(slice.offset, requested);
    const { format, identity: embedded } = readMachoHeaderPrefixFacts(observed);
    if (
      format !== null &&
      embedded !== null &&
      format.headerSize <= requested &&
      format.headerSize <= observed.byteLength &&
      validateFatSliceIdentity(slice, embedded) === null
    )
      return null;
  }
  return JVM_CLASS_IDENTITY_LIMIT_REASON;
};

/** Decode FAT table entries once so artifact and native readers share identity facts. */
export const readFatSliceDeclarations = (
  tableBytes: Uint8Array,
  options: {
    readonly count: number;
    readonly wide: boolean;
    readonly littleEndian: boolean;
  },
):
  | {
      readonly status: "parsed";
      readonly slices: readonly FatSliceDeclaration[];
    }
  | { readonly status: "malformed"; readonly reason: string } => {
  const { count, wide, littleEndian } = options;
  const entrySize = wide ? 32 : 20;
  if (tableBytes.byteLength < count * entrySize)
    return { status: "malformed", reason: "FAT table is truncated" };
  const fields = machoReader(tableBytes, littleEndian);
  const slices: FatSliceDeclaration[] = [];
  for (let index = 0; index < count; index++) {
    const base = index * entrySize;
    const offset = wide
      ? safeNumber(fields.word(base + 8, 64))
      : fields.u32(base + 8);
    const size = wide
      ? safeNumber(fields.word(base + 16, 64))
      : fields.u32(base + 12);
    if (offset === null || size === null)
      return {
        status: "malformed",
        reason: "FAT offset or size exceeds the safe range",
      };
    slices.push({
      index,
      offset,
      size,
      alignmentExponent: fields.u32(base + (wide ? 24 : 16)),
      cpuType: fields.u32(base),
      cpuSubtype: fields.u32(base + 4),
      reserved: wide ? fields.u32(base + 28) : null,
    });
  }
  return { status: "parsed", slices };
};

/** Find an overlapping pair without changing the declarations' table order. */
export const findOverlappingFatSlices = (
  declarations: readonly FatSliceDeclaration[],
): readonly [FatSliceDeclaration, FatSliceDeclaration] | null => {
  const ranges = [...declarations].sort((a, b) => a.offset - b.offset);
  for (let index = 1; index < ranges.length; index++) {
    const previous = ranges[index - 1];
    const current = ranges[index];
    if (
      previous !== undefined &&
      current !== undefined &&
      current.offset < previous.offset + previous.size
    )
      return [previous, current];
  }
  return null;
};

/** The malformed-container reason for two FAT declarations whose byte ranges overlap. */
export const fatSliceOverlapReason = (
  overlap: readonly [FatSliceDeclaration, FatSliceDeclaration],
): string =>
  `Mach-O slices ${overlap[0].index} and ${overlap[1].index} overlap.`;

/** Bytes of a universal container that neither its FAT table nor any slice explains. */
export interface FatUnaccountedBytes {
  readonly bytes: number;
  readonly ranges: number;
  /** Start of the first unaccounted range; null when every byte is accounted. */
  readonly firstOffset: number | null;
}

/**
 * Measure the bytes of a universal container outside its FAT table and every
 * slice. lipo places each slice at the first offset its declared alignment
 * admits after the bytes before it, so only that gap is padding. A slice
 * placed further out, or bytes after the last slice, leave bytes no structure
 * describes. A slice whose alignment is unknown admits no padding.
 */
export const fatUnaccountedBytes = (
  tableEnd: number | undefined,
  fileSize: number,
  slices: readonly {
    readonly offset: number;
    readonly size: number;
    readonly alignmentExponent: number | null;
  }[],
): FatUnaccountedBytes => {
  const ordered = [...slices].sort((a, b) => a.offset - b.offset);
  // Without the table extent only gaps between or after slices are measurable.
  let reach = tableEnd ?? ordered[0]?.offset ?? fileSize;
  let bytes = 0;
  let ranges = 0;
  let firstOffset: number | null = null;
  const gapUntil = (start: number, end: number): void => {
    if (end <= start) return;
    bytes += end - start;
    ranges += 1;
    firstOffset ??= start;
  };
  for (const slice of ordered) {
    const alignment = 2 ** (slice.alignmentExponent ?? 0);
    gapUntil(Math.ceil(reach / alignment) * alignment, slice.offset);
    reach = Math.max(reach, slice.offset + slice.size);
  }
  gapUntil(reach, fileSize);
  return { bytes, ranges, firstOffset };
};

/** Validate byte-range and table/header identity facts shared by Mach-O readers. */
export const validateFatSlice = (
  declaration: FatSliceDeclaration,
  containerSize: number,
  tableEnd: number,
  embedded?: { readonly cpuType: number; readonly cpuSubtype: number },
): string | null => {
  const rangeIssue = inspectFatSliceRange(declaration, containerSize, tableEnd);
  if (rangeIssue !== null) return rangeIssue.detail;
  return embedded === undefined
    ? null
    : validateFatSliceIdentity(declaration, embedded);
};

/** Validate table placement and container bounds independently of slice alignment. */
export const inspectFatSliceBounds = (
  declaration: FatSliceDeclaration,
  containerSize: number,
  tableEnd: number,
): FatSliceRangeFailure | null => {
  const { index, offset, size } = declaration;
  const field = `fat_arch[${index}]`;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    offset < tableEnd
  )
    return machoFailure.malformed(
      `FAT architecture ${index} has an invalid slice range`,
      { field },
    );
  // A slice declared past the measured end is intact as far as the file
  // goes: the file is cut short, which a re-acquired copy can repair.
  if (offset > containerSize || size > containerSize - offset)
    return machoFailure.truncated(
      `FAT architecture ${index} slice range extends beyond the file`,
      {
        offset,
        field,
        extent: {
          availableBytes: Math.max(0, containerSize - offset),
          requiredBytes: size,
        },
      },
    );
  return null;
};

/** Validate only a slice's declared alignment exponent and offset alignment. */
export const inspectFatSliceAlignment = (
  declaration: FatSliceDeclaration,
): FatSliceRangeFailure | null => {
  const { index, offset, alignmentExponent } = declaration;
  if (
    !Number.isInteger(alignmentExponent) ||
    alignmentExponent < 0 ||
    alignmentExponent > 52
  )
    return machoFailure.unsupported(
      `FAT architecture ${index} alignment exponent ${alignmentExponent} is unsupported`,
      { field: `fat_arch[${index}]` },
    );
  if (offset % 2 ** alignmentExponent !== 0)
    return machoFailure.malformed(
      `FAT architecture ${index} offset is not aligned to 2^${alignmentExponent}`,
      { offset, field: `fat_arch[${index}]` },
    );
  return null;
};

const isAlignmentOnlyIssue = (
  declaration: FatSliceDeclaration,
  issue: FatSliceRangeFailure,
): boolean => {
  const alignment = inspectFatSliceAlignment(declaration);
  return (
    alignment !== null &&
    alignment.kind === issue.kind &&
    alignment.detail === issue.detail
  );
};

/** Validate table placement, container bounds, and alignment with a typed failure. */
export const inspectFatSliceRange = (
  declaration: FatSliceDeclaration,
  containerSize: number,
  tableEnd: number,
): FatSliceRangeFailure | null =>
  inspectFatSliceBounds(declaration, containerSize, tableEnd) ??
  inspectFatSliceAlignment(declaration);

/** Validate only the identity claim after the owner has validated its range. */
export const validateFatSliceIdentity = (
  declaration: FatSliceDeclaration,
  embedded: { readonly cpuType: number; readonly cpuSubtype: number },
): string | null =>
  embedded.cpuType === declaration.cpuType &&
  embedded.cpuSubtype === declaration.cpuSubtype
    ? null
    : `FAT architecture ${declaration.index} CPU type/subtype disagrees with its Mach-O header`;

const safeNumber = (value: bigint): number | null =>
  value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value);
