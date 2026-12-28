import { z } from "zod";

import { byteToHex } from "../kernel/byteToHex.js";
import { Budget } from "./budget.js";
import { readInt32At, readUint32At, readUint64At } from "./binaryContainer.js";
import { offset, uint8, uint32 } from "./formatMetadata/primitives.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  unsupportedInput,
} from "./parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

export const LUA_BYTECODE_FORMAT = "lua-bytecode";

const SIGNATURE = [0x1b, 0x4c, 0x75, 0x61] as const;
const LUAJIT_SIGNATURE = [0x1b, 0x4c, 0x4a] as const;
export const LUA_BYTECODE_RECOGNITION_BYTES = SIGNATURE.length;
const COMMENT_LINE = 0x23;
const LINE_FEED = 0x0a;
const LUAC_DATA = [0x19, 0x93, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const LUAC_INT = 0x5678n;
const LNUM_INTEGER_BYTES = 4;
const LNUM_INTEGER_TAG = 9;
const FINAL_RETURN_OPERANDS = 0x0080_0000;
const LUA_51_OPCODES = 38;
const LUA_51_OPCODE_ORDERS = {
  standard: {
    constant: [1, 5, 7],
    jump: [22, 31, 32],
    closure: 36,
    setList: 34,
    return: 30,
  },
  "tp-link-archer": {
    constant: [8, 1, 2],
    jump: [24, 28, 29],
    closure: 33,
    setList: 31,
    return: 35,
  },
} as const;
type KnownOpcodeOrder = keyof typeof LUA_51_OPCODE_ORDERS;
const LUAC_NUM_BITS = 0x4077_2800_0000_0000n; // 370.5 as an IEEE 754 double

const LUAJIT_F_BE = 0x01;
const LUAJIT_F_STRIP = 0x02;
const LUAJIT_F_FFI = 0x04;
const LUAJIT_F_FR2 = 0x08;
const LUAJIT_F_KNOWN_20 = LUAJIT_F_BE | LUAJIT_F_STRIP | LUAJIT_F_FFI;
const LUAJIT_F_KNOWN_21 = LUAJIT_F_KNOWN_20 | LUAJIT_F_FR2;
const LUAJIT_PROTO_VARARG = 0x02;

export const LUA_BYTECODE_MAX_BYTES = 32 * 1024 * 1024;
export const LUA_BYTECODE_FILE_BYTES_LIMIT = "lua_bytecode.file_bytes";
export const LUA_BYTECODE_MAX_PROTOTYPES = 65_536;
export const LUA_BYTECODE_PROTOTYPE_LIMIT = "lua_bytecode.prototypes";
export const LUA_BYTECODE_MAX_DEPTH = 64;
export const LUA_BYTECODE_DEPTH_LIMIT = "lua_bytecode.depth";
export const LUA_BYTECODE_MAX_PATH_BYTES = 8 * 1024 * 1024;
export const LUA_BYTECODE_PATH_BYTES_LIMIT = "lua_bytecode.path_bytes";
const MAX_SOURCE_BYTES = 512;
const MAX_RETAINED_LIMITATIONS = 16;
const MAX_LINE_NUMBER = 0xffff_ffff;

const VERSIONS = {
  0x51: "5.1",
  0x52: "5.2",
  0x53: "5.3",
  0x54: "5.4",
} as const;

const LUAJIT_VERSIONS = {
  0x01: "luajit-2.0",
  0x02: "luajit-2.1",
} as const;

export type LuaVersion = (typeof VERSIONS)[keyof typeof VERSIONS];
export type LuaJitVersion =
  (typeof LUAJIT_VERSIONS)[keyof typeof LUAJIT_VERSIONS];

const pucLuaChunkOffset = (prefix: Uint8Array): number | null => {
  const start = prefix[0] === COMMENT_LINE ? prefix.indexOf(LINE_FEED) + 1 : 0;
  return SIGNATURE.every((byte, index) => prefix[start + index] === byte)
    ? start
    : null;
};

const hasLuaJitHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= LUAJIT_SIGNATURE.length &&
  LUAJIT_SIGNATURE.every((byte, index) => prefix[index] === byte);

export const hasLuaBytecodeHeader = (prefix: Uint8Array): boolean =>
  pucLuaChunkOffset(prefix) !== null || hasLuaJitHeader(prefix);

const sizesSchema = z.strictObject({
  int: uint8.nullable(),
  size_t: uint8.nullable(),
  instruction: uint8.nullable(),
  integer: uint8.nullable(),
  number: uint8.nullable(),
});
export type LuaBytecodeSizes = z.infer<typeof sizesSchema>;

const checksSchema = z.strictObject({
  data: z.boolean().nullable(),
  integer: z.boolean().nullable(),
  number: z.boolean().nullable(),
});

const luajitHeaderSchema = z.strictObject({
  flags: uint32,
  big_endian: z.boolean(),
  stripped: z.boolean(),
  ffi: z.boolean(),
  fr2: z.boolean(),
});

const luajitEntrySchema = z.strictObject({
  flags: uint8,
  framesize: uint8,
  sizekgc: uint32,
  sizekn: uint32,
  sizedbg: uint32.nullable(),
  firstline: uint32.nullable(),
  numline: uint32.nullable(),
});

export const luaBytecodeMetadataSchema = z.strictObject({
  kind: z.literal("lua-bytecode"),
  version: z.enum(["5.1", "5.2", "5.3", "5.4", "luajit-2.0", "luajit-2.1"]),
  version_byte: uint8,
  format_byte: uint8.nullable(),
  endianness: z.enum(["little", "big"]),
  chunk_offset: offset.exactOptional(),
  header_bytes: offset,
  sizes: sizesSchema,
  checks: checksSchema,
  integral_numbers: z.boolean().nullable(),
  main_upvalues: uint8.nullable(),
  opcode_order: z
    .enum(["standard", "tp-link-archer", "unknown"])
    .exactOptional(),
  prototype_count: offset,
  max_depth: offset.nullable(),
  source: z.string().nullable(),
  trailing_bytes: offset,
  luajit: luajitHeaderSchema.exactOptional(),
});
export type LuaBytecodeMetadata = z.infer<typeof luaBytecodeMetadataSchema>;

export const luaBytecodeEntryMetadataSchema = z.strictObject({
  kind: z.literal("lua-bytecode-entry"),
  prototype: offset,
  parent: offset.nullable(),
  depth: offset.nullable(),
  source: z.string().nullable(),
  linedefined: uint32,
  lastlinedefined: uint32,
  parameters: uint8,
  is_vararg: z.boolean(),
  max_stack: uint8,
  instructions: offset,
  code: z.strictObject({ offset, length: offset }),
  constants: offset,
  upvalues: offset,
  children: offset.nullable(),
  line_info: z.boolean(),
  luajit: luajitEntrySchema.exactOptional(),
});
export type LuaBytecodeEntryMetadata = z.infer<
  typeof luaBytecodeEntryMetadataSchema
>;

export interface LuaBytecodeRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: LuaBytecodeEntryMetadata;
}

