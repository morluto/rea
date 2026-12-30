import type { FixedCeilingFacts } from "./fixedAllowanceRemediation.js";
import {
  lastAtOrBelow,
  resolveMappedFileOffset,
  spansOverlap,
  type FileMapping,
  type ZeroFillMapping,
} from "./virtualFileMapping.js";
import type { PeDataDirectory } from "./peOptionalHeader.js";
import { decodeLimit, ParseFailureError } from "./parseFailure.js";
import type {
  FormatTargetFailureKind,
  TruncatedExtent,
} from "./targetFailure.js";
import { isSafeByteRange } from "../kernel/isSafeByteRange.js";

export const matchesMagic = (prefix: Uint8Array, magic: Uint8Array): boolean =>
  prefix.length >= magic.length &&
  magic.every((byte, index) => prefix[index] === byte);

export const hasElfMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x7f &&
  bytes[1] === 0x45 &&
  bytes[2] === 0x4c &&
  bytes[3] === 0x46;

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const;

export const claimsElfImage = (bytes: Uint8Array, fileSize: number): boolean =>
  hasElfMagic(bytes) ||
  (bytes.length > 0 &&
    bytes.length === fileSize &&
    bytes.length < ELF_MAGIC.length &&
    bytes.every((byte, index) => byte === ELF_MAGIC[index]));

export const hasXarMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x78 &&
  bytes[1] === 0x61 &&
  bytes[2] === 0x72 &&
  bytes[3] === 0x21;

interface BinaryFormatFailureFacts {
  readonly undecodedContent?: boolean;
  readonly format?: string;
  readonly offset?: number;
  readonly field?: string;
  readonly extent?: TruncatedExtent;
}

export class BinaryFormatFailure extends ParseFailureError<FormatTargetFailureKind> {
  constructor(
    kind: FormatTargetFailureKind,
    message: string,
    facts: BinaryFormatFailureFacts = {},
  ) {
    const {
      undecodedContent = false,
      format = "native-binary",
      extent,
      ...at
    } = facts;
    super(
      kind === "unsupported"
        ? { kind, format, detail: message, undecodedContent, ...at }
        : kind === "truncated" && extent !== undefined
          ? { kind, format, detail: message, ...at, extent }
          : { kind, format, detail: message, ...at },
    );
    this.name = "BinaryFormatFailure";
  }

  get undecodedContent(): boolean {
    return this.failure.kind === "unsupported" && this.failure.undecodedContent;
  }
}

export function rejectMalformedBinary(message: string): never {
  throw new BinaryFormatFailure("malformed", message);
}

export const safeUnsignedBinaryNumber = (value: bigint): number | null =>
  value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value);

export const requireBinaryFileOffset = (
  fileSize: number,
  offset: bigint,
  format: string,
  field: string,
): number => {
  const start = Number(offset);
  if (offset < 0n || offset > BigInt(fileSize))
    throw new BinaryFormatFailure(
      "malformed",
      `${field} range is outside the file`,
      {
        format,
        field,
        ...(Number.isSafeInteger(start) ? { offset: start } : {}),
      },
    );
  return start;
};

export const truncatedBinaryFileRange = (
  fileSize: number,
  size: bigint,
  {
    format,
    field,
    offset,
  }: {
    readonly format: string;
    readonly field: string;
    readonly offset: number;
  },
): BinaryFormatFailure => {
  const requiredBytes = safeUnsignedBinaryNumber(size);
  return new BinaryFormatFailure(
    "truncated",
    `${field} range is outside the file`,
    {
      format,
      field,
      offset,
      ...(requiredBytes === null
        ? {}
        : { extent: { availableBytes: fileSize - offset, requiredBytes } }),
    },
  );
};

export const exactBinaryNumber = (value: bigint, label: string): number =>
  safeUnsignedBinaryNumber(value) ??
  rejectMalformedBinary(`${label} exceeds exact host precision`);

export class BinaryMappingFailure extends BinaryFormatFailure {
  constructor(
    readonly reason: "unmapped" | "ambiguous",
    message: string,
  ) {
    super("malformed", message);
  }
}

