import { BinaryReader } from "../binaryContainer.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const DOTNET_RESOURCES_MAGIC = 0xbeefcace;

const MANAGER_HEADER_FIXED_BYTES = 12;

const NAMED_MANAGER_HEADER_VERSION = 1;

const RESOURCE_SET_VERSIONS = [1, 2] as const;

const MAX_7BIT_INT32_BYTES = 5;

export const DOTNET_RESOURCE_VALUE_HEAD_BYTES = MAX_7BIT_INT32_BYTES + 16;

const FIRST_USER_TYPE_CODE = 0x40;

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

export const DOTNET_RESOURCE_TYPE_CODE_NAMES = Object.values(
  PRIMITIVE_TYPE_CODES,
) as [DotnetResourceTypeCodeName, ...DotnetResourceTypeCodeName[]];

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

export const DOTNET_DATE_TIME_KINDS = ["unspecified", "utc", "local"] as const;
const DATE_TIME_KINDS = DOTNET_DATE_TIME_KINDS;

const FORMAT = "dotnet-resources";

const littleEndian = (bytes: Uint8Array): BinaryReader =>
  BinaryReader.fromView(bytes, true, FORMAT);

const MAGIC_BYTES = 4;

const CUT_MAGIC_MIN_BYTES = 2;

const isCutMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= CUT_MAGIC_MIN_BYTES &&
  prefix.every(
    (byte, index) => byte === (DOTNET_RESOURCES_MAGIC >>> (index * 8)) % 0x100,
  );

export const hasDotnetResourcesHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  if (fileSize < MAGIC_BYTES)
    return prefix.length === fileSize && isCutMagic(prefix);
  if (prefix.length < MAGIC_BYTES) return false;
  const reader = littleEndian(prefix);
  return (
    reader.u32(0) === DOTNET_RESOURCES_MAGIC &&
    (prefix.length < MANAGER_HEADER_FIXED_BYTES ||
      (reader.i32(4) >= NAMED_MANAGER_HEADER_VERSION && reader.i32(8) >= 0))
  );
};

export interface DotnetResourcesLimits {
  readonly resource_count: number;
  readonly type_count: number;
  readonly header_bytes: number;
}

export const dotnetResourcesLimitName = <
  Field extends keyof DotnetResourcesLimits | "retained_name_bytes",
>(
  field: Field,
) => `artifact_limits.dotnet_resources.${field}` as const;

export interface DotnetResourceSetHeader {
  readonly managerHeaderVersion: number;
  readonly readerType: string | null;
  readonly resourceSetType: string | null;
  readonly version: (typeof RESOURCE_SET_VERSIONS)[number];
  readonly resourceCount: number;
  readonly typeNames: readonly string[];
  readonly nameHashes: readonly number[];
  readonly namePositions: readonly number[];
  readonly nameSectionOffset: number;
  readonly dataSectionOffset: number;
}

class HeaderCursor {
  offset = 0;
  readonly #reader: BinaryReader;

  constructor(
    private readonly bytes: Buffer,
    private readonly fileSize: number,
  ) {
    this.#reader = littleEndian(bytes);
  }

  #need(size: number, field: string): void {
    const end = this.offset + size;
    if (end <= this.bytes.length) return;
    const pastEnd = end > this.fileSize;
    throw truncatedInput(
      FORMAT,
      pastEnd
        ? `${field} extends past the end of the resource set`
        : `${field} extends past the bytes read`,
      {
        offset: this.offset,
        field,
        extent: {
          availableBytes: pastEnd ? this.fileSize : this.bytes.length,
          requiredBytes: end,
        },
      },
    );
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
    if (decoded.error === "malformed")
      throw malformedInput(
        FORMAT,
        `${field} is not a valid 7-bit encoded Int32`,
        {
          offset: this.offset,
          field,
        },
      );
    this.#need(
      Math.min(
        MAX_7BIT_INT32_BYTES,
        Math.max(this.bytes.length, this.fileSize) - this.offset + 1,
      ),
      field,
    );
    throw truncatedInput(FORMAT, `${field} extends past the bytes read`, {
      offset: this.offset,
      field,
      extent: {
        availableBytes: this.bytes.length,
        requiredBytes: this.offset + MAX_7BIT_INT32_BYTES,
      },
    });
  }

  utf8(field: string): string {
    const start = this.offset;
    const length = this.int7(`${field} length`);
    if (length < 0)
      throw malformedInput(FORMAT, `${field} has a negative length`, {
        offset: start,
        field,
      });
    this.#need(length, field);
    const text = decodeUtf8PreservingBomOrNull(
      this.bytes.subarray(this.offset, this.offset + length),
    );
    if (text === null)
      throw malformedInput(FORMAT, `${field} is not valid UTF-8`, {
        offset: this.offset,
        field,
      });
    this.offset += length;
    return text;
  }
}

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