export interface LuaBytecodeLayout {
  readonly metadata: LuaBytecodeMetadata;
  readonly regions: readonly LuaBytecodeRegion[];
  readonly limitations: readonly string[];
  readonly complete: boolean;
}

const hex = (value: number): string => `0x${byteToHex(value)}`;

class ChunkCursor {
  at = 0;

  constructor(
    private readonly bytes: Uint8Array,
    readonly little: boolean,
    private readonly limit?: number,
  ) {}

  #need(count: number, field: string): void {
    const end = this.limit ?? this.bytes.length;
    const available = Math.max(end - this.at, 0);
    if (available < count) {
      if (this.limit !== undefined)
        throw malformedInput(
          LUA_BYTECODE_FORMAT,
          `LuaJIT chunk ${field} needs ${String(count)} bytes at offset ${String(this.at)}; ${String(available)} remain in prototype`,
          { offset: this.at, field },
        );
      throw truncatedInput(
        LUA_BYTECODE_FORMAT,
        `Lua chunk ${field} needs ${String(count)} bytes at offset ${String(this.at)}; ${String(available)} remain`,
        {
          offset: this.at,
          field,
          extent: { availableBytes: available, requiredBytes: count },
        },
      );
    }
  }

  byte(field: string): number {
    this.#need(1, field);
    return this.bytes[this.at++]!;
  }

  fixed(width: number, field: string): number {
    const at = this.at;
    if (width === 1) return this.byte(field);
    this.#need(width, field);
    const value =
      width === 4
        ? readUint32At(this.bytes, at, this.little)
        : Number(readUint64At(this.bytes, at, this.little));
    if (!Number.isSafeInteger(value))
      throw malformedInput(
        LUA_BYTECODE_FORMAT,
        `Lua chunk ${field} at offset ${String(at)} does not fit a safe integer`,
        { offset: at, field },
      );
    this.at += width;
    return value;
  }

  int32(field: string): number {
    const at = this.at;
    this.#need(4, field);
    const value = readInt32At(this.bytes, at, this.little);
    this.at += 4;
    return value;
  }

  bytesOf(count: number, field: string): Uint8Array {
    this.#need(count, field);
    const value = this.bytes.subarray(this.at, this.at + count);
    this.at += count;
    return value;
  }

  skip(count: number, field: string): void {
    this.#need(count, field);
    this.at += count;
  }

  varUnsigned(field: string): number {
    let value = 0;
    for (;;) {
      const at = this.at;
      const byte = this.byte(field);
      if (value > Number.MAX_SAFE_INTEGER / 128)
        throw malformedInput(
          LUA_BYTECODE_FORMAT,
          `Lua chunk ${field} at offset ${String(at)} does not fit a safe integer`,
          { offset: at, field },
        );
      value = value * 128 + (byte & 0x7f);
      if ((byte & 0x80) !== 0) return value;
    }
  }

  uleb128(field: string): number {
    let value = 0;
    let shift = 0;
    for (let index = 0; ; index += 1) {
      const at = this.at;
      const byte = this.byte(field);
      if (index === 4 && (byte & 0x80) !== 0)
        throw malformedInput(
          LUA_BYTECODE_FORMAT,
          `LuaJIT chunk ${field} at offset ${String(at)} exceeds 5 bytes`,
          { offset: at, field },
        );
      if (index === 4 && byte > 0x0f)
        throw malformedInput(
          LUA_BYTECODE_FORMAT,
          `LuaJIT chunk ${field} at offset ${String(at)} overflows a 32-bit unsigned integer`,
          { offset: at, field },
        );
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
  }
}