export class BinaryResourceFailure extends ParseFailureError<"limit"> {
  /**
   * @param maximum_bytes The exceeded maximum, in `unit`. Despite its name,
   *   some producers count entries or values; `unit` says which, and is
   *   undefined when the producer has not named it.
   */
  constructor(
    readonly boundary: "build-info" | "structure" | "search",
    readonly maximum_bytes: number,
    message: string,
    allowance: string = boundary,
    readonly unit?: "bytes" | "entries",
    requirement?: number | bigint | { readonly lowerBound: number },
  ) {
    super({
      kind: "limit",
      format: "native-binary",
      detail: message,
      limit: {
        name: allowance,
        maximum: maximum_bytes,
        ...(requirement === undefined
          ? {}
          : typeof requirement === "object"
            ? { lowerBound: requirement.lowerBound }
            : { required: requirement }),
      },
    });
    this.name = "BinaryResourceFailure";
  }
}

export const DEFAULT_NATIVE_STRUCTURE_BYTES = 16 * 1024 * 1024;

export const NATIVE_STRUCTURE_LIMIT = "max_structure_bytes";

export const nativeStructureFailure = (
  what: string,
  requiredBytes: bigint | number,
  maximumBytes: number,
): BinaryResourceFailure =>
  new BinaryResourceFailure(
    "structure",
    maximumBytes,
    `${what} requires ${String(requiredBytes)} bytes, above max_structure_bytes (${String(maximumBytes)})`,
    NATIVE_STRUCTURE_LIMIT,
    "bytes",
    requiredBytes,
  );

export const isNativeStructureFailure = (
  cause: unknown,
): cause is BinaryResourceFailure =>
  cause instanceof BinaryResourceFailure &&
  cause.failure.limit.name === NATIVE_STRUCTURE_LIMIT;

export const binaryResourceCeiling = (
  failure: BinaryResourceFailure,
): FixedCeilingFacts => ({
  limit: failure.maximum_bytes,
  ...(failure.unit === undefined ? {} : { unit: failure.unit }),
});

export const binaryResourceAllowance = <Allowance extends string>(
  failure: BinaryResourceFailure,
  allowances: readonly Allowance[],
): Allowance | null =>
  allowances.find((allowance) => allowance === failure.failure.limit.name) ??
  null;

const STRING_READ_LIMIT = "string-read-bytes";

export type BinaryStringReadLimit = ParseFailureError<"limit">;

export const binaryStringReadLimit = (
  maximumBytes: number,
): BinaryStringReadLimit =>
  decodeLimit(
    "native-binary",
    `String termination was not established within its ${String(maximumBytes)}-byte read allowance`,
    { name: STRING_READ_LIMIT, maximum: maximumBytes },
  );

export const isBinaryStringReadLimit = (
  cause: unknown,
): cause is BinaryStringReadLimit =>
  cause instanceof ParseFailureError &&
  cause.failure.kind === "limit" &&
  cause.failure.limit.name === STRING_READ_LIMIT;

export const isBinaryFormatOrStringLimitFailure = (
  cause: unknown,
): cause is BinaryFormatFailure | BinaryStringReadLimit =>
  cause instanceof BinaryFormatFailure || isBinaryStringReadLimit(cause);

export const binaryReadFailureMessage = (cause: unknown): string => {
  if (isBinaryFormatOrStringLimitFailure(cause)) return cause.message;
  throw cause;
};

export interface LoadRegion {
  readonly mapping: FileMapping;
  readonly memory_size: bigint;
  readonly read: boolean;
  readonly write: boolean;
  readonly execute: boolean;
  readonly protection_masks?: {
    readonly current: number;
    readonly maximum: number;
  };
}