const overLimit = (
  field: keyof DotnetResourcesLimits,
  limits: DotnetResourcesLimits,
  required: number,
  detail: string,
) =>
  decodeLimit(FORMAT, detail, {
    name: dotnetResourcesLimitName(field),
    maximum: limits[field],
    required,
  });

export const readDotnetResourceSetHeader = (
  prefix: Buffer,
  fileSize: number,
  limits: DotnetResourcesLimits,
): DotnetResourceSetHeader => {
  const cursor = new HeaderCursor(prefix, fileSize);
  const malformed = (detail: string, field: string, offset: number) =>
    malformedInput(FORMAT, detail, { offset, field });
  if (cursor.i32("magic") >>> 0 !== DOTNET_RESOURCES_MAGIC)
    throw malformed("The resource set magic is not 0xBEEFCACE", "magic", 0);
  const managerHeaderVersion = cursor.i32("ResourceManager header version");
  const skip = cursor.i32("ResourceManager header length");
  if (managerHeaderVersion < NAMED_MANAGER_HEADER_VERSION || skip < 0)
    throw malformed(
      "The ResourceManager header is invalid",
      "ResourceManager header",
      4,
    );
  const managerBody = cursor.offset;
  let readerType: string | null = null;
  let resourceSetType: string | null = null;
  if (managerHeaderVersion === NAMED_MANAGER_HEADER_VERSION) {
    readerType = cursor.utf8("Resource reader type");
    resourceSetType = cursor.utf8("Resource set type");
    if (cursor.offset > limits.header_bytes)
      throw overLimit(
        "header_bytes",
        limits,
        cursor.offset,
        "The ResourceManager header exceeds the header byte allowance",
      );
  } else {
    if (managerBody + skip > fileSize)
      throw truncatedInput(
        FORMAT,
        "The ResourceManager header extends past the end of the resource set",
        {
          offset: managerBody,
          field: "ResourceManager header",
          extent: {
            availableBytes: fileSize,
            requiredBytes: managerBody + skip,
          },
        },
      );
    if (managerBody + skip > limits.header_bytes)
      throw overLimit(
        "header_bytes",
        limits,
        managerBody + skip,
        "The ResourceManager header exceeds the header byte allowance",
      );
    cursor.offset = managerBody + skip;
  }

  const setStart = cursor.offset;
  const version = cursor.i32("RuntimeResourceSet version");
  if (!RESOURCE_SET_VERSIONS.some((known) => known === version))
    throw unsupportedInput(
      FORMAT,
      `RuntimeResourceSet version ${String(version)} is not supported`,
      { offset: setStart, field: "RuntimeResourceSet version" },
    );
  const resourceCount = cursor.i32("Resource count");
  if (resourceCount < 0)
    throw malformed(
      "The resource count is negative",
      "Resource count",
      setStart + 4,
    );
  if (resourceCount > limits.resource_count)
    throw overLimit(
      "resource_count",
      limits,
      resourceCount,
      "The resource set declares more resources than the allowance",
    );
  const typeCount = cursor.i32("Type count");
  if (typeCount < 0)
    throw malformed("The type count is negative", "Type count", setStart + 8);
  if (typeCount > limits.type_count)
    throw overLimit(
      "type_count",
      limits,
      typeCount,
      "The resource set declares more types than the allowance",
    );
  const typeNames: string[] = [];
  for (let index = 0; index < typeCount; index += 1) {
    typeNames.push(cursor.utf8(`Type name ${String(index)}`));
    if (cursor.offset > limits.header_bytes)
      throw overLimit(
        "header_bytes",
        limits,
        cursor.offset,
        "The type table exceeds the header byte allowance",
      );
  }
  cursor.offset += (8 - (cursor.offset % 8)) % 8;
  const tableBytes = cursor.offset + resourceCount * 8 + 4;
  if (tableBytes > limits.header_bytes)
    throw overLimit(
      "header_bytes",
      limits,
      tableBytes,
      "The hash and position tables exceed the header byte allowance",
    );
  const nameHashes: number[] = [];
  for (let index = 0; index < resourceCount; index += 1)
    nameHashes.push(cursor.i32("Name hash"));
  const positionsStart = cursor.offset;
  const namePositions: number[] = [];
  for (let index = 0; index < resourceCount; index += 1)
    namePositions.push(cursor.i32("Name position"));
  const dataSectionOffset = cursor.i32("Data section offset");
  const nameSectionOffset = cursor.offset;
  if (dataSectionOffset < nameSectionOffset || dataSectionOffset > fileSize)
    throw malformed(
      "The data section offset lies outside the resource set",
      "Data section offset",
      nameSectionOffset - 4,
    );
  if (dataSectionOffset > limits.header_bytes)
    throw overLimit(
      "header_bytes",
      limits,
      dataSectionOffset,
      "The name section exceeds the header byte allowance",
    );
  const nameSectionBytes = dataSectionOffset - nameSectionOffset;
  const stray = namePositions.findIndex(
    (position) => position < 0 || position >= nameSectionBytes,
  );
  if (stray !== -1)
    throw malformed(
      "A name position lies outside the name section",
      "Name position",
      positionsStart + stray * 4,
    );
  return {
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
  };
};