interface HeaderFacts {
  readonly metadata: Omit<
    LuaBytecodeMetadata,
    | "main_upvalues"
    | "opcode_order"
    | "prototype_count"
    | "max_depth"
    | "source"
    | "trailing_bytes"
    | "luajit"
  > & { readonly version: LuaVersion };
  readonly sizeT: number;
  readonly prototypeOffset: number;
}

const dataCheck = (cursor: ChunkCursor): boolean => {
  const found = cursor.bytesOf(LUAC_DATA.length, "LUAC_DATA");
  return LUAC_DATA.every((byte, index) => found[index] === byte);
};

const assertDeclaredSizes = (
  version: LuaVersion,
  sizes: LuaBytecodeSizes,
  integralNumbers: boolean | null,
  offsets: ReadonlyMap<string, number>,
): void => {
  const at = (field: string) => offsets.get(field) ?? 0;
  if (sizes.int !== null && sizes.int !== 4)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `Lua ${version} chunk declares sizeof(int) ${String(sizes.int)}; only 4-byte counts are decoded`,
      { offset: at("int"), field: "sizes.int", undecodedContent: true },
    );
  if (sizes.instruction !== 4)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `Lua ${version} chunk declares sizeof(Instruction) ${String(sizes.instruction)}; only 4-byte instructions are decoded`,
      {
        offset: at("instruction"),
        field: "sizes.instruction",
        undecodedContent: true,
      },
    );
  if (sizes.number !== 8)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `Lua ${version} chunk declares sizeof(lua_Number) ${String(sizes.number)}; only 8-byte numbers are decoded`,
      { offset: at("number"), field: "sizes.number", undecodedContent: true },
    );
  if (sizes.integer !== null && version !== "5.1" && sizes.integer !== 8)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `Lua ${version} chunk declares sizeof(lua_Integer) ${String(sizes.integer)}; only 8-byte integers are decoded`,
      {
        offset: at("integer"),
        field: "sizes.integer",
        undecodedContent: true,
      },
    );
  if (integralNumbers === true)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `Lua ${version} chunk declares integral lua_Number values; only floating-point numbers are decoded`,
      {
        offset: at("integral_numbers"),
        field: "integral_numbers",
        undecodedContent: true,
      },
    );
  if (sizes.size_t !== null && sizes.size_t !== 4 && sizes.size_t !== 8)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `Lua ${version} chunk declares sizeof(size_t) ${String(sizes.size_t)}; only 4- and 8-byte string lengths are decoded`,
      { offset: at("size_t"), field: "sizes.size_t", undecodedContent: true },
    );
};