export type ImageSection = {
  readonly offset: number;
  readonly size: number;
  readonly file_backed: boolean;
  readonly read_only: boolean;
  readonly compressed: boolean;
} & (
  | {
      readonly format: "elf";
      readonly name: string | null;
      readonly type: number;
      readonly flags: bigint;
      readonly address: bigint;
      readonly declared_range: {
        readonly offset: bigint;
        readonly size: bigint;
      };
    }
  | {
      readonly format: "pe";
      readonly name: string;
      readonly virtual_address: number;
      readonly virtual_size: number;
      readonly raw_size: number;
      readonly file_alignment: number;
      readonly characteristics: number;
    }
  | {
      readonly format: "macho";
      readonly name: string;
      readonly section_name: string;
      readonly type: number;
      readonly flags: number;
      readonly address: bigint;
      readonly declared_range: {
        readonly offset: bigint;
        readonly size: bigint;
      };
      readonly segment_mapping: FileMapping | null;
      readonly segment_unmapped: boolean;
      readonly read_only_declared: boolean;
      readonly on_disk: boolean;
      readonly relocations: { readonly offset: number; readonly count: number };
    }
);

export const isFileBackedReadOnlySection = (section: ImageSection): boolean =>
  section.file_backed && section.read_only;

export const imageSectionHoldsInstructions = (
  section: ImageSection,
): boolean => {
  switch (section.format) {
    case "elf":
      return (section.flags & 0x4n) !== 0n;
    case "pe":
      return (section.characteristics & 0x20000020) !== 0;
    case "macho":
      return (section.flags & 0x80000400) !== 0;
  }
};

export interface ElfDynamicSegment {
  readonly offset: bigint;
  readonly size: bigint;
  readonly virtual_address: bigint;
}

interface BinaryContainerFacts {
  readonly architecture: string;
  readonly bits: 32 | 64;
  readonly byte_order: "little" | "big";
  readonly image_base?: bigint;
  readonly pe_header_mapping?: FileMapping;
  readonly pe_data_directories?: readonly PeDataDirectory[];
  readonly macho_chained_fixups?: boolean;
  readonly section_names_limitation?: string;
  readonly mappings: readonly FileMapping[];
  readonly load_regions?: readonly LoadRegion[];
  readonly executable_mappings?: readonly FileMapping[];
  readonly zero_fills: readonly ZeroFillMapping[];
  readonly sections: readonly ImageSection[];
}

export type BinaryContainer = BinaryContainerFacts &
  (
    | {
        readonly format: "elf";
        readonly elf: {
          readonly machine: number;
          readonly type: number;
          readonly dynamicSegments: readonly ElfDynamicSegment[];
        };
      }
    | { readonly format: "pe" }
    | {
        readonly format: "macho";
        readonly macho_cpu_type: number;
        readonly macho_file_type: number;
        readonly macho_segments: readonly MachoSegmentDeclaration[];
      }
  );

export interface MachoSegmentDeclaration {
  readonly name: string;
  readonly address: bigint;
  readonly memory_size: bigint;
  readonly file_offset: bigint;
  readonly file_size: bigint;
  readonly protection: number;
}

export const imageFileMappings = (
  container: BinaryContainer,
): readonly FileMapping[] =>
  container.pe_header_mapping === undefined
    ? container.mappings
    : [container.pe_header_mapping, ...container.mappings];

export const readUint16At = (
  bytes: Uint8Array,
  offset: number,
  little: boolean,
): number =>
  little
    ? bytes[offset]! | (bytes[offset + 1]! << 8)
    : (bytes[offset]! << 8) | bytes[offset + 1]!;

