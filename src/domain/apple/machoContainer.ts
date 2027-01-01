import { BinaryReader, safeUnsignedBinaryNumber } from "../binaryContainer.js";
import type { TargetFailureOf, TruncatedExtent } from "../targetFailure.js";
import type { UnaccountedBytes } from "../unaccountedBytes.js";
import {
  hasJvmClassHeader,
  parseJvmClassMetadata,
  JVM_CLASS_IDENTITY_LIMIT_REASON,
} from "../java/jvmClassFile.js";
import type { JvmClassMetadata } from "../formatMetadata/jvmClassMetadata.js";

export const machoLoadCommandAlignment = (wide: boolean): 4 | 8 =>
  wide ? 8 : 4;

export interface FatSliceDeclaration {
  readonly index: number;
  readonly offset: number;
  readonly size: number;
  readonly alignmentExponent: number;
  readonly cpuType: number;
  readonly cpuSubtype: number;
  readonly reserved: number | null;
}

export const MACHO_FORMAT = "macho";

export type MachoReadFailure = TargetFailureOf<
  "malformed" | "truncated" | "unsupported" | "changed"
>;

type MachoSite = { readonly offset?: number; readonly field?: string };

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

export type FatSliceRangeFailure = Extract<
  MachoReadFailure,
  { readonly kind: "malformed" | "truncated" | "unsupported" }
>;

export interface FatContainerTruncation {
  readonly state: "truncated";
  readonly reason: string;
  readonly extent: TruncatedExtent;
}

export type FatContainerHeader =
  | Exclude<FatContainerTable, { readonly state: "parsed" | "not-fat" }>
  | { readonly state: "not-fat"; readonly jvmClass?: JvmClassMetadata }
  | FatContainerTruncation
  | (Extract<FatContainerTable, { readonly state: "parsed" }> & {
      readonly rangeIssues: readonly (FatSliceRangeFailure | null)[];
    });

export interface FatSliceHeaderEvidence {
  readonly header: Extract<FatContainerHeader, { readonly state: "parsed" }>;
  readonly sliceHeadersByOffset: ReadonlyMap<number, MachoHeaderPrefixFacts>;
}

export interface MachoHeaderPrefixFacts {
  readonly magic: number | null;
  readonly format: {
    readonly wide: boolean;
    readonly littleEndian: boolean;
    readonly headerSize: 28 | 32;
  } | null;
  readonly identity: {
    readonly cpuType: number;
    readonly cpuSubtype: number;
  } | null;
}

const machoReader = (bytes: Uint8Array, littleEndian: boolean): BinaryReader =>
  BinaryReader.fromView(bytes, littleEndian, "Mach-O");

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

export const FAT_SLICE_HEADER_PREFIX_BYTES = 12;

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

const readFatMagicFormat = (magic: number): FatHeaderFormat | null => {
  if (![FAT_MAGIC, FAT_MAGIC_64, FAT_CIGAM, FAT_CIGAM_64].includes(magic))
    return null;
  return {
    magic,
    wide: magic === FAT_MAGIC_64 || magic === FAT_CIGAM_64,
    littleEndian: magic === FAT_CIGAM || magic === FAT_CIGAM_64,
  };
};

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
  if (bytes.byteLength === fileSize) {
    const jvmClass = parseJvmClassMetadata(bytes);
    if (jvmClass !== null) return { state: "not-fat", jvmClass };
  }
  const table = decodeFatContainerTable(bytes, prefix);
  if (table.state !== "parsed") {
    if (table.state === "needs-data" && table.requiredBytes > fileSize) {
      if (prefix.state === "incomplete")
        return fatTruncation("FAT header", fileSize, table.requiredBytes);
      return hasJvmClassHeader(bytes)
        ? { state: "not-fat" }
        : fatTruncation("FAT table", fileSize, table.requiredBytes);
    }
    return table;
  }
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