const parseHeader = (bytes: Uint8Array): HeaderFacts => {
  const start = pucLuaChunkOffset(bytes);
  if (start === null)
    throw unrecognizedInput(
      LUA_BYTECODE_FORMAT,
      "the bytes do not start with the Lua signature",
      { offset: 0, field: "signature" },
    );
  const versionOffset = start + SIGNATURE.length;
  const versionByte = bytes[versionOffset];
  if (versionByte === undefined)
    throw truncatedInput(
      LUA_BYTECODE_FORMAT,
      "Lua chunk version byte is missing",
      {
        offset: versionOffset,
        field: "version",
        extent: {
          availableBytes: bytes.length,
          requiredBytes: versionOffset + 1,
        },
      },
    );
  const version = VERSIONS[versionByte as keyof typeof VERSIONS] as
    | LuaVersion
    | undefined;
  if (version === undefined)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `Lua bytecode version byte ${hex(versionByte)} is not 5.1-5.4`,
      { offset: versionOffset, field: "version" },
    );
  const formatOffset = versionOffset + 1;
  const endiannessOffset = formatOffset + 1;
  const formatByte = bytes[formatOffset];
  if (formatByte === undefined)
    throw truncatedInput(
      LUA_BYTECODE_FORMAT,
      "Lua chunk format byte is missing",
      {
        offset: formatOffset,
        field: "format",
        extent: {
          availableBytes: bytes.length,
          requiredBytes: formatOffset + 1,
        },
      },
    );
  if (formatByte !== 0)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      `Lua chunk format ${hex(formatByte)} is not the official format 0x00`,
      { offset: formatOffset, field: "format" },
    );
  const early = version === "5.1" || version === "5.2";
  const declared = early ? bytes[endiannessOffset] : undefined;
  if (declared === undefined && early)
    throw truncatedInput(
      LUA_BYTECODE_FORMAT,
      "Lua chunk endianness byte is missing",
      {
        offset: endiannessOffset,
        field: "endianness",
        extent: {
          availableBytes: bytes.length,
          requiredBytes: endiannessOffset + 1,
        },
      },
    );
  if (declared !== undefined && declared !== 0 && declared !== 1)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      `Lua chunk endianness byte ${hex(declared)} is not 0 or 1`,
      { offset: endiannessOffset, field: "endianness" },
    );
  const cursor = new ChunkCursor(bytes, declared !== 0);
  cursor.at = early ? endiannessOffset + 1 : formatOffset + 1;

  const sizeOffsets = new Map<string, number>();
  const readSize = (field: keyof LuaBytecodeSizes): number => {
    sizeOffsets.set(field, cursor.at);
    return cursor.byte(`sizes.${field}`);
  };
  const sizes: LuaBytecodeSizes = {
    int: null,
    size_t: null,
    instruction: null,
    integer: null,
    number: null,
  };
  let integralNumbers: boolean | null = null;
  let checks: LuaBytecodeMetadata["checks"] = {
    data: null,
    integer: null,
    number: null,
  };

  if (early) {
    sizes.int = readSize("int");
    sizes.size_t = readSize("size_t");
    sizes.instruction = readSize("instruction");
    sizes.number = readSize("number");
    sizeOffsets.set("integral_numbers", cursor.at);
    const integral = cursor.byte("integral_numbers");
    if (version === "5.1" && integral > 1 && integral !== LNUM_INTEGER_BYTES)
      throw unsupportedInput(
        LUA_BYTECODE_FORMAT,
        `Lua 5.1 chunk byte ${hex(integral)} at offset ${String(cursor.at - 1)} is neither the integral lua_Number flag (0 or 1) nor the ${String(LNUM_INTEGER_BYTES)}-byte lua_Integer width of the LNUM patch`,
        {
          offset: cursor.at - 1,
          field: "integral_numbers",
          undecodedContent: true,
        },
      );
    if (version === "5.1" && integral === LNUM_INTEGER_BYTES) {
      sizes.integer = integral;
      integralNumbers = false;
    } else integralNumbers = integral !== 0;
    if (version === "5.2") checks = { ...checks, data: dataCheck(cursor) };
  } else {
    checks = { ...checks, data: dataCheck(cursor) };
    if (version === "5.3") {
      sizes.int = readSize("int");
      sizes.size_t = readSize("size_t");
    }
    sizes.instruction = readSize("instruction");
    sizes.integer = readSize("integer");
    sizes.number = readSize("number");
  }
  assertDeclaredSizes(version, sizes, integralNumbers, sizeOffsets);

  const dataOffset = early
    ? sizeOffsets.get("integral_numbers")! + 1
    : formatOffset + 1;
  let little = declared !== 0;
  if (!early) {
    const at = cursor.at;
    cursor.skip(8, "LUAC_INT");
    if (readUint64At(bytes, at, true) === LUAC_INT) little = true;
    else if (readUint64At(bytes, at, false) === LUAC_INT) little = false;
    else
      throw malformedInput(
        LUA_BYTECODE_FORMAT,
        `Lua chunk LUAC_INT at offset ${String(at)} is not ${String(LUAC_INT)} in either byte order`,
        { offset: at, field: "LUAC_INT" },
      );
    const numAt = cursor.at;
    cursor.skip(8, "LUAC_NUM");
    checks = {
      ...checks,
      integer: true,
      number: readUint64At(bytes, numAt, little) === LUAC_NUM_BITS,
    };
  }
  const prototypeOffset = cursor.at;

  const sizeT = sizes.size_t ?? 8;
  if (checks.data === false)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      "Lua chunk LUAC_DATA does not match the six conversion-check bytes",
      { offset: dataOffset, field: "LUAC_DATA" },
    );

  return {
    metadata: {
      kind: "lua-bytecode",
      version,
      version_byte: versionByte,
      format_byte: formatByte,
      endianness: little ? "little" : "big",
      ...(start === 0 ? {} : { chunk_offset: start }),
      header_bytes: prototypeOffset - start,
      sizes,
      checks,
      integral_numbers: integralNumbers,
    },
    sizeT,
    prototypeOffset,
  };
};

interface ParseContext {
  readonly cursor: ChunkCursor;
  readonly version: LuaVersion;
  readonly sizeT: number;
  readonly lnum: boolean;
  readonly opcodeOrders: Set<KnownOpcodeOrder>;
  readonly regions: (LuaBytecodeRegion | undefined)[];
  readonly pathBudget: Budget;
  readonly limitations: string[];
}

const recordLimitationTo = (limitations: string[], message: string): void => {
  if (limitations.length < MAX_RETAINED_LIMITATIONS) {
    limitations.push(message);
    return;
  }
  if (limitations.length === MAX_RETAINED_LIMITATIONS)
    limitations.push(
      `Further Lua chunk limitations are not listed after the first ${String(MAX_RETAINED_LIMITATIONS)}.`,
    );
};

const recordLimitation = (context: ParseContext, message: string): void => {
  recordLimitationTo(context.limitations, message);
};

const readCount = (context: ParseContext, field: string): number => {
  const at = context.cursor.at;
  const value =
    context.version === "5.4"
      ? context.cursor.varUnsigned(field)
      : context.cursor.int32(field);
  if (value < 0)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      `Lua chunk ${field} is negative (${String(value)}) at offset ${String(at)}`,
      { offset: at, field },
    );
  return value;
};

const readLineNumber = (context: ParseContext, field: string): number => {
  const at = context.cursor.at;
  const value =
    context.version === "5.4"
      ? context.cursor.varUnsigned(field)
      : context.cursor.int32(field);
  if (value < 0 || value > MAX_LINE_NUMBER)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      `Lua chunk ${field} ${String(value)} at offset ${String(at)} is outside 0 to ${String(MAX_LINE_NUMBER)}`,
      { offset: at, field },
    );
  return value;
};