export const readInt32At = (
  bytes: Uint8Array,
  offset: number,
  little: boolean,
): number =>
  little
    ? bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)
    : (bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!;

export const readUint32At = (
  bytes: Uint8Array,
  offset: number,
  little: boolean,
): number => readInt32At(bytes, offset, little) >>> 0;

export const readUint64At = (
  bytes: Uint8Array,
  offset: number,
  little: boolean,
): bigint => {
  const lo = readUint32At(bytes, little ? offset : offset + 4, little);
  const hi = readUint32At(bytes, little ? offset + 4 : offset, little);
  return (BigInt(hi) << 32n) | BigInt(lo);
};

export const readInt64At = (
  bytes: Uint8Array,
  offset: number,
  little: boolean,
): bigint => BigInt.asIntN(64, readUint64At(bytes, offset, little));

export const bufferView = (bytes: Uint8Array): Buffer =>
  Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export class BinaryReader {
  static fromView(
    bytes: Uint8Array,
    little: boolean,
    format: string,
  ): BinaryReader {
    return new BinaryReader(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      little,
      format,
    );
  }

  constructor(
    readonly bytes: Buffer,
    readonly little: boolean,
    readonly format: string,
  ) {}

  #checkRange(offset: number, size: number, label: string): void {
    if (!isSafeByteRange(offset, size) || offset > this.bytes.length)
      throw new BinaryFormatFailure(
        "malformed",
        `${label} range is truncated or outside the file`,
        {
          format: this.format,
          field: label,
          ...(Number.isSafeInteger(offset) ? { offset } : {}),
        },
      );
    if (size > this.bytes.length - offset)
      throw new BinaryFormatFailure(
        "truncated",
        `${label} range is truncated or outside the file`,
        {
          format: this.format,
          offset,
          field: label,
          extent: {
            availableBytes: this.bytes.length - offset,
            requiredBytes: size,
          },
        },
      );
  }

  range(offset: number, size: number, label: string): Buffer {
    this.#checkRange(offset, size, label);
    return this.bytes.subarray(offset, offset + size);
  }

  u8(offset: number): number {
    this.#checkRange(offset, 1, "8-bit field");
    return this.bytes.readUInt8(offset);
  }

  i8(offset: number): number {
    this.#checkRange(offset, 1, "8-bit field");
    return this.bytes.readInt8(offset);
  }

  u16(offset: number): number {
    this.#checkRange(offset, 2, "16-bit field");
    return this.little
      ? this.bytes.readUInt16LE(offset)
      : this.bytes.readUInt16BE(offset);
  }

  i16(offset: number): number {
    this.#checkRange(offset, 2, "16-bit field");
    return this.little
      ? this.bytes.readInt16LE(offset)
      : this.bytes.readInt16BE(offset);
  }

  u32(offset: number): number {
    this.#checkRange(offset, 4, "32-bit field");
    return this.little
      ? this.bytes.readUInt32LE(offset)
      : this.bytes.readUInt32BE(offset);
  }

  i32(offset: number): number {
    this.#checkRange(offset, 4, "32-bit field");
    return this.little
      ? this.bytes.readInt32LE(offset)
      : this.bytes.readInt32BE(offset);
  }

  i64(offset: number): bigint {
    this.#checkRange(offset, 8, "64-bit field");
    return this.little
      ? this.bytes.readBigInt64LE(offset)
      : this.bytes.readBigInt64BE(offset);
  }

  f32(offset: number): number {
    this.#checkRange(offset, 4, "32-bit field");
    return this.little
      ? this.bytes.readFloatLE(offset)
      : this.bytes.readFloatBE(offset);
  }

  f64(offset: number): number {
    this.#checkRange(offset, 8, "64-bit field");
    return this.little
      ? this.bytes.readDoubleLE(offset)
      : this.bytes.readDoubleBE(offset);
  }

  word(offset: number, bits: 32 | 64): bigint {
    if (bits === 32) return BigInt(this.u32(offset));
    this.#checkRange(offset, 8, "64-bit field");
    return this.little
      ? this.bytes.readBigUInt64LE(offset)
      : this.bytes.readBigUInt64BE(offset);
  }

  fileRange(offset: bigint, size: bigint, label: string): FileMapping {
    const length = this.bytes.length;
    const start = requireBinaryFileOffset(length, offset, this.format, label);
    if (size > BigInt(length - start))
      throw truncatedBinaryFileRange(length, size, {
        format: this.format,
        field: label,
        offset: start,
      });
    const result = { address: 0n, offset: start, size: Number(size) };
    this.#checkRange(result.offset, result.size, label);
    return result;
  }

  table(
    offset: bigint,
    count: number,
    width: number,
    label: string,
    structureBytes: number = DEFAULT_NATIVE_STRUCTURE_BYTES,
  ): number {
    const size = BigInt(count) * BigInt(width);
    const range = this.fileRange(offset, size, label);
    requireBinaryTableBudget(size, label, structureBytes);
    return range.offset;
  }
}

export const createBinaryReaderCache = (little: boolean, format: string) => {
  const readers = new WeakMap<Uint8Array, BinaryReader>();
  return (bytes: Uint8Array): BinaryReader => {
    let reader = readers.get(bytes);
    if (reader === undefined) {
      reader = new BinaryReader(bufferView(bytes), little, format);
      readers.set(bytes, reader);
    }
    return reader;
  };
};

