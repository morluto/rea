import { z } from "zod";
import { BinaryReader } from "../binaryContainer.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

/**
 * .NET resource sets (`.resources`): a ResourceManager header, then a
 * RuntimeResourceSet header, a sorted name table and a data section. Layout
 * follows System.Resources.ResourceReader and ResourceWriter in .NET Framework
 * 4.x and .NET 5+, which write the same bytes.
 */
export const DOTNET_RESOURCES_MAGIC = 0xbeefcace;

/** A ResourceManager header needs its magic, version and skip length. */
const MANAGER_HEADER_FIXED_BYTES = 12;

/** The ResourceManager header version whose body names the reader and set types. */
const NAMED_MANAGER_HEADER_VERSION = 1;

/** RuntimeResourceSet versions ResourceReader accepts. */
const RESOURCE_SET_VERSIONS = [1, 2] as const;

/** A 7-bit encoded Int32 never spans more than five bytes. */
const MAX_7BIT_INT32_BYTES = 5;

/**
 * Bytes at the start of an entry that settle its type and payload range: the
 * 7-bit type code and, for the widest fixed value, a 16-byte decimal.
 */
export const DOTNET_RESOURCE_VALUE_HEAD_BYTES = MAX_7BIT_INT32_BYTES + 16;

/** User types start here in a version 2 set; lower codes are primitives. */
const FIRST_USER_TYPE_CODE = 0x40;

/** ResourceTypeCode names for the codes ResourceWriter writes. */
const PRIMITIVE_TYPE_CODES = {
  0x00: "Null",
  0x01: "String",
  0x02: "Boolean",
  0x03: "Char",
  0x04: "Byte",
  0x05: "SByte",
  0x06: "Int16",
  0x07: "UInt16",
  0x08: "Int32",
  0x09: "UInt32",
  0x0a: "Int64",
  0x0b: "UInt64",
  0x0c: "Single",
  0x0d: "Double",
  0x0e: "Decimal",
  0x0f: "DateTime",
  0x10: "TimeSpan",
  0x20: "ByteArray",
  0x21: "Stream",
} as const;

type PrimitiveTypeCode = keyof typeof PRIMITIVE_TYPE_CODES;
export type DotnetResourceTypeCodeName =
  (typeof PRIMITIVE_TYPE_CODES)[PrimitiveTypeCode];

const TYPE_CODE_NAMES = Object.values(PRIMITIVE_TYPE_CODES) as [
  DotnetResourceTypeCodeName,
  ...DotnetResourceTypeCodeName[],
];

const typeCodeName = (code: number): DotnetResourceTypeCodeName | undefined =>
  Object.hasOwn(PRIMITIVE_TYPE_CODES, code)
    ? PRIMITIVE_TYPE_CODES[code as PrimitiveTypeCode]
    : undefined;

export const DOTNET_RESOURCE_VALUE_KINDS = [
  "null",
  "string",
  "scalar",
  "bytes",
  "stream",
  "serialized",
  "unknown",
] as const;
export type DotnetResourceValueKind =
  (typeof DOTNET_RESOURCE_VALUE_KINDS)[number];

const DATE_TIME_KINDS = ["unspecified", "utc", "local"] as const;

const FORMAT = "dotnet-resources";

/** Little-endian reads; callers check every range before reading. */
const littleEndian = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    FORMAT,
  );

/** Whether the bytes start with a resource set's magic and a usable header. */
export const hasDotnetResourcesHeader = (prefix: Uint8Array): boolean => {
  if (prefix.length < MANAGER_HEADER_FIXED_BYTES) return false;
  const reader = littleEndian(prefix);
  return (
    reader.u32(0) === DOTNET_RESOURCES_MAGIC &&
    reader.i32(4) >= NAMED_MANAGER_HEADER_VERSION &&
    reader.i32(8) >= 0
  );
};

export interface DotnetResourcesLimits {
  readonly resource_count: number;
  readonly type_count: number;
  readonly header_bytes: number;
}

