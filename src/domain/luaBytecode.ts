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

/**
 * Lua precompiled chunks (`.luac`), as written by the reference `luac` for
 * Lua 5.1, 5.2, 5.3 and 5.4. The layout is the one in each version's
 * `lundump.c`: a signature and version byte, a header whose fields and sizes
 * differ per version, then one function prototype tree. This module is the
 * only place that interprets those bytes.
 */

export const LUA_BYTECODE_FORMAT = "lua-bytecode";

/** `\x1bLua`, the signature every reference implementation writes. */
const SIGNATURE = [0x1b, 0x4c, 0x75, 0x61] as const;
export const LUA_BYTECODE_RECOGNITION_BYTES = 5;
/** LUAC_DATA, the six-byte conversion check Lua 5.2 and later write. */
const LUAC_DATA = [0x19, 0x93, 0x0d, 0x0a, 0x1a, 0x0a] as const;
/** LUAC_INT and LUAC_NUM: the two conversion checks for integer and float. */
const LUAC_INT = 0x5678n;
const LUAC_NUM_BITS = 0x4077_2800_0000_0000n; // 370.5 as an IEEE 754 double

/**
 * A chunk is one unit: its prototype tree cannot be addressed without
 * walking it from the first byte. This ceiling bounds that single read.
 */
export const LUA_BYTECODE_MAX_BYTES = 32 * 1024 * 1024;
export const LUA_BYTECODE_FILE_BYTES_LIMIT = "lua_bytecode.file_bytes";
/** One prototype per function definition; the ceiling stops a hostile tree. */
export const LUA_BYTECODE_MAX_PROTOTYPES = 65_536;
export const LUA_BYTECODE_PROTOTYPE_LIMIT = "lua_bytecode.prototypes";
export const LUA_BYTECODE_MAX_DEPTH = 64;
export const LUA_BYTECODE_DEPTH_LIMIT = "lua_bytecode.depth";
export const LUA_BYTECODE_MAX_PATH_BYTES = 8 * 1024 * 1024;
export const LUA_BYTECODE_PATH_BYTES_LIMIT = "lua_bytecode.path_bytes";
/** Longest source name retained as text; longer ones keep their byte length. */
const MAX_SOURCE_BYTES = 512;
/** Most limitation lines one chunk retains, so a crafted chunk cannot fill memory. */
const MAX_RETAINED_LIMITATIONS = 16;
/** Largest line number the entry metadata schema (`uint32`) can carry. */
const MAX_LINE_NUMBER = 0xffff_ffff;

const VERSIONS = {
  0x51: "5.1",
  0x52: "5.2",
  0x53: "5.3",
  0x54: "5.4",
} as const;

export type LuaVersion = (typeof VERSIONS)[keyof typeof VERSIONS];

/** Whether the bytes start with the Lua signature. */
export const hasLuaBytecodeHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= LUA_BYTECODE_RECOGNITION_BYTES &&
  SIGNATURE.every((byte, index) => prefix[index] === byte);

const sizesSchema = z.strictObject({
  /** `sizeof(int)`, the width of counts and line numbers before 5.4. */
  int: uint8.nullable(),
  /** `sizeof(size_t)`, the width of a 5.1-5.3 string length. */
  size_t: uint8.nullable(),
  /** `sizeof(Instruction)`: four bytes in every version. */
  instruction: uint8.nullable(),
  /** `sizeof(lua_Integer)`; 5.3 and 5.4 only. */
  integer: uint8.nullable(),
  /** `sizeof(lua_Number)`. */
  number: uint8.nullable(),
});
export type LuaBytecodeSizes = z.infer<typeof sizesSchema>;

const checksSchema = z.strictObject({
  /** LUAC_DATA matched; null when the version writes none. */
  data: z.boolean().nullable(),
  /** LUAC_INT matched; null when the version writes none. */
  integer: z.boolean().nullable(),
  /** LUAC_NUM matched; null when the version writes none. */
  number: z.boolean().nullable(),
});