const readStringSize = (context: ParseContext, field: string): number => {
  const { cursor } = context;
  if (context.version === "5.4") return cursor.varUnsigned(`${field}.size`);
  if (context.version === "5.3") {
    const short = cursor.byte(`${field}.size`);
    return short === 0xff
      ? cursor.fixed(context.sizeT, `${field}.size`)
      : short;
  }
  return cursor.fixed(context.sizeT, `${field}.size`);
};

const storedStringBytes = (context: ParseContext, length: number): number =>
  context.version === "5.1" || context.version === "5.2" ? length + 1 : length;

const skipString = (context: ParseContext, field: string): void => {
  const size = readStringSize(context, field);
  if (size === 0) return;
  context.cursor.skip(storedStringBytes(context, size - 1), field);
};

interface DeclaredText {
  readonly declared: boolean;
  readonly text: string | null;
}

const decodeBoundedText = (
  limitations: string[],
  field: string,
  start: number,
  bytes: Uint8Array,
): string | null => {
  if (bytes.length > MAX_SOURCE_BYTES) {
    recordLimitationTo(
      limitations,
      `Lua chunk ${field} at offset ${String(start)} is ${String(bytes.length)} bytes, longer than the ${String(MAX_SOURCE_BYTES)}-byte text allowance; its length is reported instead of its text.`,
    );
    return null;
  }
  const text = decodeUtf8PreservingBomOrNull(bytes);
  if (text === null) {
    recordLimitationTo(
      limitations,
      `Lua chunk ${field} at offset ${String(start)} is not valid UTF-8; its ${String(bytes.length)} bytes are reported by length only.`,
    );
    return null;
  }
  return text;
};

const readString = (context: ParseContext, field: string): DeclaredText => {
  const { cursor } = context;
  const size = readStringSize(context, field);
  if (size === 0) return { declared: false, text: null };
  const length = size - 1;
  const start = cursor.at;
  const bytes = cursor
    .bytesOf(storedStringBytes(context, length), field)
    .subarray(0, length);
  return {
    declared: true,
    text: decodeBoundedText(context.limitations, field, start, bytes),
  };
};

const constantPayload = (
  context: ParseContext,
  tag: number,
  field: string,
): "none" | "string" => {
  const { version } = context;
  if (version === "5.1" || version === "5.2") {
    if (tag === 0) return "none";
    if (tag === 1) {
      context.cursor.skip(1, `${field}.boolean`);
      return "none";
    }
    if (tag === 3) {
      context.cursor.skip(8, `${field}.number`);
      return "none";
    }
    if (tag === 4) return "string";
    if (context.lnum && tag === LNUM_INTEGER_TAG) {
      context.cursor.skip(LNUM_INTEGER_BYTES, `${field}.integer`);
      return "none";
    }
  } else if (version === "5.3") {
    if (tag === 0) return "none";
    if (tag === 1) {
      context.cursor.skip(1, `${field}.boolean`);
      return "none";
    }
    if (tag === 3) {
      context.cursor.skip(8, `${field}.float`);
      return "none";
    }
    if (tag === 0x13) {
      context.cursor.skip(8, `${field}.integer`);
      return "none";
    }
    if (tag === 4 || tag === 0x14) return "string";
  } else {
    if (tag === 0 || tag === 1 || tag === 17) return "none";
    if (tag === 3 || tag === 19) {
      context.cursor.skip(8, `${field}.number`);
      return "none";
    }
    if (tag === 4 || tag === 20) return "string";
  }
  throw malformedInput(
    LUA_BYTECODE_FORMAT,
    `Lua ${version} constant tag ${hex(tag)} at offset ${String(context.cursor.at - 1)} is not a constant type this version writes`,
    { offset: context.cursor.at - 1, field },
  );
};

const pathFailure = (required: number) =>
  decodeLimit(
    LUA_BYTECODE_FORMAT,
    `Lua chunk prototype paths exceed the ${String(LUA_BYTECODE_MAX_PATH_BYTES)}-byte allowance.`,
    {
      name: LUA_BYTECODE_PATH_BYTES_LIMIT,
      maximum: LUA_BYTECODE_MAX_PATH_BYTES,
      required,
    },
    { field: "prototypes" },
  );

const fitsOpcodeOrder = (
  code: Uint8Array,
  little: boolean,
  order: KnownOpcodeOrder,
  declared: {
    readonly maxStack: number;
    readonly constants: number;
    readonly children: number;
  },
): boolean => {
  const opcodes = LUA_51_OPCODE_ORDERS[order];
  const last = code.length / 4 - 1;
  if (
    last < 0 ||
    readUint32At(code, last * 4, little) !==
      FINAL_RETURN_OPERANDS + opcodes.return
  )
    return false;
  for (let pc = 0; pc <= last; pc += 1) {
    const word = readUint32At(code, pc * 4, little);
    const opcode = word & 0x3f;
    const operand = word >>> 14;
    if (opcode >= LUA_51_OPCODES) return false;
    if (((word >>> 6) & 0xff) >= declared.maxStack) return false;
    if (
      opcodes.constant.some((candidate) => candidate === opcode) &&
      operand >= declared.constants
    )
      return false;
    if (opcode === opcodes.closure && operand >= declared.children)
      return false;
    if (opcodes.jump.some((candidate) => candidate === opcode)) {
      const target = pc + 1 + operand - 0x1ffff;
      if (target < 0 || target > last) return false;
    }
    if (opcode === opcodes.setList && (operand & 0x1ff) === 0) {
      pc += 1;
      if (pc >= last) return false;
    }
  }
  return true;
};