export type DotnetResourcesFailure =
  /** The header continues past the bytes supplied; supply at least `required`. */
  | { readonly kind: "truncated"; readonly required: number }
  | { readonly kind: "malformed"; readonly reason: string }
  | {
      readonly kind: "limit";
      readonly field: keyof DotnetResourcesLimits;
      readonly required: number;
    };

export interface DotnetResourceSetHeader {
  readonly managerHeaderVersion: number;
  /** Null when a newer ResourceManager header version is skipped unread. */
  readonly readerType: string | null;
  readonly resourceSetType: string | null;
  readonly version: (typeof RESOURCE_SET_VERSIONS)[number];
  readonly resourceCount: number;
  readonly typeNames: readonly string[];
  /** Name hashes in table order; ResourceReader binary-searches them. */
  readonly nameHashes: readonly number[];
  /** Each name's offset from `nameSectionOffset`, in table order. */
  readonly namePositions: readonly number[];
  readonly nameSectionOffset: number;
  /** Absolute offset of the data section; also the end of the name section. */
  readonly dataSectionOffset: number;
}

class Truncated {
  constructor(readonly required: number) {}
}

class Malformed {
  constructor(readonly reason: string) {}
}

/** Sequential little-endian reads that report how many bytes were missing. */
class HeaderCursor {
  offset: number;
  readonly #reader: BinaryReader;

  constructor(
    private readonly bytes: Buffer,
    offset: number,
    private readonly fileSize: number,
  ) {
    this.offset = offset;
    this.#reader = littleEndian(bytes);
  }

  #need(size: number, field: string): void {
    const end = this.offset + size;
    if (end > this.fileSize)
      throw new Malformed(`${field} extends past the end of the resource set`);
    if (end > this.bytes.length) throw new Truncated(end);
  }

  i32(field: string): number {
    this.#need(4, field);
    const value = this.#reader.i32(this.offset);
    this.offset += 4;
    return value;
  }

  int7(field: string): number {
    const decoded = readInt7(this.bytes, this.offset);
    if (decoded.ok) {
      this.offset += decoded.value.size;
      return decoded.value.value;
    }
    if (decoded.error === "malformed" || this.bytes.length >= this.fileSize)
      throw new Malformed(`${field} is not a valid 7-bit encoded Int32`);
    throw new Truncated(
      Math.min(this.fileSize, this.offset + MAX_7BIT_INT32_BYTES),
    );
  }

  /** A BinaryReader string: 7-bit byte length, then UTF-8. */
  utf8(field: string): string {
    const length = this.int7(`${field} length`);
    if (length < 0) throw new Malformed(`${field} has a negative length`);
    this.#need(length, field);
    const text = decodeUtf8PreservingBomOrNull(
      this.bytes.subarray(this.offset, this.offset + length),
    );
    if (text === null) throw new Malformed(`${field} is not valid UTF-8`);
    this.offset += length;
    return text;
  }
}

/**
 * Decode a 7-bit encoded Int32 as BinaryReader.Read7BitEncodedInt does:
 * five groups at most, and the fifth group carries only the top four bits.
 */
export const readInt7 = (
  bytes: Uint8Array,
  offset: number,
): Result<
  { readonly value: number; readonly size: number },
  "truncated" | "malformed"
> => {
  let value = 0;
  for (let index = 0; index < MAX_7BIT_INT32_BYTES; index += 1) {
    const byte = bytes[offset + index];
    if (byte === undefined) return err("truncated");
    if (index === MAX_7BIT_INT32_BYTES - 1 && byte > 0x0f)
      return err("malformed");
    value |= (byte & 0x7f) << (7 * index);
    if ((byte & 0x80) === 0) return ok({ value: value | 0, size: index + 1 });
  }
  return err("malformed");
};

/**
 * Parse the ResourceManager and RuntimeResourceSet headers through the end of
 * the name-position table. `prefix` holds the first bytes of the set; when the
 * header continues past it, the failure names how many bytes are required.
 */