export const requireBinaryTableBudget = (
  size: bigint,
  label: string,
  structureBytes: number = DEFAULT_NATIVE_STRUCTURE_BYTES,
): void => {
  if (size > BigInt(structureBytes))
    throw nativeStructureFailure(label, size, structureBytes);
};

export const declaredFileRange = (
  fileBytes: number,
  offset: bigint,
  size: bigint,
): {
  readonly offset: number;
  readonly size: number;
  readonly file_backed: boolean;
} => {
  if (
    offset < 0n ||
    size < 0n ||
    offset > BigInt(Number.MAX_SAFE_INTEGER) ||
    size > BigInt(Number.MAX_SAFE_INTEGER) ||
    offset > BigInt(fileBytes) ||
    size > BigInt(fileBytes) - offset
  )
    return { offset: 0, size: 0, file_backed: false };
  return {
    offset: Number(offset),
    size: Number(size),
    file_backed: size > 0n,
  };
};

export const mappedFileOffset = (
  mappings: readonly FileMapping[],
  address: bigint,
  size: number,
  zeroFills: readonly ZeroFillMapping[] = [],
): number => {
  const mapped = resolveMappedFileOffset(mappings, address, size, zeroFills);
  if (mapped.ok) return mapped.value;
  const { reason, message } = mapped.error;
  if (reason === "invalid-size")
    throw new BinaryFormatFailure("malformed", message);
  throw new BinaryMappingFailure(reason, message);
};

const prefixReach = (
  spans: readonly { readonly start: bigint; readonly end: bigint }[],
): { readonly starts: bigint[]; readonly reach: bigint[] } => {
  const sorted = [...spans].sort((left, right) =>
    left.start < right.start ? -1 : left.start > right.start ? 1 : 0,
  );
  const starts: bigint[] = [];
  const reach: bigint[] = [];
  let furthest = -1n;
  for (const span of sorted) {
    if (span.end > furthest) furthest = span.end;
    starts.push(span.start);
    reach.push(furthest);
  }
  return { starts, reach };
};