const parsePrototype = (
  context: ParseContext,
  parent: number | null,
  depth: number,
  inheritedSource: string | null,
): number => {
  const { cursor, version } = context;
  const index = context.regions.length;
  if (index >= LUA_BYTECODE_MAX_PROTOTYPES)
    throw decodeLimit(
      LUA_BYTECODE_FORMAT,
      `Lua chunk declares more than the ${String(LUA_BYTECODE_MAX_PROTOTYPES)}-prototype allowance.`,
      {
        name: LUA_BYTECODE_PROTOTYPE_LIMIT,
        maximum: LUA_BYTECODE_MAX_PROTOTYPES,
        required: index + 1,
      },
      { field: "prototypes" },
    );
  if (depth > LUA_BYTECODE_MAX_DEPTH)
    throw decodeLimit(
      LUA_BYTECODE_FORMAT,
      `Lua chunk nests prototypes deeper than the ${String(LUA_BYTECODE_MAX_DEPTH)}-level allowance.`,
      {
        name: LUA_BYTECODE_DEPTH_LIMIT,
        maximum: LUA_BYTECODE_MAX_DEPTH,
        required: depth,
      },
      { field: "prototypes" },
    );
  const path = `prototypes/${String(index).padStart(4, "0")}/code.bin`;
  context.pathBudget.charge(path.length, () =>
    pathFailure(context.pathBudget.used + path.length),
  );
  context.regions.push(undefined);

  let source: string | null = inheritedSource;
  if (version === "5.1" || version === "5.3" || version === "5.4") {
    const declared = readString(context, "source");
    if (declared.declared) source = declared.text;
  }

  const linedefined = readLineNumber(context, "linedefined");
  const lastlinedefined = readLineNumber(context, "lastlinedefined");
  let upvalues = 0;
  if (version === "5.1") upvalues = cursor.byte("upvalues");
  const parameters = cursor.byte("parameters");
  const isVararg = cursor.byte("is_vararg") !== 0;
  const maxStack = cursor.byte("max_stack");

  const instructions = readCount(context, "code.count");
  const codeOffset = cursor.at;
  const code = cursor.bytesOf(instructions * 4, "code");
  const constants = readCount(context, "constants.count");
  for (let constant = 0; constant < constants; constant += 1) {
    const tag = cursor.byte("constants.tag");
    if (constantPayload(context, tag, "constants") === "string")
      skipString(context, "constants.string");
  }
  if (version === "5.3" || version === "5.4") {
    upvalues = readCount(context, "upvalues.count");
    const descriptor = version === "5.4" ? 3 : 2;
    cursor.skip(upvalues * descriptor, "upvalues");
  }
  const children = readCount(context, "prototypes.count");
  for (let child = 0; child < children; child += 1)
    parsePrototype(context, index, depth + 1, source);
  if (version === "5.2") {
    upvalues = readCount(context, "upvalues.count");
    cursor.skip(upvalues * 2, "upvalues");
  }

  if (version === "5.2") {
    const debugSource = readString(context, "source");
    if (debugSource.declared) source = debugSource.text;
  }
  const lineCount = readCount(context, "line_info.count");
  cursor.skip(lineCount * (version === "5.4" ? 1 : 4), "line_info");
  if (version === "5.4") {
    const absolute = readCount(context, "abs_line_info.count");
    for (let entry = 0; entry < absolute; entry += 1) {
      cursor.varUnsigned("abs_line_info.pc");
      cursor.varUnsigned("abs_line_info.line");
    }
  }
  const locals = readCount(context, "locals.count");
  for (let local = 0; local < locals; local += 1) {
    skipString(context, "locals.name");
    readCount(context, "locals.start");
    readCount(context, "locals.end");
  }
  let upvalueNames = readCount(context, "upvalue_names.count");
  if (version === "5.4" && upvalueNames !== 0) upvalueNames = upvalues;
  for (let name = 0; name < upvalueNames; name += 1)
    skipString(context, "upvalue_names.name");

  for (const order of context.opcodeOrders)
    if (
      !fitsOpcodeOrder(code, cursor.little, order, {
        maxStack,
        constants,
        children,
      })
    )
      context.opcodeOrders.delete(order);

  context.regions[index] = {
    path,
    offset: codeOffset,
    length: instructions * 4,
    metadata: {
      kind: "lua-bytecode-entry",
      prototype: index,
      parent,
      depth,
      source,
      linedefined,
      lastlinedefined,
      parameters,
      is_vararg: isVararg,
      max_stack: maxStack,
      instructions,
      code: { offset: codeOffset, length: instructions * 4 },
      constants,
      upvalues,
      children,
      line_info: lineCount > 0,
    },
  };
  return index;
};