export const readDotnetResourceSetHeader = (
  prefix: Buffer,
  fileSize: number,
  limits: DotnetResourcesLimits,
): Result<DotnetResourceSetHeader, DotnetResourcesFailure> => {
  try {
    const cursor = new HeaderCursor(prefix, 0, fileSize);
    if (cursor.i32("magic") >>> 0 !== DOTNET_RESOURCES_MAGIC)
      throw new Malformed("The resource set magic is not 0xBEEFCACE");
    const managerHeaderVersion = cursor.i32("ResourceManager header version");
    const skip = cursor.i32("ResourceManager header length");
    if (managerHeaderVersion < NAMED_MANAGER_HEADER_VERSION || skip < 0)
      throw new Malformed("The ResourceManager header is invalid");
    const managerBody = cursor.offset;
    if (managerBody + skip > fileSize)
      throw new Malformed(
        "The ResourceManager header extends past the end of the resource set",
      );
    if (managerBody + skip > limits.header_bytes)
      return err({
        kind: "limit",
        field: "header_bytes",
        required: managerBody + skip,
      });
    let readerType: string | null = null;
    let resourceSetType: string | null = null;
    if (managerHeaderVersion === NAMED_MANAGER_HEADER_VERSION) {
      readerType = cursor.utf8("Resource reader type");
      resourceSetType = cursor.utf8("Resource set type");
      if (cursor.offset > managerBody + skip)
        throw new Malformed(
          "The ResourceManager type names exceed the declared header length",
        );
    }
    cursor.offset = managerBody + skip;

    const version = cursor.i32("RuntimeResourceSet version");
    if (!RESOURCE_SET_VERSIONS.some((known) => known === version))
      throw new Malformed(
        `RuntimeResourceSet version ${String(version)} is not supported`,
      );
    const resourceCount = cursor.i32("Resource count");
    if (resourceCount < 0)
      throw new Malformed("The resource count is negative");
    if (resourceCount > limits.resource_count)
      return err({
        kind: "limit",
        field: "resource_count",
        required: resourceCount,
      });
    const typeCount = cursor.i32("Type count");
    if (typeCount < 0) throw new Malformed("The type count is negative");
    if (typeCount > limits.type_count)
      return err({ kind: "limit", field: "type_count", required: typeCount });
    const typeNames: string[] = [];
    for (let index = 0; index < typeCount; index += 1) {
      typeNames.push(cursor.utf8(`Type name ${String(index)}`));
      if (cursor.offset > limits.header_bytes)
        return err({
          kind: "limit",
          field: "header_bytes",
          required: cursor.offset,
        });
    }
    // ResourceWriter pads with "PAD" so the hash table is 8-byte aligned.
    cursor.offset += (8 - (cursor.offset % 8)) % 8;
    const tableBytes = cursor.offset + resourceCount * 8 + 4;
    if (tableBytes > limits.header_bytes)
      return err({
        kind: "limit",
        field: "header_bytes",
        required: tableBytes,
      });
    const nameHashes: number[] = [];
    for (let index = 0; index < resourceCount; index += 1)
      nameHashes.push(cursor.i32("Name hash"));
    const namePositions: number[] = [];
    for (let index = 0; index < resourceCount; index += 1)
      namePositions.push(cursor.i32("Name position"));
    const dataSectionOffset = cursor.i32("Data section offset");
    const nameSectionOffset = cursor.offset;
    if (dataSectionOffset < nameSectionOffset || dataSectionOffset > fileSize)
      throw new Malformed(
        "The data section offset lies outside the resource set",
      );
    if (dataSectionOffset > limits.header_bytes)
      return err({
        kind: "limit",
        field: "header_bytes",
        required: dataSectionOffset,
      });
    const nameSectionBytes = dataSectionOffset - nameSectionOffset;
    if (
      namePositions.some(
        (position) => position < 0 || position >= nameSectionBytes,
      )
    )
      throw new Malformed("A name position lies outside the name section");
    return ok({
      managerHeaderVersion,
      readerType,
      resourceSetType,
      version: version as DotnetResourceSetHeader["version"],
      resourceCount,
      typeNames,
      nameHashes,
      namePositions,
      nameSectionOffset,
      dataSectionOffset,
    });
  } catch (cause: unknown) {
    if (cause instanceof Truncated)
      return err({ kind: "truncated", required: cause.required });
    if (cause instanceof Malformed)
      return err({ kind: "malformed", reason: cause.reason });
    throw cause;
  }
};