const UTF16LE = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true });

export interface DotnetResourceNameRecord {
  readonly nameBytes: Buffer;
  readonly dataOffset: number;
  readonly recordBytes: number;
}

export const readDotnetResourceName = (
  nameSection: BinaryReader,
  position: number,
): Result<DotnetResourceNameRecord, string> => {
  const bytes = nameSection.bytes;
  const length = readInt7(bytes, position);
  if (!length.ok) return err("The resource name length is malformed");
  const start = position + length.value.size;
  const byteLength = length.value.value;
  if (byteLength < 0 || byteLength % 2 !== 0)
    return err("The resource name length is not a UTF-16 byte count");
  const end = start + byteLength;
  if (end + 4 > bytes.length)
    return err("The resource name extends past the name section");
  return ok({
    nameBytes: bytes.subarray(start, end),
    dataOffset: nameSection.i32(end),
    recordBytes: end + 4 - position,
  });
};

export const decodeDotnetResourceName = (nameBytes: Buffer): string | null => {
  try {
    return UTF16LE.decode(nameBytes);
  } catch {
    return null;
  }
};

export const dotnetResourceNameHash = (name: string): number => {
  let hash = 5381;
  for (let index = 0; index < name.length; index += 1)
    hash = (Math.imul(hash, 33) ^ name.charCodeAt(index)) >>> 0;
  return hash | 0;
};

export type DotnetResourceScalar = string | number | boolean | null;

