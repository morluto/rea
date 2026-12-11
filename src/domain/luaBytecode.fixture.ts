/**
 * Synthetic Lua precompiled chunks for tests. The writer mirrors the header
 * and prototype layout of each reference `lundump.c`, so a fixture carries
 * the structure a real `luac` writes without any third-party bytes.
 */

export type LuaFixtureVersion = "5.1" | "5.2" | "5.3" | "5.4";

const VERSION_BYTES: Record<LuaFixtureVersion, number> = {
  "5.1": 0x51,
  "5.2": 0x52,
  "5.3": 0x53,
  "5.4": 0x54,
};

const LUAC_DATA = [0x19, 0x93, 0x0d, 0x0a, 0x1a, 0x0a];
const LUAC_INT = 0x5678;
/** 370.5 as an IEEE 754 double, little-endian. */
const LUAC_NUM = [0x00, 0x00, 0x00, 0x00, 0x00, 0x28, 0x77, 0x40];
/** 370.5 as an IEEE 754 single, for a chunk declaring a 4-byte lua_Number. */
const LUAC_NUM_32 = [0x00, 0x40, 0xb9, 0x43];

class Writer {
  readonly bytes: number[] = [];

  byte(value: number): void {
    this.bytes.push(value & 0xff);
  }

  uint32(value: number): void {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value >>> 0, 0);
    for (const byte of buffer) this.bytes.push(byte);
  }

  int32(value: number): void {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32LE(value, 0);
    for (const byte of buffer) this.bytes.push(byte);
  }

  uint64(value: number): void {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(BigInt(value), 0);
    for (const byte of buffer) this.bytes.push(byte);
  }

  /** The 5.4 unsigned integer: seven bits per byte, the last marked 0x80. */
  varUnsigned(value: number): void {
    const groups: number[] = [];
    let remaining = value;
    do {
      groups.unshift(remaining & 0x7f);
      remaining = Math.floor(remaining / 128);
    } while (remaining > 0);
    groups[groups.length - 1] = groups[groups.length - 1]! | 0x80;
    for (const group of groups) this.byte(group);
  }

  count(version: LuaFixtureVersion, value: number): void {
    if (version === "5.4") this.varUnsigned(value);
    else this.int32(value);
  }

  text(version: LuaFixtureVersion, value: string | null): void {
    this.textBytes(
      version,
      value === null ? null : [...Buffer.from(value, "utf8")],
    );
  }

  /** A string as the version writes it, from bytes that need not be UTF-8. */
  textBytes(
    version: LuaFixtureVersion,
    payload: readonly number[] | null,
  ): void {
    if (payload === null) {
      if (version === "5.4") this.varUnsigned(0);
      else if (version === "5.3") this.byte(0);
      else this.uint64(0);
      return;
    }
    const declared = payload.length + 1;
    if (version === "5.4") {
      this.varUnsigned(declared);
      for (const byte of payload) this.byte(byte);
      return;
    }
    if (version === "5.3") {
      if (declared < 0xff) this.byte(declared);
      else {
        this.byte(0xff);
        this.uint64(declared);
      }
      for (const byte of payload) this.byte(byte);
      return;
    }
    this.uint64(declared);
    for (const byte of payload) this.byte(byte);
    this.byte(0);
  }

  finish(): Buffer {
    return Buffer.from(this.bytes);
  }
}

export interface LuaPrototypeBuild {
  readonly source?: string | null;
  /** Source bytes to write instead of `source`, which need not be UTF-8. */
  readonly sourceBytes?: readonly number[];
  readonly linedefined?: number;
  readonly lastlinedefined?: number;
  readonly parameters?: number;
  readonly isVararg?: boolean;
  readonly maxStack?: number;
  readonly instructions?: number;
  /** Constant tags written as nil entries unless a payload is given. */
  readonly constants?: readonly LuaConstantBuild[];
  readonly upvalues?: number;
  readonly lineInfo?: boolean;
  readonly children?: readonly LuaPrototypeBuild[];
}