const parseLuaJitBytecode = (bytes: Uint8Array): LuaBytecodeLayout => {
  const versionOffset = LUAJIT_SIGNATURE.length;
  const versionByte = bytes[versionOffset];
  if (versionByte === undefined)
    throw truncatedInput(
      LUA_BYTECODE_FORMAT,
      "LuaJIT chunk version byte is missing",
      {
        offset: versionOffset,
        field: "version",
        extent: {
          availableBytes: bytes.length,
          requiredBytes: versionOffset + 1,
        },
      },
    );
  const version = LUAJIT_VERSIONS[
    versionByte as keyof typeof LUAJIT_VERSIONS
  ] as LuaJitVersion | undefined;
  if (version === undefined)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `LuaJIT bytecode version byte ${hex(versionByte)} is not 0x01 (2.0) or 0x02 (2.1)`,
      { offset: versionOffset, field: "version" },
    );
  const cursor = new ChunkCursor(bytes, true);
  cursor.at = versionOffset + 1;
  const flagsOffset = cursor.at;
  const flags = cursor.uleb128("luajit.flags");
  const knownFlags =
    version === "luajit-2.0" ? LUAJIT_F_KNOWN_20 : LUAJIT_F_KNOWN_21;
  if ((flags & ~knownFlags) !== 0)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `LuaJIT ${version} chunk declares unsupported flag bits ${hex(flags & ~knownFlags)} at offset ${String(flagsOffset)}`,
      { offset: flagsOffset, field: "luajit.flags" },
    );
  const bigEndian = (flags & LUAJIT_F_BE) !== 0;
  const stripped = (flags & LUAJIT_F_STRIP) !== 0;
  const ffi = (flags & LUAJIT_F_FFI) !== 0;
  const fr2 = (flags & LUAJIT_F_FR2) !== 0;
  const limitations: string[] = [];
  let source: string | null = null;
  if (!stripped) {
    const sourceLength = cursor.uleb128("source.size");
    const start = cursor.at;
    const sourceBytes = cursor.bytesOf(sourceLength, "source");
    source = decodeBoundedText(limitations, "source", start, sourceBytes);
  }
  const headerBytes = cursor.at;
  const regions: LuaBytecodeRegion[] = [];
  const pathBudget = new Budget(LUA_BYTECODE_MAX_PATH_BYTES);
  for (;;) {
    const protoSize = cursor.uleb128("prototype.size");
    if (protoSize === 0) break;
    const index = regions.length;
    if (index >= LUA_BYTECODE_MAX_PROTOTYPES)
      throw decodeLimit(
        LUA_BYTECODE_FORMAT,
        `Lua chunk declares more than the ${String(LUA_BYTECODE_MAX_PROTOTYPES)}-prototype allowance.`,
        {
          name: LUA_BYTECODE_PROTOTYPE_LIMIT,
          maximum: LUA_BYTECODE_MAX_PROTOTYPES,
          required: index + 1,
        },
        { field: "prototypes" },
      );
    const path = `prototypes/${String(index).padStart(4, "0")}/code.bin`;
    pathBudget.charge(path.length, () =>
      pathFailure(pathBudget.used + path.length),
    );
    const protoStart = cursor.at;
    const remaining = Math.max(bytes.length - protoStart, 0);
    if (remaining < protoSize)
      throw truncatedInput(
        LUA_BYTECODE_FORMAT,
        `LuaJIT chunk prototype needs ${String(protoSize)} bytes at offset ${String(protoStart)}; ${String(remaining)} remain`,
        {
          offset: protoStart,
          field: "prototype",
          extent: { availableBytes: remaining, requiredBytes: protoSize },
        },
      );
    const protoEnd = protoStart + protoSize;
    const protoCursor = new ChunkCursor(bytes, !bigEndian, protoEnd);
    protoCursor.at = protoStart;
    const protoFlags = protoCursor.byte("prototype.flags");
    const parameters = protoCursor.byte("parameters");
    const framesize = protoCursor.byte("framesize");
    const upvalues = protoCursor.byte("upvalues");
    const sizekgc = protoCursor.uleb128("sizekgc");
    const sizekn = protoCursor.uleb128("sizekn");
    const sizebc = protoCursor.uleb128("code.count");
    let sizedbg: number | null = null;
    let firstline: number | null = null;
    let numline: number | null = null;
    if (!stripped) {
      sizedbg = protoCursor.uleb128("sizedbg");
      if (sizedbg > 0) {
        firstline = protoCursor.uleb128("firstline");
        numline = protoCursor.uleb128("numline");
      }
    }
    const linedefined = firstline ?? 0;
    const lastlinedefined =
      firstline !== null && numline !== null ? firstline + numline : 0;
    if (lastlinedefined > MAX_LINE_NUMBER)
      throw malformedInput(
        LUA_BYTECODE_FORMAT,
        `LuaJIT chunk lastlinedefined ${String(lastlinedefined)} at offset ${String(protoStart)} exceeds ${String(MAX_LINE_NUMBER)}`,
        { offset: protoStart, field: "lastlinedefined" },
      );
    const codeOffset = protoCursor.at;
    const codeLength = sizebc * 4;
    protoCursor.skip(codeLength, "code");
    const uvLength = upvalues * 2;
    protoCursor.skip(uvLength, "upvalues");
    const constantsOffset = protoCursor.at;
    const availableAfterUv = protoEnd - constantsOffset;
    const minConstantBytes = sizekgc + sizekn;
    if (minConstantBytes > availableAfterUv)
      throw malformedInput(
        LUA_BYTECODE_FORMAT,
        `LuaJIT chunk declares ${String(minConstantBytes)} constant(s) at offset ${String(constantsOffset)}, exceeding ${String(availableAfterUv)} byte(s) remaining in prototype`,
        { offset: constantsOffset, field: "constants" },
      );
    if (sizedbg !== null && sizedbg > availableAfterUv - minConstantBytes)
      throw malformedInput(
        LUA_BYTECODE_FORMAT,
        `LuaJIT chunk sizedbg ${String(sizedbg)} at offset ${String(protoStart)} exceeds ${String(availableAfterUv - minConstantBytes)} bytes remaining after constants in prototype`,
        { offset: protoStart, field: "sizedbg" },
      );
    cursor.at = protoEnd;
    regions.push({
      path,
      offset: codeOffset,
      length: codeLength,
      metadata: {
        kind: "lua-bytecode-entry",
        prototype: index,
        parent: null,
        depth: null,
        source,
        linedefined,
        lastlinedefined,
        parameters,
        is_vararg: (protoFlags & LUAJIT_PROTO_VARARG) !== 0,
        max_stack: framesize,
        instructions: sizebc,
        code: { offset: codeOffset, length: codeLength },
        constants: sizekgc + sizekn,
        upvalues,
        children: null,
        line_info: sizedbg !== null && sizedbg > 0,
        luajit: {
          flags: protoFlags,
          framesize,
          sizekgc,
          sizekn,
          sizedbg,
          firstline,
          numline,
        },
      },
    });
  }
  if (regions.length === 0)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      "LuaJIT chunk ended with 0x00 sentinel before any prototype",
      { offset: headerBytes, field: "prototype" },
    );
  const trailing = bytes.length - cursor.at;
  if (trailing > 0)
    recordLimitationTo(
      limitations,
      `LuaJIT chunk has ${String(trailing)} byte(s) after the end sentinel at offset ${String(cursor.at)}; they are not decoded.`,
    );
  return {
    metadata: {
      kind: "lua-bytecode",
      version,
      version_byte: versionByte,
      format_byte: null,
      endianness: bigEndian ? "big" : "little",
      header_bytes: headerBytes,
      sizes: {
        int: null,
        size_t: null,
        instruction: 4,
        integer: null,
        number: null,
      },
      checks: {
        data: null,
        integer: null,
        number: null,
      },
      integral_numbers: null,
      main_upvalues: null,
      prototype_count: regions.length,
      max_depth: null,
      source,
      trailing_bytes: trailing,
      luajit: {
        flags,
        big_endian: bigEndian,
        stripped,
        ffi,
        fr2,
      },
    },
    regions,
    limitations,
    complete: limitations.length === 0,
  };
};