export interface DotnetResourceValue {
  readonly valueKind: DotnetResourceValueKind;
  readonly typeCode: number | null;
  readonly typeCodeName: DotnetResourceTypeCodeName | null;
  readonly userTypeName: string | null;
  readonly payloadStart: number;
  readonly payloadLength: number;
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
const EPOCH_OFFSET_MS = 62_135_596_800_000n;

const dateTimeValue = (
  raw: bigint,
): {
  readonly text: string | null;
  readonly kind: (typeof DATE_TIME_KINDS)[number];
} => {
  const kindBits = Number(BigInt.asUintN(64, raw) >> 62n);
  const kind =
    kindBits === 0 ? "unspecified" : kindBits === 1 ? "utc" : "local";
  let ticks = BigInt.asUintN(62, raw);
  const margin = kind === "local" ? 504_000_000_000n : 0n;
  const ceiling = 1n << 62n;
  if (ticks >= ceiling - margin) ticks -= ceiling;
  if (ticks > 3_155_378_975_999_999_999n + margin) {
    return { text: null, kind };
  }
  const remainder =
    ((ticks % TICKS_PER_MILLISECOND) + TICKS_PER_MILLISECOND) %
    TICKS_PER_MILLISECOND;
  const milliseconds =
    (ticks - remainder) / TICKS_PER_MILLISECOND - EPOCH_OFFSET_MS;
  const date = new Date(Number(milliseconds));
  const iso = date.toISOString();
  const subMillisecond = remainder.toString().padStart(4, "0");
  const text = `${iso.slice(0, -1)}${subMillisecond}${kind === "unspecified" ? "" : "Z"}`;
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

const resourcePayloadRange = (
  base: Pick<DotnetResourceValue, "typeCode" | "typeCodeName" | "userTypeName">,
  valueKind: Exclude<DotnetResourceValueKind, "scalar" | "serialized">,
  payloadStart: number,
  payloadLength: number,
) => ok({ ...base, valueKind, payloadStart, payloadLength, value: null });

export const readDotnetResourceValue = (
  reader: BinaryReader,
  entry: number,
  extent: number,
  version: DotnetResourceSetHeader["version"],
  typeNames: readonly string[],
): Result<DotnetResourceValue, string> => {
  const bytes = reader.bytes;
  const code = readInt7(bytes, entry);
  if (!code.ok) return err("The entry's type code is malformed");
  const start = code.value.size;
  if (start > extent) return err("The entry's type code overruns its data");
  const remaining = extent - start;
  const raw = code.value.value;

  if (version === 1 && raw === -1)
    return ok({
      valueKind: "null",
      typeCode: null,
      typeCodeName: null,
      userTypeName: null,
      payloadStart: start,
      payloadLength: 0,
      value: null,
    });
  if (version !== 1 && raw < 0) return err("The entry's type code is negative");
  if (version === 1 || raw >= FIRST_USER_TYPE_CODE) {
    const userTypeName =
      typeNames[version === 1 ? raw : raw - FIRST_USER_TYPE_CODE];
    if (userTypeName === undefined)
      return err("The entry names a type outside the type table");
    return ok({
      valueKind: "serialized",
      typeCode: version === 1 ? null : raw,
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
    return resourcePayloadRange(base, "unknown", start, remaining);
  if (raw === 0x00) return resourcePayloadRange(base, "null", start, 0);
  if (raw === 0x01) {
    const length = readInt7(bytes, entry + start);
    if (!length.ok || length.value.value < 0)
      return err("The string length is malformed");
    const payloadStart = start + length.value.size;
    if (payloadStart + length.value.value > extent)
      return err("The string overruns the entry");
    return resourcePayloadRange(
      base,
      "string",
      payloadStart,
      length.value.value,
    );
  }
  if (raw === 0x20 || raw === 0x21) {
    if (remaining < 4 || bytes.length < entry + start + 4)
      return err("The byte length is truncated");
    const length = reader.i32(entry + start);
    if (length < 0 || length > remaining - 4)
      return err("The byte payload overruns the entry");
    return resourcePayloadRange(
      base,
      raw === 0x20 ? "bytes" : "stream",
      start + 4,
      length,
    );
  }
  const size = FIXED_SIZES[raw];
  if (
    size === undefined ||
    size > remaining ||
    bytes.length < entry + start + size
  )
    return err(`The ${codeName} value is truncated`);
  return ok({
    ...base,
    valueKind: "scalar",
    payloadStart: start,
    payloadLength: size,
    ...primitiveValue(raw, reader, entry + start),
  });
};