/** Header facts as declared, plus the conversion checks the version writes. */
export const luaBytecodeMetadataSchema = z.strictObject({
  kind: z.literal("lua-bytecode"),
  version: z.enum(["5.1", "5.2", "5.3", "5.4"]),
  version_byte: uint8,
  format_byte: uint8,
  endianness: z.enum(["little", "big"]),
  header_bytes: offset,
  sizes: sizesSchema,
  checks: checksSchema,
  /** The `is lua_Number integral?` flag; only 5.1 and 5.2 write it. */
  integral_numbers: z.boolean().nullable(),
  /** Declared upvalue count of the main chunk; only 5.3 and 5.4 write it. */
  main_upvalues: uint8.nullable(),
  prototype_count: offset,
  max_depth: offset,
  /** Source name of the main chunk, when the chunk carries one. */
  source: z.string().nullable(),
  /** Bytes after the main chunk that the parser did not consume. */
  trailing_bytes: offset,
});
export type LuaBytecodeMetadata = z.infer<typeof luaBytecodeMetadataSchema>;

/** One function prototype: the counts it declares and where its code lies. */
export const luaBytecodeEntryMetadataSchema = z.strictObject({
  kind: z.literal("lua-bytecode-entry"),
  /** Depth-first index; the main chunk is 0. */
  prototype: offset,
  parent: offset.nullable(),
  depth: offset,
  source: z.string().nullable(),
  linedefined: uint32,
  lastlinedefined: uint32,
  parameters: uint8,
  is_vararg: z.boolean(),
  max_stack: uint8,
  /** Declared code length in instructions, and the range those bytes occupy. */
  instructions: offset,
  code: z.strictObject({ offset, length: offset }),
  constants: offset,
  upvalues: offset,
  children: offset,
  /** Whether the chunk kept a line-info table for this prototype. */
  line_info: z.boolean(),
});
export type LuaBytecodeEntryMetadata = z.infer<
  typeof luaBytecodeEntryMetadataSchema
>;

/** One listed byte range: a prototype's instruction array. */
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
  /** False once a limitation is recorded. */
  readonly complete: boolean;
}

const hex = (value: number): string => `0x${byteToHex(value)}`;

class ChunkCursor {
  at = 0;

  constructor(
    private readonly bytes: Uint8Array,
    readonly little: boolean,
  ) {}

  #need(count: number, field: string): void {
    const available = Math.max(this.bytes.length - this.at, 0);
    if (available < count)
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

  byte(field: string): number {
    this.#need(1, field);
    return this.bytes[this.at++]!;
  }

  /** Read an unsigned fixed-width integer in the chunk's byte order. */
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

  /** The 5.4 unsigned integer: seven bits per byte, the last one marked 0x80. */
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
}

interface HeaderFacts {
  readonly metadata: Omit<
    LuaBytecodeMetadata,
    | "main_upvalues"
    | "prototype_count"
    | "max_depth"
    | "source"
    | "trailing_bytes"
  >;
  readonly sizeT: number;
}

const dataCheck = (cursor: ChunkCursor): boolean => {
  const found = cursor.bytesOf(LUAC_DATA.length, "LUAC_DATA");
  return LUAC_DATA.every((byte, index) => found[index] === byte);
};

/**
 * Refuse a declared width this decoder does not honour. The widths decide how
 * long the LUAC_INT and LUAC_NUM conversion checks are, so they are settled
 * before those checks are read: a 32-bit build writes four-byte checks, and
 * reading eight bytes of them would call a valid chunk malformed.
 */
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
  if (sizes.integer !== null && sizes.integer !== 8)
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