export const parseLuaBytecode = (bytes: Uint8Array): LuaBytecodeLayout => {
  if (bytes.length > LUA_BYTECODE_MAX_BYTES)
    throw decodeLimit(
      LUA_BYTECODE_FORMAT,
      `Lua chunk is ${String(bytes.length)} bytes, exceeding the fixed ${String(LUA_BYTECODE_MAX_BYTES)}-byte ceiling.`,
      {
        name: LUA_BYTECODE_FILE_BYTES_LIMIT,
        maximum: LUA_BYTECODE_MAX_BYTES,
        required: bytes.length,
      },
      { field: "header" },
    );
  if (hasLuaJitHeader(bytes)) return parseLuaJitBytecode(bytes);
  const header = parseHeader(bytes);
  const lnum =
    header.metadata.version === "5.1" && header.metadata.sizes.integer !== null;
  const context: ParseContext = {
    cursor: new ChunkCursor(bytes, header.metadata.endianness === "little"),
    version: header.metadata.version,
    sizeT: header.sizeT,
    lnum,
    opcodeOrders: new Set(
      lnum ? (["standard", "tp-link-archer"] as const) : [],
    ),
    regions: [],
    pathBudget: new Budget(LUA_BYTECODE_MAX_PATH_BYTES),
    limitations: [],
  };
  context.cursor.at = header.prototypeOffset;
  const mainUpvalues =
    context.version === "5.3" || context.version === "5.4"
      ? context.cursor.byte("main_upvalues")
      : null;
  const main = parsePrototype(context, null, 0, null);
  const mainPrototype = context.regions[main]!.metadata;
  if (mainUpvalues !== null && mainUpvalues !== mainPrototype.upvalues)
    recordLimitation(
      context,
      `Lua main closure declares ${String(mainUpvalues)} upvalue(s) but the main prototype declares ${String(mainPrototype.upvalues)}.`,
    );
  const trailing = bytes.length - context.cursor.at;
  if (trailing > 0)
    recordLimitation(
      context,
      `Lua chunk has ${String(trailing)} byte(s) after the main prototype at offset ${String(context.cursor.at)}; they are not decoded.`,
    );
  const regions = context.regions.map((region) => {
    if (region === undefined)
      throw new Error("Lua prototype slot was not filled");
    return region;
  });
  let maxDepth = 0;
  for (const {
    metadata: { depth },
  } of regions) {
    if (depth !== null) maxDepth = Math.max(maxDepth, depth);
  }
  return {
    metadata: {
      ...header.metadata,
      main_upvalues: mainUpvalues,
      ...(context.lnum
        ? { opcode_order: [...context.opcodeOrders][0] ?? "unknown" }
        : {}),
      prototype_count: regions.length,
      max_depth: maxDepth,
      source: mainPrototype.source,
      trailing_bytes: trailing,
    },
    regions,
    limitations: context.limitations,
    complete: context.limitations.length === 0,
  };
};