export type LuaConstantBuild =
  | { readonly kind: "nil" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "integer"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  /** String bytes that need not be UTF-8. */
  | { readonly kind: "raw-string"; readonly bytes: readonly number[] };

export interface LuaChunkBuild {
  readonly version?: LuaFixtureVersion;
  readonly formatByte?: number;
  /** Declared header widths, to build a chunk this decoder does not honour. */
  readonly sizes?: {
    readonly int?: number;
    readonly size_t?: number;
    readonly instruction?: number;
    readonly integer?: number;
    readonly number?: number;
  };
  /** Bytes appended after the main prototype. */
  readonly trailing?: readonly number[];
  readonly main?: LuaPrototypeBuild;
}

const writeConstant = (
  writer: Writer,
  version: LuaFixtureVersion,
  constant: LuaConstantBuild,
): void => {
  if (constant.kind === "nil") {
    writer.byte(0);
    return;
  }
  if (constant.kind === "boolean") {
    if (version === "5.4") {
      writer.byte(constant.value ? 17 : 1);
      return;
    }
    writer.byte(1);
    writer.byte(constant.value ? 1 : 0);
    return;
  }
  if (constant.kind === "integer") {
    // 5.1 and 5.2 have one number type; 5.3 and 5.4 keep integers apart.
    if (version === "5.3" || version === "5.4") {
      writer.byte(version === "5.4" ? 3 : 0x13);
      writer.uint64(constant.value);
      return;
    }
    writer.byte(3);
    const bits = Buffer.alloc(8);
    bits.writeDoubleLE(constant.value, 0);
    for (const byte of bits) writer.byte(byte);
    return;
  }
  if (constant.kind === "number") {
    writer.byte(version === "5.4" ? 19 : 3);
    const buffer = Buffer.alloc(8);
    buffer.writeDoubleLE(constant.value, 0);
    for (const byte of buffer) writer.byte(byte);
    return;
  }
  if (constant.kind === "raw-string") {
    writer.byte(4);
    writer.textBytes(version, constant.bytes);
    return;
  }
  writer.byte(4);
  writer.text(version, constant.value);
};

const writePrototype = (
  writer: Writer,
  version: LuaFixtureVersion,
  prototype: LuaPrototypeBuild,
): void => {
  const childrenFirst = version === "5.1" || version === "5.2";
  const writeSource = (): void => {
    if (prototype.sourceBytes === undefined)
      writer.text(version, prototype.source ?? null);
    else writer.textBytes(version, prototype.sourceBytes);
  };
  if (version === "5.1" || version === "5.3" || version === "5.4")
    writeSource();
  const linedefined = prototype.linedefined ?? 0;
  const lastlinedefined = prototype.lastlinedefined ?? 0;
  if (version === "5.4") {
    writer.varUnsigned(linedefined);
    writer.varUnsigned(lastlinedefined);
  } else {
    writer.int32(linedefined);
    writer.int32(lastlinedefined);
  }
  if (version === "5.1") writer.byte(prototype.upvalues ?? 0);
  writer.byte(prototype.parameters ?? 0);
  writer.byte(prototype.isVararg === false ? 0 : 1);
  writer.byte(prototype.maxStack ?? 2);
  const instructions = prototype.instructions ?? 2;
  writer.count(version, instructions);
  for (let index = 0; index < instructions; index += 1) writer.uint32(0);
  const constants = prototype.constants ?? [];
  writer.count(version, constants.length);
  for (const constant of constants) writeConstant(writer, version, constant);
  const writeChildren = (): void => {
    const children = prototype.children ?? [];
    writer.count(version, children.length);
    for (const child of children) writePrototype(writer, version, child);
  };
  const upvalues = prototype.upvalues ?? 0;
  const writeUpvalues = (): void => {
    writer.count(version, upvalues);
    const descriptor = version === "5.4" ? 3 : 2;
    for (let index = 0; index < upvalues * descriptor; index += 1)
      writer.byte(0);
  };
  if (childrenFirst) {
    writeChildren();
    if (version === "5.2") writeUpvalues();
  } else {
    writeUpvalues();
    writeChildren();
  }
  if (version === "5.2") writeSource();
  const lineInfo = prototype.lineInfo === true;
  writer.count(version, lineInfo ? instructions : 0);
  // Line entries are 4-byte ints before 5.4 and one byte from 5.4 on.
  if (lineInfo)
    for (let index = 0; index < instructions; index += 1) {
      if (version === "5.4") writer.byte(1);
      else writer.int32(1);
    }
  if (version === "5.4") {
    writer.count(version, 0); // absolute line info
  }
  writer.count(version, 0); // local variables
  if (version === "5.4" && upvalues > 0) {
    writer.count(version, upvalues);
    for (let index = 0; index < upvalues; index += 1)
      writer.text(version, `up${String(index)}`);
  } else writer.count(version, 0);
};

/** A synthetic Lua precompiled chunk for one version. */
export const luaBytecodeChunk = (build: LuaChunkBuild = {}): Buffer => {
  const version = build.version ?? "5.4";
  const sizes = build.sizes ?? {};
  const writer = new Writer();
  for (const byte of [0x1b, 0x4c, 0x75, 0x61]) writer.byte(byte);
  writer.byte(VERSION_BYTES[version]);
  writer.byte(build.formatByte ?? 0);
  if (version === "5.1" || version === "5.2") {
    writer.byte(1); // little-endian
    writer.byte(sizes.int ?? 4); // sizeof(int)
    writer.byte(sizes.size_t ?? 8); // sizeof(size_t)
    writer.byte(sizes.instruction ?? 4); // sizeof(Instruction)
    writer.byte(sizes.number ?? 8); // sizeof(lua_Number)
    writer.byte(0); // integral lua_Number
    if (version === "5.2") for (const byte of LUAC_DATA) writer.byte(byte);
  } else {
    for (const byte of LUAC_DATA) writer.byte(byte);
    if (version === "5.3") {
      writer.byte(sizes.int ?? 4); // sizeof(int)
      writer.byte(sizes.size_t ?? 8); // sizeof(size_t)
    }
    const integer = sizes.integer ?? 8;
    const number = sizes.number ?? 8;
    writer.byte(sizes.instruction ?? 4); // sizeof(Instruction)
    writer.byte(integer); // sizeof(lua_Integer)
    writer.byte(number); // sizeof(lua_Number)
    // The conversion checks are as wide as the types they check.
    if (integer === 4) writer.uint32(LUAC_INT);
    else writer.uint64(LUAC_INT);
    for (const byte of number === 4 ? LUAC_NUM_32 : LUAC_NUM) writer.byte(byte);
  }
  if (version === "5.3" || version === "5.4")
    writer.byte(build.main?.upvalues ?? 0);
  writePrototype(writer, version, build.main ?? {});
  for (const byte of build.trailing ?? []) writer.byte(byte);
  return writer.finish();
};