/** Read the version-specific header and establish the chunk's byte order. */
const parseHeader = (bytes: Uint8Array): HeaderFacts => {
  if (!hasLuaBytecodeHeader(bytes))
    throw unrecognizedInput(
      LUA_BYTECODE_FORMAT,
      "the bytes do not start with the Lua signature",
      { offset: 0, field: "signature" },
    );
  const versionByte = bytes[4]!;
  const version = VERSIONS[versionByte as keyof typeof VERSIONS] as
    | LuaVersion
    | undefined;
  if (version === undefined)
    throw unsupportedInput(
      LUA_BYTECODE_FORMAT,
      `Lua bytecode version byte ${hex(versionByte)} is not 5.1-5.4`,
      { offset: 4, field: "version" },
    );
  const formatByte = bytes[5];
  if (formatByte === undefined)
    throw truncatedInput(
      LUA_BYTECODE_FORMAT,
      "Lua chunk format byte is missing",
      {
        offset: 5,
        field: "format",
        extent: { availableBytes: bytes.length, requiredBytes: 6 },
      },
    );
  if (formatByte !== 0)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      `Lua chunk format ${hex(formatByte)} is not the official format 0x00`,
      { offset: 5, field: "format" },
    );
  // 5.1 and 5.2 declare byte order outright; 5.3 and 5.4 leave it to the
  // integer conversion check below.
  const early = version === "5.1" || version === "5.2";
  const declared = early ? bytes[6] : undefined;
  if (early && declared !== 0 && declared !== 1)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      `Lua chunk endianness byte ${declared === undefined ? "is missing" : hex(declared)} is not 0 or 1`,
      { offset: 6, field: "endianness" },
    );
  const cursor = new ChunkCursor(bytes, declared !== 0);
  cursor.at = early ? 7 : 6;

  // Where each declared size sits, so a refusal names the header byte it read.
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
    integralNumbers = cursor.byte("integral_numbers") !== 0;
    if (version === "5.2") checks = { ...checks, data: dataCheck(cursor) };
  } else {
    checks = { ...checks, data: dataCheck(cursor) };
    if (version === "5.3") {
      sizes.int = readSize("int");
      sizes.size_t = readSize("size_t");
    }
    // 5.4 drops the int and size_t sizes: counts are varints and a string
    // length is a varint too.
    sizes.instruction = readSize("instruction");
    sizes.integer = readSize("integer");
    sizes.number = readSize("number");
  }
  assertDeclaredSizes(version, sizes, integralNumbers, sizeOffsets);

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
  const headerBytes = cursor.at;
  const resolved = new ChunkCursor(bytes, little);
  resolved.at = headerBytes;

  const sizeT = sizes.size_t ?? 8;
  if (checks.data === false)
    throw malformedInput(
      LUA_BYTECODE_FORMAT,
      "Lua chunk LUAC_DATA does not match the six conversion-check bytes",
      { offset: early ? 12 : 6, field: "LUAC_DATA" },
    );

  return {
    metadata: {
      kind: "lua-bytecode",
      version,
      version_byte: versionByte,
      format_byte: formatByte,
      endianness: little ? "little" : "big",
      header_bytes: headerBytes,
      sizes,
      checks,
      integral_numbers: integralNumbers,
    },
    sizeT,
  };
};

interface ParseContext {
  readonly cursor: ChunkCursor;
  readonly version: LuaVersion;
  readonly sizeT: number;
  readonly regions: (LuaBytecodeRegion | undefined)[];
  readonly pathBudget: Budget;
  readonly limitations: string[];
}

/**
 * Record one coverage limitation. A crafted chunk can declare far more
 * unreadable strings than a report can carry, so the list is bounded and its
 * last line says that the rest were dropped.
 */
const recordLimitation = (context: ParseContext, message: string): void => {
  if (context.limitations.length < MAX_RETAINED_LIMITATIONS) {
    context.limitations.push(message);
    return;
  }
  if (context.limitations.length === MAX_RETAINED_LIMITATIONS)
    context.limitations.push(
      `Further Lua chunk limitations are not listed after the first ${String(MAX_RETAINED_LIMITATIONS)}.`,
    );
};

/** Read a count: a 5.4 varint, or a 4-byte int in the chunk's byte order. */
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

/**
 * Read a declared line number. The report carries it as an unsigned 32-bit
 * value, so a negative 5.1-5.3 integer or a 5.4 varint past that range is a
 * malformed chunk rather than a value to pass on.
 */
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

/** Read a string's declared size: a 5.4 varint or a fixed-width integer. */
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

/**
 * Bytes one declared string occupies: 5.1 and 5.2 write the trailing NUL, 5.3
 * and 5.4 declare the text length plus one and write only the text.
 */
const storedStringBytes = (context: ParseContext, length: number): number =>
  context.version === "5.1" || context.version === "5.2" ? length + 1 : length;

/** Skip a string's bytes without decoding them; nothing reads its text. */
const skipString = (context: ParseContext, field: string): void => {
  const size = readStringSize(context, field);
  if (size === 0) return;
  context.cursor.skip(storedStringBytes(context, size - 1), field);
};