const UTF16LE = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true });

export interface DotnetResourceNameRecord {
  /** The stored UTF-16LE name, a view of the name section. */
  readonly nameBytes: Buffer;
  /** The entry's offset from the data section. */
  readonly dataOffset: number;
}

/**
 * Read the name-table record at `position`: a 7-bit byte length, UTF-16LE
 * name and the Int32 data offset. The name is not decoded here, so callers
 * can bound what they retain before decoding.
 */
export const readDotnetResourceName = (
  nameSection: Buffer,
  position: number,
): Result<DotnetResourceNameRecord, string> => {
  const length = readInt7(nameSection, position);
  if (!length.ok) return err("The resource name length is malformed");
  const start = position + length.value.size;
  const byteLength = length.value.value;
  if (byteLength < 0 || byteLength % 2 !== 0)
    return err("The resource name length is not a UTF-16 byte count");
  const end = start + byteLength;
  if (end + 4 > nameSection.length)
    return err("The resource name extends past the name section");
  return ok({
    nameBytes: nameSection.subarray(start, end),
    dataOffset: littleEndian(nameSection).i32(end),
  });
};

/** A stored name as text, or null when it is not well-formed UTF-16. */
export const decodeDotnetResourceName = (nameBytes: Buffer): string | null => {
  try {
    return UTF16LE.decode(nameBytes);
  } catch {
    return null;
  }
};

/** ResourceReader's name hash: djb2 with XOR over UTF-16 code units. */
export const dotnetResourceNameHash = (name: string): number => {
  let hash = 5381;
  for (let index = 0; index < name.length; index += 1)
    hash = (Math.imul(hash, 33) ^ name.charCodeAt(index)) >>> 0;
  return hash | 0;
};

export type DotnetResourceScalar = string | number | boolean | null;

export interface DotnetResourceValue {
  readonly valueKind: DotnetResourceValueKind;
  /** Version 2 type code; null in a version 1 set. */
  readonly typeCode: number | null;
  readonly typeCodeName: DotnetResourceTypeCodeName | null;
  /** The type table entry a user type code or version 1 index names. */
  readonly userTypeName: string | null;
  /** Payload start and length relative to the entry's data offset. */
  readonly payloadStart: number;
  readonly payloadLength: number;
  /**
   * Decoded value of a fixed-size primitive. Strings, bytes and streams are
   * the payload itself; 64-bit integers, decimals, dates and time spans are
   * decimal or ISO text; JSON cannot represent non-finite or negative-zero
   * floating values faithfully, so those stay null.
   */
  readonly value: DotnetResourceScalar;
  readonly dateTimeKind?: (typeof DATE_TIME_KINDS)[number];
}

const FIXED_SIZES: Readonly<Partial<Record<number, number>>> = {
  0x02: 1,
  0x03: 2,
  0x04: 1,
  0x05: 1,
  0x06: 2,
  0x07: 2,
  0x08: 4,
  0x09: 4,
  0x0a: 8,
  0x0b: 8,
  0x0c: 4,
  0x0d: 8,
  0x0e: 16,
  0x0f: 8,
  0x10: 8,
};

const finiteOrNull = (value: number): number | null =>
  Number.isFinite(value) && !Object.is(value, -0) ? value : null;

/** System.Decimal: 96-bit integer, scale in flags bits 16-23, sign in bit 31. */
const decimalText = (reader: BinaryReader, offset: number): string | null => {
  const low = BigInt(reader.u32(offset));
  const middle = BigInt(reader.u32(offset + 4));
  const high = BigInt(reader.u32(offset + 8));
  const flags = reader.u32(offset + 12);
  const scale = (flags >>> 16) & 0xff;
  if ((flags & 0x7f00ffff) !== 0 || scale > 28) return null;
  const digits = ((high << 64n) | (middle << 32n) | low)
    .toString()
    .padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale);
  const sign = (flags & 0x8000_0000) !== 0 && /[1-9]/u.test(digits) ? "-" : "";
  return scale === 0 ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
};