export const createFileMappingIndex = (
  mappings: readonly FileMapping[],
  zeroFills: readonly ZeroFillMapping[] = [],
): FileMappingIndex => {
  const backed = mappings
    .filter((mapping) => mapping.size > 0)
    .map((mapping) => ({
      start: mapping.address,
      end: mapping.address + BigInt(mapping.size),
      translation: BigInt(mapping.offset) - mapping.address,
    }));
  const zeroFilled = prefixReach(
    zeroFills
      .filter((zeroFill) => zeroFill.size > 0n)
      .map((zeroFill) => ({
        start: zeroFill.address,
        end: zeroFill.address + zeroFill.size,
      })),
  );
  const events = new Map<bigint, { add: bigint[]; remove: bigint[] }>();
  const event = (at: bigint) => {
    let entry = events.get(at);
    if (entry === undefined) {
      entry = { add: [], remove: [] };
      events.set(at, entry);
    }
    return entry;
  };
  for (const span of backed) {
    event(span.start).add.push(span.translation);
    event(span.end).remove.push(span.translation);
  }
  const boundaries = [...events.keys()].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  const active = new Map<bigint, number>();
  const translations: (bigint | null | undefined)[] = [];
  for (const boundary of boundaries) {
    const entry = events.get(boundary);
    for (const translation of entry?.remove ?? []) {
      const count = (active.get(translation) ?? 0) - 1;
      if (count === 0) active.delete(translation);
      else active.set(translation, count);
    }
    for (const translation of entry?.add ?? [])
      active.set(translation, (active.get(translation) ?? 0) + 1);
    translations.push(
      active.size === 0
        ? undefined
        : active.size === 1
          ? (active.keys().next().value as bigint)
          : null,
    );
  }
  const runEnd: bigint[] = boundaries.map(() => 0n);
  for (let index = boundaries.length - 1; index >= 0; index--) {
    const next = boundaries[index + 1];
    const translation = translations[index];
    runEnd[index] =
      next === undefined
        ? (boundaries[index] as bigint)
        : translation !== null &&
            translation !== undefined &&
            translations[index + 1] === translation
          ? (runEnd[index + 1] as bigint)
          : next;
  }
  const ambiguousPrefix = [0];
  const previousMapped: number[] = [];
  const nextMapped: number[] = [];
  const translationRuns: number[] = [];
  let previous = -1;
  let run = 0;
  let previousTranslation: bigint | undefined;
  for (const [index, translation] of translations.entries()) {
    ambiguousPrefix.push(
      (ambiguousPrefix[index] ?? 0) + (translation === null ? 1 : 0),
    );
    if (typeof translation === "bigint") {
      if (translation !== previousTranslation) run += 1;
      previousTranslation = translation;
      previous = index;
    }
    previousMapped.push(previous);
    translationRuns.push(run);
  }
  let next = translations.length;
  for (let index = translations.length - 1; index >= 0; index--) {
    if (typeof translations[index] === "bigint") next = index;
    nextMapped[index] = next;
  }
  const tryOffset = (address: bigint, size: number): number | undefined => {
    if (!Number.isSafeInteger(size) || size <= 0)
      return mappedFileOffset(mappings, address, size, zeroFills);
    const end = address + BigInt(size);
    const interval = lastAtOrBelow(boundaries, address);
    const lower = Math.max(0, interval);
    const upper = lastAtOrBelow(boundaries, end - 1n);
    const first = nextMapped[lower] ?? translations.length;
    const last = previousMapped[upper] ?? -1;
    if (
      (ambiguousPrefix[upper + 1] ?? 0) - (ambiguousPrefix[lower] ?? 0) > 0 ||
      (first <= upper &&
        last >= lower &&
        translationRuns[first] !== translationRuns[last])
    )
      throw new BinaryMappingFailure(
        "ambiguous",
        "Virtual span has ambiguous or noncontiguous file mappings",
      );
    const translation = translations[interval];
    if (typeof translation !== "bigint" || (runEnd[interval] as bigint) < end)
      return undefined;
    const zeroFill = lastAtOrBelow(zeroFilled.starts, end - 1n);
    if (zeroFill >= 0 && (zeroFilled.reach[zeroFill] as bigint) > address)
      throw new BinaryMappingFailure(
        "ambiguous",
        "Virtual address has ambiguous file and zero-fill mappings",
      );
    return Number(address + translation);
  };
  const isZeroFilled = (address: bigint, size: number): boolean => {
    if (address < 0n || !Number.isSafeInteger(size) || size <= 0) return false;
    const end = address + BigInt(size);
    const zeroFill = lastAtOrBelow(zeroFilled.starts, address);
    if (zeroFill < 0 || (zeroFilled.reach[zeroFill] as bigint) < end)
      return false;
    const lower = Math.max(0, lastAtOrBelow(boundaries, address));
    const upper = lastAtOrBelow(boundaries, end - 1n);
    if (
      (previousMapped[upper] ?? -1) >= lower ||
      (ambiguousPrefix[upper + 1] ?? 0) - (ambiguousPrefix[lower] ?? 0) > 0
    )
      throw new BinaryMappingFailure(
        "ambiguous",
        "Virtual address has ambiguous file and zero-fill mappings",
      );
    return true;
  };
  const offset = (address: bigint, size: number): number => {
    const resolved = tryOffset(address, size);
    if (resolved === undefined)
      throw new BinaryMappingFailure(
        "unmapped",
        "Virtual address or string range is not file mapped",
      );
    return resolved;
  };
  const prefix = (
    address: bigint,
    maximumBytes: number,
  ): FileMapping | null => {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1) return null;
    const interval = lastAtOrBelow(boundaries, address);
    const translation = translations[interval];
    if (typeof translation !== "bigint") return null;
    const zeroFill = lastAtOrBelow(zeroFilled.starts, address);
    if (zeroFill >= 0 && (zeroFilled.reach[zeroFill] as bigint) > address)
      return null;
    const mappingEnd = runEnd[interval] as bigint;
    const zeroFillStart = zeroFilled.starts[zeroFill + 1];
    const backingEnd =
      zeroFillStart !== undefined && zeroFillStart < mappingEnd
        ? zeroFillStart
        : mappingEnd;
    const limit = address + BigInt(maximumBytes);
    const end = backingEnd < limit ? backingEnd : limit;
    return {
      address,
      offset: Number(address + translation),
      size: Number(end - address),
    };
  };
  const access: MappedStringAccess = {
    offset,
    rangeAt: (address, maximum) => {
      const start = offset(address, 1);
      const interval = lastAtOrBelow(boundaries, address);
      return {
        offset: start,
        size: Math.min(maximum, Number((runEnd[interval] as bigint) - address)),
      };
    },
  };
  return {
    offset,
    tryOffset,
    isZeroFilled,
    prefix,
    readCString(bytes, address, maximumBytes) {
      const reads = mappedStringReads(
        access,
        address,
        maximumBytes,
        "buffered",
      );
      let step = reads.next();
      while (!step.done) {
        const { offset, size } = step.value;
        step = reads.next(bytes.subarray(offset, offset + size));
      }
      return step.value;
    },
    async readCStringFromReader(readPrefix, address, maximumBytes) {
      const reads = mappedStringReads(
        access,
        address,
        maximumBytes,
        "positional",
      );
      let step = reads.next();
      while (!step.done) {
        const { offset, size } = step.value;
        step = reads.next(await readPrefix(offset, size));
      }
      return step.value;
    },
  };
};