export const classifyFatContainerEvidence = (
  header: Extract<FatContainerHeader, { readonly state: "parsed" }>,
  prefix: Uint8Array,
  sliceHeadersByOffset?: ReadonlyMap<number, MachoHeaderPrefixFacts>,
  options?: { readonly ignoreAlignmentIssues?: boolean },
): FatContainerIdentity => {
  const reader = machoReader(prefix, false);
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
      ? safeUnsignedBinaryNumber(fields.word(base + 8, 64))
      : fields.u32(base + 8);
    const size = wide
      ? safeUnsignedBinaryNumber(fields.word(base + 16, 64))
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

export const findOverlappingFatSlices = <
  T extends { readonly offset: number; readonly size: number } =
    FatSliceDeclaration,
>(
  declarations: readonly T[],
): readonly [T, T] | null => {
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

export const fatSliceOverlapReason = (
  overlap: readonly [FatSliceDeclaration, FatSliceDeclaration],
): string =>
  `Mach-O slices ${overlap[0].index} and ${overlap[1].index} overlap.`;

type FatPlacedSlice = {
  readonly offset: number;
  readonly size: number;
  readonly alignmentExponent: number | null;
};

export interface FatAlignmentPaddingRange {
  readonly offset: number;
  readonly size: number;
}

export const fatByteAccounting = (
  tableEnd: number | undefined,
  fileSize: number,
  slices: readonly FatPlacedSlice[],
): {
  readonly unaccounted: UnaccountedBytes;
  readonly padding: readonly FatAlignmentPaddingRange[];
} => {
  const ordered = [...slices].sort((a, b) => a.offset - b.offset);
  let reach = tableEnd ?? ordered[0]?.offset ?? fileSize;
  let bytes = 0;
  let ranges = 0;
  let firstOffset: number | null = null;
  const padding: FatAlignmentPaddingRange[] = [];
  const gapUntil = (start: number, end: number): void => {
    if (end <= start) return;
    bytes += end - start;
    ranges += 1;
    firstOffset ??= start;
  };
  for (const slice of ordered) {
    const alignment = 2 ** (slice.alignmentExponent ?? 0);
    const alignedStart = Math.ceil(reach / alignment) * alignment;
    const paddingEnd = Math.min(slice.offset, alignedStart, fileSize);
    if (paddingEnd > reach)
      padding.push({ offset: reach, size: paddingEnd - reach });
    gapUntil(alignedStart, slice.offset);
    reach = Math.max(reach, slice.offset + slice.size);
  }
  gapUntil(reach, fileSize);
  return { unaccounted: { bytes, ranges, firstOffset }, padding };
};

export const validateFatSlice = (
  declaration: FatSliceDeclaration,
  containerSize: number,
  tableEnd: number,
  embedded?: { readonly cpuType: number; readonly cpuSubtype: number },
): string | null => {
  const rangeIssue = inspectFatSliceRange(declaration, containerSize, tableEnd);
  if (rangeIssue !== null) return rangeIssue.detail;
  if (declaration.reserved !== null && declaration.reserved !== 0)
    return `FAT64 architecture ${declaration.index} has a nonzero reserved field`;
  return embedded === undefined
    ? null
    : validateFatSliceIdentity(declaration, embedded);
};

export const inspectFatSliceBounds = (
  declaration: Pick<FatSliceDeclaration, "index" | "offset" | "size">,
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

export const inspectFatSliceRange = (
  declaration: FatSliceDeclaration,
  containerSize: number,
  tableEnd: number,
): FatSliceRangeFailure | null =>
  inspectFatSliceBounds(declaration, containerSize, tableEnd) ??
  inspectFatSliceAlignment(declaration);

export const validateFatSliceIdentity = (
  declaration: Pick<FatSliceDeclaration, "index" | "cpuType" | "cpuSubtype">,
  embedded: { readonly cpuType: number; readonly cpuSubtype: number },
): string | null =>
  embedded.cpuType === declaration.cpuType &&
  embedded.cpuSubtype === declaration.cpuSubtype
    ? null
    : `FAT architecture ${declaration.index} CPU type/subtype disagrees with its Mach-O header`;