/** A string the chunk declares, and the text the reader retained from it. */
interface DeclaredText {
  /** Whether the chunk wrote a length other than zero. */
  readonly declared: boolean;
  /** The retained text; null when the declared text was not retained. */
  readonly text: string | null;
}

/** Read a string and return the text retained from it, if it declares one. */
const readString = (context: ParseContext, field: string): DeclaredText => {
  const { cursor } = context;
  const size = readStringSize(context, field);
  if (size === 0) return { declared: false, text: null };
  const length = size - 1;
  const start = cursor.at;
  const bytes = cursor
    .bytesOf(storedStringBytes(context, length), field)
    .subarray(0, length);
  if (length > MAX_SOURCE_BYTES) {
    recordLimitation(
      context,
      `Lua chunk ${field} at offset ${String(start)} is ${String(length)} bytes, longer than the ${String(MAX_SOURCE_BYTES)}-byte text allowance; its length is reported instead of its text.`,
    );
    return { declared: true, text: null };
  }
  const text = decodeUtf8PreservingBomOrNull(bytes);
  if (text === null) {
    recordLimitation(
      context,
      `Lua chunk ${field} at offset ${String(start)} is not valid UTF-8; its ${String(length)} bytes are reported by length only.`,
    );
    return { declared: true, text: null };
  }
  return { declared: true, text };
};

/** Constant tags, per version; each tag decides how many bytes follow. */
const constantPayload = (
  context: ParseContext,
  tag: number,
  field: string,
): "none" | "string" => {
  const { version } = context;
  if (version === "5.1" || version === "5.2") {
    if (tag === 0) return "none"; // nil
    if (tag === 1) {
      context.cursor.skip(1, `${field}.boolean`);
      return "none";
    }
    if (tag === 3) {
      context.cursor.skip(8, `${field}.number`);
      return "none";
    }
    if (tag === 4) return "string";
  } else if (version === "5.3") {
    if (tag === 0) return "none"; // nil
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
    if (tag === 0 || tag === 1 || tag === 17) return "none"; // nil, false, true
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

/**
 * Read one function prototype and, depth-first, the prototypes it nests.
 * Returns the index of the prototype it read.
 */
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
  // Reserve the depth-first slot before reading children so indexes stay in
  // the order the chunk writes them.
  context.regions.push(undefined);

  // Only a prototype that declares no source inherits the enclosing name; one
  // that declares a source the reader cannot retain stays unknown.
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
  cursor.skip(instructions * 4, "code");
  const constants = readCount(context, "constants.count");
  for (let constant = 0; constant < constants; constant += 1) {
    const tag = cursor.byte("constants.tag");
    if (constantPayload(context, tag, "constants") === "string")
      skipString(context, "constants.string");
  }
  // 5.1 and 5.2 nest the prototype list inside the constants block, so it
  // precedes the upvalue descriptors; 5.3 and 5.4 write upvalues first.
  if (version === "5.3" || version === "5.4") {
    upvalues = readCount(context, "upvalues.count");
    // 5.2 and 5.3 store instack and idx; 5.4 adds the upvalue kind.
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

/** Interpret a Lua precompiled chunk: header facts and the prototype tree. */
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
  const header = parseHeader(bytes);
  const context: ParseContext = {
    cursor: new ChunkCursor(bytes, header.metadata.endianness === "little"),
    version: header.metadata.version,
    sizeT: header.sizeT,
    regions: [],
    pathBudget: new Budget(LUA_BYTECODE_MAX_PATH_BYTES),
    limitations: [],
  };
  context.cursor.at = header.metadata.header_bytes;
  const mainUpvalues =
    context.version === "5.3" || context.version === "5.4"
      ? context.cursor.byte("main_upvalues")
      : null;
  const main = parsePrototype(context, null, 0, null);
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
  for (const region of regions)
    maxDepth = Math.max(maxDepth, region.metadata.depth);
  return {
    metadata: {
      ...header.metadata,
      main_upvalues: mainUpvalues,
      prototype_count: regions.length,
      max_depth: maxDepth,
      source: regions[main]?.metadata.source ?? null,
      trailing_bytes: trailing,
    },
    regions,
    limitations: context.limitations,
    complete: context.limitations.length === 0,
  };
};