const TICKS_PER_MILLISECOND = 10_000n;
/** Milliseconds from 0001-01-01 to the Unix epoch. */
const EPOCH_OFFSET_MS = 62_135_596_800_000n;

/** DateTime binary: 62-bit ticks since 0001-01-01 and a two-bit kind. */
const dateTimeValue = (
  raw: bigint,
): {
  readonly text: string | null;
  readonly kind: (typeof DATE_TIME_KINDS)[number];
} => {
  const kindBits = Number(BigInt.asUintN(64, raw) >> 62n);
  const kind =
    kindBits === 0 ? "unspecified" : kindBits === 1 ? "utc" : "local";
  const ticks = BigInt.asUintN(62, raw);
  // DateTime.MaxValue.Ticks; larger values are not a valid DateTime.
  if (ticks > 3_155_378_975_999_999_999n) return { text: null, kind };
  const milliseconds = ticks / TICKS_PER_MILLISECOND - EPOCH_OFFSET_MS;
  const date = new Date(Number(milliseconds));
  const iso = date.toISOString();
  // toISOString uses expanded years outside 0000-9999; the range check keeps
  // four-digit years. Append the remaining sub-millisecond ticks.
  const subMillisecond = (ticks % TICKS_PER_MILLISECOND)
    .toString()
    .padStart(4, "0");
  // ToBinary stores a Local value's UTC instant, so it is shown as UTC too;
  // only an Unspecified value has no instant.
  const text = `${iso.slice(0, 23)}${subMillisecond}${kind === "unspecified" ? "" : "Z"}`;
  return { text, kind };
};

const primitiveValue = (
  code: number,
  reader: BinaryReader,
  offset: number,
): Pick<DotnetResourceValue, "value" | "dateTimeKind"> => {
  switch (code) {
    case 0x02:
      return { value: reader.u8(offset) !== 0 };
    case 0x03: {
      const unit = reader.u16(offset);
      // A lone surrogate is not a JSON-safe character.
      return {
        value:
          unit >= 0xd800 && unit <= 0xdfff ? null : String.fromCharCode(unit),
      };
    }
    case 0x04:
      return { value: reader.u8(offset) };
    case 0x05:
      return { value: reader.i8(offset) };
    case 0x06:
      return { value: reader.i16(offset) };
    case 0x07:
      return { value: reader.u16(offset) };
    case 0x08:
      return { value: reader.i32(offset) };
    case 0x09:
      return { value: reader.u32(offset) };
    case 0x0a:
      return { value: reader.i64(offset).toString() };
    case 0x0b:
      return { value: reader.word(offset, 64).toString() };
    case 0x0c:
      return { value: finiteOrNull(reader.f32(offset)) };
    case 0x0d:
      return { value: finiteOrNull(reader.f64(offset)) };
    case 0x0e:
      return { value: decimalText(reader, offset) };
    case 0x0f: {
      const { text, kind } = dateTimeValue(reader.i64(offset));
      return { value: text, dateTimeKind: kind };
    }
    case 0x10:
      return { value: reader.i64(offset).toString() };
    default:
      return { value: null };
  }
};

/**
 * Decode one entry from the start of its data. `head` holds at least
 * DOTNET_RESOURCE_VALUE_HEAD_BYTES of it, or all of it when shorter; `extent`
 * is the entry's full length, to the next entry or the end of the set.
 */