export interface FileMappingIndex {
  readonly isZeroFilled: (address: bigint, size: number) => boolean;
  readonly offset: (address: bigint, size: number) => number;
  readonly tryOffset: (address: bigint, size: number) => number | undefined;
  readonly prefix: (
    address: bigint,
    maximumBytes: number,
  ) => FileMapping | null;
  readonly readCString: (
    bytes: Buffer,
    address: bigint,
    maximumBytes: number,
  ) => Buffer;
  readonly readCStringFromReader: (
    readPrefix: (offset: number, maximum: number) => Promise<Buffer>,
    address: bigint,
    maximumBytes: number,
  ) => Promise<Buffer>;
}

interface MappedStringAccess {
  readonly rangeAt: (
    address: bigint,
    maximum: number,
  ) => Pick<FileMapping, "offset" | "size">;
  readonly offset: (address: bigint, size: number) => number;
}

function* mappedStringReads(
  access: MappedStringAccess,
  address: bigint,
  maximumBytes: number,
  mode: "buffered" | "positional",
): Generator<Pick<FileMapping, "offset" | "size">, Buffer, Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  while (length <= maximumBytes) {
    const cursor = address + BigInt(length);
    const range = access.rangeAt(cursor, maximumBytes + 1 - length);
    const chunk = yield range;
    if (
      mode === "positional" &&
      (chunk.length === 0 || chunk.length > range.size)
    )
      throw new BinaryFormatFailure(
        "truncated",
        "Mapped string reader did not supply an admitted byte prefix",
      );
    const advance = mode === "positional" ? chunk.length : range.size;
    const terminator = chunk.indexOf(0);
    access.offset(cursor, terminator < 0 ? advance : terminator + 1);
    if (terminator >= 0) {
      const tail = chunk.subarray(0, terminator);
      if (chunks.length === 0) return tail;
      chunks.push(tail);
      return Buffer.concat(chunks, length + terminator);
    }
    chunks.push(chunk);
    length += advance;
  }
  throw binaryStringReadLimit(maximumBytes);
}

export const isZeroFilledSpan = (
  mappings: readonly FileMapping[],
  zeroFills: readonly ZeroFillMapping[],
  address: bigint,
  size: number,
): boolean => {
  const bytes = BigInt(size);
  if (
    !zeroFills.some(
      (mapping) =>
        address >= mapping.address &&
        address + bytes <= mapping.address + mapping.size,
    )
  )
    return false;
  for (const mapping of mappings) {
    if (spansOverlap(address, bytes, mapping.address, BigInt(mapping.size)))
      throw new BinaryMappingFailure(
        "ambiguous",
        "Virtual address has ambiguous file and zero-fill mappings",
      );
  }
  return true;
};