export const readDotnetResourceValue = (
  head: Buffer,
  extent: number,
  version: DotnetResourceSetHeader["version"],
  typeNames: readonly string[],
): Result<DotnetResourceValue, string> => {
  const code = readInt7(head, 0);
  if (!code.ok) return err("The entry's type code is malformed");
  const start = code.value.size;
  if (start > extent) return err("The entry's type code overruns its data");
  const remaining = extent - start;
  const raw = code.value.value;

  if (version === 1) {
    // Version 1 stores a type-table index, or -1 for null; values are
    // serialized by the type and are not decoded here.
    if (raw === -1)
      return ok({
        valueKind: "null",
        typeCode: null,
        typeCodeName: null,
        userTypeName: null,
        payloadStart: start,
        payloadLength: 0,
        value: null,
      });
    const userTypeName = typeNames[raw];
    if (userTypeName === undefined)
      return err("The entry names a type outside the type table");
    return ok({
      valueKind: "serialized",
      typeCode: null,
      typeCodeName: null,
      userTypeName,
      payloadStart: start,
      payloadLength: remaining,
      value: null,
    });
  }

  if (raw < 0) return err("The entry's type code is negative");
  if (raw >= FIRST_USER_TYPE_CODE) {
    const userTypeName = typeNames[raw - FIRST_USER_TYPE_CODE];
    if (userTypeName === undefined)
      return err("The entry names a type outside the type table");
    return ok({
      valueKind: "serialized",
      typeCode: raw,
      typeCodeName: null,
      userTypeName,
      payloadStart: start,
      payloadLength: remaining,
      value: null,
    });
  }
  const codeName = typeCodeName(raw) ?? null;
  const base = { typeCode: raw, typeCodeName: codeName, userTypeName: null };
  if (codeName === null)
    return ok({
      ...base,
      valueKind: "unknown",
      payloadStart: start,
      payloadLength: remaining,
      value: null,
    });
  if (raw === 0x00)
    return ok({
      ...base,
      valueKind: "null",
      payloadStart: start,
      payloadLength: 0,
      value: null,
    });
  if (raw === 0x01) {
    const length = readInt7(head, start);
    if (!length.ok || length.value.value < 0)
      return err("The string length is malformed");
    const payloadStart = start + length.value.size;
    if (payloadStart + length.value.value > extent)
      return err("The string overruns the entry");
    return ok({
      ...base,
      valueKind: "string",
      payloadStart,
      payloadLength: length.value.value,
      value: null,
    });
  }
  if (raw === 0x20 || raw === 0x21) {
    if (remaining < 4 || head.length < start + 4)
      return err("The byte length is truncated");
    const length = littleEndian(head).i32(start);
    if (length < 0 || length > remaining - 4)
      return err("The byte payload overruns the entry");
    return ok({
      ...base,
      valueKind: raw === 0x20 ? "bytes" : "stream",
      payloadStart: start + 4,
      payloadLength: length,
      value: null,
    });
  }
  const size = FIXED_SIZES[raw];
  if (size === undefined || size > remaining || head.length < start + size)
    return err(`The ${codeName} value is truncated`);
  return ok({
    ...base,
    valueKind: "scalar",
    payloadStart: start,
    payloadLength: size,
    ...primitiveValue(raw, littleEndian(head), start),
  });
};

export const dotnetResourcesMetadataSchema = z.strictObject({
  kind: z.literal("dotnet-resources"),
  manager_header_version: z.int().min(1),
  reader_type: z.string().nullable(),
  resource_set_type: z.string().nullable(),
  set_version: z.int().min(1).max(2),
  resource_count: z.int().nonnegative(),
  type_names: z.array(z.string()),
  /** Names whose stored hash differs from ResourceReader's hash of the name. */
  name_hash_mismatches: z.int().nonnegative(),
  /** ResourceReader binary-searches the hash table; unsorted tables miss lookups. */
  name_hashes_sorted: z.boolean(),
});

export const dotnetResourcesEntryMetadataSchema = z.strictObject({
  kind: z.literal("dotnet-resources-entry"),
  resource_name: z.string(),
  /** Absolute offset of the entry's data. */
  data_offset: z.int().nonnegative(),
  value_kind: z.enum(DOTNET_RESOURCE_VALUE_KINDS),
  type_code: z.int().nonnegative().nullable(),
  type_code_name: z.enum(TYPE_CODE_NAMES).nullable(),
  user_type_name: z.string().nullable(),
  value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
  date_time_kind: z.enum(DATE_TIME_KINDS).exactOptional(),
  name_hash_matches: z.boolean(),
});

export type DotnetResourcesMetadata = z.infer<
  typeof dotnetResourcesMetadataSchema
>;
export type DotnetResourcesEntryMetadata = z.infer<
  typeof dotnetResourcesEntryMetadataSchema
>;
