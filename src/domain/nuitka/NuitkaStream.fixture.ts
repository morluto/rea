import { crc32 as nodeCrc32, zstdCompressSync } from "node:zlib";

import {
  NUITKA_CONST_CODE_FLAG,
  NUITKA_CONST_FLOAT_SPECIAL,
  NUITKA_CONST_TAG,
  NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
} from "./NuitkaWireFormat.js";

export const NUITKA_KAX_MAGIC = Buffer.from("KAX", "latin1");
export const NUITKA_KAY_MAGIC = Buffer.from("KAY", "latin1");
export const NUITKA_ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
export const NUITKA_ELF_SECTION_PREFIX = Buffer.from([
  0x01, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

export const fixtureCrc32 = (bytes: Buffer): number => nodeCrc32(bytes) >>> 0;

const fixtureU8 = (value: number): Buffer => Buffer.from([value]);

const fixtureU16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};

const fixtureU32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value >>> 0);
  return bytes;
};

const fixtureU64 = (value: number | bigint): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

export type NuitkaFixtureDialect = "posix" | "windows";

export interface NuitkaFixtureMember {
  readonly name: string;
  readonly rawName?: Buffer;
  readonly flags?: number;
  readonly linkTarget?: string;
  readonly linkTargetBytes?: Buffer;
  readonly content?: Buffer;
  readonly crc32?: number | "zero";
}

const memberNameBytes = (
  member: NuitkaFixtureMember,
  dialect: NuitkaFixtureDialect,
): Buffer => {
  if (member.rawName !== undefined) return member.rawName;
  const name =
    dialect === "windows"
      ? Buffer.from(member.name, "utf16le")
      : Buffer.from(member.name, "utf8");
  return Buffer.concat([
    name,
    dialect === "windows" ? Buffer.from([0, 0]) : Buffer.from([0]),
  ]);
};

const memberCrcBytes = (member: NuitkaFixtureMember): Buffer =>
  member.crc32 === undefined
    ? Buffer.alloc(0)
    : fixtureU32(member.crc32 === "zero" ? 0 : member.crc32);

export const posixStreamRecord = (member: NuitkaFixtureMember): Buffer => {
  const parts: Buffer[] = [memberNameBytes(member, "posix")];
  const flags = member.flags ?? 0;
  parts.push(fixtureU8(flags));
  if ((flags & 0b10) !== 0) {
    const target =
      member.linkTargetBytes ??
      (member.linkTarget === undefined
        ? undefined
        : Buffer.from(member.linkTarget, "utf8"));
    if (target === undefined)
      throw new Error("posix symlink fixture member needs linkTarget");
    parts.push(Buffer.concat([target, Buffer.from([0])]));
    return Buffer.concat(parts);
  }
  const content = member.content ?? Buffer.alloc(0);
  parts.push(fixtureU64(content.length), memberCrcBytes(member), content);
  return Buffer.concat(parts);
};

export const windowsStreamRecord = (member: NuitkaFixtureMember): Buffer => {
  const content = member.content ?? Buffer.alloc(0);
  return Buffer.concat([
    memberNameBytes(member, "windows"),
    fixtureU64(content.length),
    memberCrcBytes(member),
    content,
  ]);
};

export const streamTerminator = (dialect: NuitkaFixtureDialect): Buffer =>
  dialect === "windows" ? Buffer.from([0, 0]) : Buffer.from([0]);

export interface NuitkaStreamFixtureOptions {
  readonly dialect: NuitkaFixtureDialect;
  readonly members: readonly NuitkaFixtureMember[];
  readonly checksums?: boolean;
  readonly innerZeroPadding?: number;
  readonly tailAfterTerminate?: Buffer;
}

const streamRecords = (options: NuitkaStreamFixtureOptions): Buffer => {
  const record =
    options.dialect === "windows" ? windowsStreamRecord : posixStreamRecord;
  return Buffer.concat(options.members.map(record));
};

const withChecksums = (
  options: NuitkaStreamFixtureOptions,
): NuitkaStreamFixtureOptions => {
  if (options.checksums !== true) return options;
  return {
    ...options,
    members: options.members.map((member) => ({
      ...member,
      crc32: member.crc32 ?? fixtureCrc32(member.content ?? Buffer.alloc(0)),
    })),
  };
};

export const kaxPayload = (options: NuitkaStreamFixtureOptions): Buffer => {
  const withCrc = withChecksums(options);
  return Buffer.concat([
    NUITKA_KAX_MAGIC,
    streamRecords(withCrc),
    streamTerminator(withCrc.dialect),
    Buffer.alloc(withCrc.innerZeroPadding ?? 0),
    withCrc.tailAfterTerminate ?? Buffer.alloc(0),
  ]);
};

export const kayGlobalPayload = (
  options: NuitkaStreamFixtureOptions,
): Buffer => {
  const withCrc = withChecksums(options);
  const stream = Buffer.concat([
    streamRecords(withCrc),
    streamTerminator(withCrc.dialect),
    Buffer.alloc(withCrc.innerZeroPadding ?? 0),
  ]);
  return Buffer.concat([
    NUITKA_KAY_MAGIC,
    zstdCompressSync(stream),
    withCrc.tailAfterTerminate ?? Buffer.alloc(0),
  ]);
};

export const kayPerFilePayload = (
  options: NuitkaStreamFixtureOptions,
): Buffer => {
  const withCrc = withChecksums(options);
  const parts: Buffer[] = [NUITKA_KAY_MAGIC];
  for (const member of withCrc.members) {
    const nameBytes = memberNameBytes(member, withCrc.dialect);
    const flags =
      withCrc.dialect === "posix" ? [fixtureU8(member.flags ?? 0)] : [];
    if ((member.flags ?? 0) & 0b10) {
      const target =
        member.linkTargetBytes ??
        (member.linkTarget === undefined
          ? undefined
          : Buffer.from(member.linkTarget, "utf8"));
      if (withCrc.dialect !== "posix" || target === undefined)
        throw new Error("per-file symlink fixture needs a POSIX target name");
      parts.push(
        nameBytes,
        ...flags,
        Buffer.concat([target, Buffer.from([0])]),
      );
      continue;
    }
    const content = member.content ?? Buffer.alloc(0);
    const frame = zstdCompressSync(content);
    parts.push(
      nameBytes,
      ...flags,
      fixtureU64(content.length),
      memberCrcBytes(member),
      fixtureU32(frame.length),
      frame,
    );
  }
  parts.push(streamTerminator(withCrc.dialect));
  return Buffer.concat(parts);
};

export const misalignedNoCrcPayload = (): Buffer => {
  const firstContent = Buffer.concat([fixtureU32(0x01020304), fixtureU64(4)]);
  return Buffer.concat([
    NUITKA_KAX_MAGIC,
    Buffer.concat([
      Buffer.from("a\0", "latin1"),
      fixtureU8(1),
      fixtureU64(firstContent.length),
      firstContent,
    ]),
    Buffer.concat([
      Buffer.from("b\0", "latin1"),
      fixtureU8(0),
      fixtureU64(4),
      Buffer.from("DATA", "latin1"),
    ]),
    Buffer.from([0]),
  ]);
};

export const bareMagicPayload = (magic: Buffer = NUITKA_KAX_MAGIC): Buffer =>
  Buffer.concat([magic, Buffer.from([0xff, 0xff, 0xff, 0x7f])]);

export const multiCandidatePayload = (
  options: NuitkaStreamFixtureOptions,
): Buffer =>
  Buffer.concat([
    NUITKA_KAY_MAGIC,
    Buffer.from([0x00, 0x11, 0x22, 0x33]),
    kaxPayload(options),
  ]);

export const withPayloadLengthTrailer = (payload: Buffer): Buffer =>
  Buffer.concat([payload, fixtureU64(payload.length)]);

export const legacyResource27Body = (payload: Buffer): Buffer =>
  withPayloadLengthTrailer(payload);

export const carrierRegionBytes = (
  payload: Buffer,
  context: { readonly before?: Buffer; readonly after?: Buffer } = {},
): Buffer =>
  Buffer.concat([
    context.before ?? Buffer.alloc(0),
    payload,
    context.after ?? Buffer.alloc(0),
  ]);

export const elfRoDataRegionBytes = (
  payload: Buffer,
  architecture: "arm64" | "x64" = "arm64",
): Buffer =>
  carrierRegionBytes(payload, {
    before: Buffer.concat([
      NUITKA_ELF_SECTION_PREFIX,
      Buffer.alloc(architecture === "x64" ? 8 : 0),
    ]),
  });

export const NUITKA_TOC_DEBUG_PREFIX = Buffer.from("KAYKAY!\0", "latin1");
export const NUITKA_TOC_MAX_BYTES = 256 * 1024 * 1024;
export const NUITKA_TOC_FLAG_EXECUTABLE = 0b001;
export const NUITKA_TOC_FLAG_SYMLINK = 0b010;
export const NUITKA_TOC_FLAG_LAST = 0b100;

export type NuitkaTocEntryLayout = "with-crc32" | "without-crc32";

export interface NuitkaTocFixtureEntry {
  readonly name: string;
  readonly executable?: boolean;
  readonly linkTarget?: string;
  readonly content?: Buffer;
  readonly crc32?: number | "zero";
}

export type NuitkaTocLastFlagMode = "correct" | "missing" | "early" | "extra";

export interface NuitkaTocPayloadOptions {
  readonly entries: readonly NuitkaTocFixtureEntry[];
  readonly entryLayout?: NuitkaTocEntryLayout;
  readonly nameEncoding?: "utf8" | "utf16le";
  readonly debugPrefix?: boolean;
  readonly compression?: "none" | "zstd";
  readonly lastFlag?: NuitkaTocLastFlagMode;
  readonly reservedFlagEntryIndex?: number;
  readonly tocSizeOverride?: number;
  readonly bodySizeOverride?: number;
}

const tocNameBytes = (value: string, encoding: "utf8" | "utf16le"): Buffer =>
  encoding === "utf16le"
    ? Buffer.concat([Buffer.from(value, "utf16le"), Buffer.from([0, 0])])
    : Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0])]);

const tocEntryCrcBytes = (
  entry: NuitkaTocFixtureEntry,
  layout: NuitkaTocEntryLayout,
): Buffer =>
  layout === "with-crc32" && !entry.linkTarget
    ? fixtureU32(
        entry.crc32 === undefined
          ? fixtureCrc32(entry.content ?? Buffer.alloc(0))
          : entry.crc32 === "zero"
            ? 0
            : entry.crc32,
      )
    : Buffer.alloc(0);

export const tocEntryRecord = (
  entry: NuitkaTocFixtureEntry,
  layout: NuitkaTocEntryLayout = "without-crc32",
  encoding: "utf8" | "utf16le" = "utf8",
  extraFlags = 0,
): Buffer => {
  const flags =
    (entry.executable === true ? NUITKA_TOC_FLAG_EXECUTABLE : 0) |
    (entry.linkTarget !== undefined ? NUITKA_TOC_FLAG_SYMLINK : 0) |
    extraFlags;
  const content = entry.content ?? Buffer.alloc(0);
  return Buffer.concat([
    fixtureU32(flags),
    tocEntryCrcBytes(entry, layout),
    fixtureU64(content.length),
    tocNameBytes(entry.name, encoding),
    ...(entry.linkTarget !== undefined
      ? [tocNameBytes(entry.linkTarget, encoding)]
      : []),
  ]);
};

const tocLastFlagExtra = (
  index: number,
  lastIndex: number,
  mode: NuitkaTocLastFlagMode,
): number => {
  const isLast = index === lastIndex;
  switch (mode) {
    case "correct":
      return isLast ? NUITKA_TOC_FLAG_LAST : 0;
    case "missing":
      return 0;
    case "early":
      return index === 1 && !isLast ? NUITKA_TOC_FLAG_LAST : 0;
    case "extra":
      return isLast || index === lastIndex - 1 ? NUITKA_TOC_FLAG_LAST : 0;
  }
};

export const tocPayload = (options: NuitkaTocPayloadOptions): Buffer => {
  const layout = options.entryLayout ?? "without-crc32";
  const encoding = options.nameEncoding ?? "utf8";
  const lastFlag = options.lastFlag ?? "correct";
  const lastIndex = options.entries.length - 1;
  const toc = Buffer.concat(
    options.entries.map((entry, index) =>
      tocEntryRecord(
        entry,
        layout,
        encoding,
        tocLastFlagExtra(index, lastIndex, lastFlag) |
          (index === options.reservedFlagEntryIndex ? 0x08 : 0),
      ),
    ),
  );
  const contents = options.entries
    .filter((entry) => entry.linkTarget === undefined)
    .map((entry) => entry.content ?? Buffer.alloc(0));
  const body =
    options.compression === "zstd"
      ? zstdCompressSync(Buffer.concat(contents))
      : Buffer.concat(contents);
  const header = Buffer.concat([
    options.debugPrefix === true ? NUITKA_TOC_DEBUG_PREFIX : Buffer.alloc(0),
    fixtureU64(options.tocSizeOverride ?? toc.length),
    fixtureU64(options.bodySizeOverride ?? body.length),
  ]);
  return Buffer.concat([header, toc, body]);
};

export const emptyTocPayload = (): Buffer =>
  Buffer.concat([fixtureU64(0), fixtureU64(0)]);

export const NUITKA_CONSTANTS_ANCHOR = Buffer.from(".bytecode\0", "latin1");
export const NUITKA_BYTECODE_CHUNK_NAME = ".bytecode";
export const NUITKA_CONSTANTS_NAME_LIMIT = 4096;

const TAG = NUITKA_CONST_TAG;

export interface NuitkaFixtureChunk {
  readonly name: string;
  readonly part: Buffer;
  readonly sizeOverride?: number;
}

export const constantsChunkRecord = (chunk: NuitkaFixtureChunk): Buffer => {
  const name = Buffer.from(chunk.name, "utf8");
  if (name.length > NUITKA_CONSTANTS_NAME_LIMIT)
    throw new Error("constants fixture chunk name must be bounded");
  return Buffer.concat([
    name,
    Buffer.from([0]),
    fixtureU32(chunk.sizeOverride ?? chunk.part.length),
    chunk.part,
  ]);
};

export const constantsStream = (
  chunks: readonly NuitkaFixtureChunk[],
): Buffer => Buffer.concat(chunks.map(constantsChunkRecord));

const chunkPart = (count: number, values: Buffer): Buffer =>
  Buffer.concat([fixtureU16(count), values, Buffer.from([TAG.end])]);

export const rawChunkPart = (count: number, bytes: Buffer): Buffer =>
  chunkPart(count, bytes);

export const bytecodeChunkPart = (
  valueCount: number,
  contentBytes: Buffer = Buffer.alloc(64, 0x4b),
): Buffer => chunkPart(valueCount, contentBytes);

export type NuitkaFixtureContainer =
  | "tuple"
  | "list"
  | "dict"
  | "set"
  | "frozenset"
  | "frozendict"
  | "slice"
  | "range"
  | "generic-alias"
  | "union-type";

const CONTAINER_TAGS: ReadonlyMap<NuitkaFixtureContainer, number> = new Map([
  ["tuple", TAG.tuple],
  ["list", TAG.list],
  ["dict", TAG.dict],
  ["set", TAG.set],
  ["frozenset", TAG.frozenset],
  ["frozendict", TAG.frozendict],
  ["slice", TAG.slice],
  ["range", TAG.range],
  ["generic-alias", TAG.genericAlias],
  ["union-type", TAG.unionType],
]);

const COUNTED_CONTAINERS: ReadonlySet<NuitkaFixtureContainer> = new Set([
  "tuple",
  "list",
  "dict",
  "set",
  "frozenset",
  "frozendict",
]);

export interface NuitkaFixtureCodeObject {
  readonly kind: "code-object";
  readonly codeKind: "function" | "module" | "class" | "generator-expression";
  readonly flags?: number;
  readonly name?: string;
  readonly line?: number;
  readonly variableNames?: readonly string[];
  readonly argumentCount?: number;
  readonly qualnamePrefix?: string;
  readonly freeVariableNames?: readonly string[];
  readonly keywordOnlyCount?: number;
  readonly positionalOnlyCount?: number;
}

type NuitkaRawTextForm =
  | "single"
  | "length-prefixed"
  | "zero-terminated"
  | "attribute-name";

export type NuitkaFixtureConstant =
  | { readonly kind: "none" }
  | { readonly kind: "previous" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "int"; readonly decimal: string }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "float-special"; readonly index: number }
  | { readonly kind: "text"; readonly value: string }
  | {
      readonly kind: "raw-text";
      readonly form: NuitkaRawTextForm;
      readonly bytes: Buffer;
    }
  | { readonly kind: "bytes"; readonly value: Buffer }
  | { readonly kind: "bytearray" | "blob-data"; readonly value: Buffer }
  | {
      readonly kind: "container";
      readonly container: NuitkaFixtureContainer;
      readonly elementCount?: number;
      readonly elements?: readonly NuitkaFixtureConstant[];
    }
  | {
      readonly kind: "complex";
      readonly real: number;
      readonly imag: number;
    }
  | {
      readonly kind: "builtin-anon" | "builtin-special";
      readonly index: number;
    }
  | {
      readonly kind: "builtin-named" | "builtin-exception";
      readonly name: string;
    }
  | NuitkaFixtureCodeObject
  | { readonly kind: "unknown"; readonly tag: number };

export const fixtureUleb128 = (value: number | bigint): Buffer => {
  let rest = BigInt(value);
  const bytes: number[] = [];
  while (rest >= 128n) {
    bytes.push(Number((rest & 255n) | 128n));
    rest >>= 7n;
  }
  bytes.push(Number(rest));
  return Buffer.from(bytes);
};

const fixtureDouble = (value: number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value, 0);
  return bytes;
};

const ATTRIBUTE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;

const textBytes = (value: string): Buffer => {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length === 0) return Buffer.from([TAG.textEmpty]);
  if (encoded.length === 1)
    return Buffer.concat([Buffer.from([TAG.textSingle]), encoded]);
  if (encoded.includes(0))
    return Buffer.concat([
      Buffer.from([TAG.textUtf8LengthPrefixed]),
      fixtureUleb128(encoded.length),
      encoded,
    ]);
  const attribute = value === ".0" || ATTRIBUTE_NAME.test(value);
  return Buffer.concat([
    Buffer.from([attribute ? TAG.attributeName : TAG.textUtf8ZeroTerminated]),
    encoded,
    Buffer.from([0]),
  ]);
};

const floatBytes = (value: number): Buffer => {
  let special: number | null = null;
  if (value === 0)
    special = Object.is(value, -0)
      ? NUITKA_CONST_FLOAT_SPECIAL.negativeZero
      : NUITKA_CONST_FLOAT_SPECIAL.positiveZero;
  else if (Number.isNaN(value))
    special = NUITKA_CONST_FLOAT_SPECIAL.positiveNan;
  else if (value === Number.POSITIVE_INFINITY)
    special = NUITKA_CONST_FLOAT_SPECIAL.positiveInfinity;
  else if (value === Number.NEGATIVE_INFINITY)
    special = NUITKA_CONST_FLOAT_SPECIAL.negativeInfinity;
  if (special !== null) return Buffer.from([TAG.floatSpecial, special]);
  const bytes = Buffer.alloc(9);
  bytes[0] = TAG.float;
  bytes.writeDoubleLE(value, 1);
  return bytes;
};

const intBytes = (decimal: string): Buffer => {
  const negative = decimal.startsWith("-");
  const magnitude = BigInt(negative ? decimal.slice(1) : decimal);
  if (magnitude < 0x7fffffffn)
    return Buffer.concat([
      Buffer.from([negative ? TAG.longNegativeSmall : TAG.longPositiveSmall]),
      fixtureUleb128(magnitude),
    ]);
  const limbs: bigint[] = [];
  for (let rest = magnitude; rest > 0n; rest >>= 31n)
    limbs.push(rest & 0x7fffffffn);
  return Buffer.concat([
    Buffer.from([negative ? TAG.longNegativeLarge : TAG.longPositiveLarge]),
    fixtureUleb128(limbs.length),
    ...limbs.reverse().map(fixtureUleb128),
  ]);
};

const containerBytes = (
  container: NuitkaFixtureContainer,
  declared: number | undefined,
  elements: readonly NuitkaFixtureConstant[],
): Buffer => {
  const stored =
    elements.length /
    (container === "dict" || container === "frozendict" ? 2 : 1);
  return Buffer.concat([
    Buffer.from([CONTAINER_TAGS.get(container) ?? 0]),
    ...(COUNTED_CONTAINERS.has(container)
      ? [fixtureUleb128(declared ?? stored)]
      : []),
    ...elements.map(constantBytes),
  ]);
};

const nameTuple = (names: readonly string[]): Buffer =>
  containerBytes(
    "tuple",
    undefined,
    names.map((name) => ({ kind: "text", value: name }) as const),
  );

type ReadonlyRecord<K extends string, V> = {
  readonly [P in K]: V;
};

const CODE_OBJECT_TAGS: ReadonlyRecord<
  NuitkaFixtureCodeObject["codeKind"],
  number
> = {
  function: TAG.codeObject,
  module: TAG.moduleCodeObject,
  class: TAG.classCodeObject,
  "generator-expression": TAG.generatorExpressionCodeObject,
};

const storesFreeVariables = (code: NuitkaFixtureCodeObject): boolean =>
  code.codeKind !== "class" && (code.freeVariableNames?.length ?? 0) > 0;

const codeObjectFlags = (code: NuitkaFixtureCodeObject): number => {
  const announces = (present: boolean, flag: number): number =>
    present ? flag : 0;
  const set =
    announces(
      code.qualnamePrefix !== undefined,
      NUITKA_CONST_CODE_FLAG.qualname,
    ) |
    announces(storesFreeVariables(code), NUITKA_CONST_CODE_FLAG.freeVars) |
    announces((code.keywordOnlyCount ?? 0) > 0, NUITKA_CONST_CODE_FLAG.kwOnly) |
    announces(
      (code.positionalOnlyCount ?? 0) > 0,
      NUITKA_CONST_CODE_FLAG.posOnly,
    );
  return ((code.flags ?? 0) | set) >>> 0;
};

const codeObjectFields = (code: NuitkaFixtureCodeObject): Buffer[] => {
  const parts = [fixtureUleb128(codeObjectFlags(code))];
  const line = fixtureUleb128((code.line ?? 1) - 1);
  const names = nameTuple(code.variableNames ?? []);
  if (code.codeKind === "generator-expression") parts.push(line, names);
  else if (code.codeKind !== "module")
    parts.push(textBytes(code.name ?? ""), line, names);
  const argumentCount = code.argumentCount ?? 0;
  if (code.codeKind === "function") parts.push(fixtureUleb128(argumentCount));
  return parts;
};

const codeObjectOptionalFields = (code: NuitkaFixtureCodeObject): Buffer[] => {
  const parts: Buffer[] = [];
  if (code.qualnamePrefix !== undefined)
    parts.push(textBytes(code.qualnamePrefix));
  if (storesFreeVariables(code))
    parts.push(nameTuple(code.freeVariableNames ?? []));
  const keywordOnly = code.keywordOnlyCount ?? 0;
  if (keywordOnly > 0) parts.push(fixtureUleb128(keywordOnly - 1));
  const positionalOnly = code.positionalOnlyCount ?? 0;
  if (positionalOnly > 0) parts.push(fixtureUleb128(positionalOnly - 1));
  return parts;
};

const codeObjectBytes = (code: NuitkaFixtureCodeObject): Buffer =>
  Buffer.concat([
    Buffer.from([CODE_OBJECT_TAGS[code.codeKind]]),
    ...codeObjectFields(code),
    ...codeObjectOptionalFields(code),
  ]);

const RAW_TEXT_TAGS: ReadonlyRecord<NuitkaRawTextForm, number> = {
  single: TAG.textSingle,
  "length-prefixed": TAG.textUtf8LengthPrefixed,
  "zero-terminated": TAG.textUtf8ZeroTerminated,
  "attribute-name": TAG.attributeName,
};

const rawTextBytes = (form: NuitkaRawTextForm, bytes: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from([RAW_TEXT_TAGS[form]]),
    ...(form === "length-prefixed" ? [fixtureUleb128(bytes.length)] : []),
    bytes,
    ...(form === "zero-terminated" || form === "attribute-name"
      ? [Buffer.from([0])]
      : []),
  ]);

const bytesBytes = (value: Buffer): Buffer => {
  if (value.length === 1)
    return Buffer.concat([Buffer.from([TAG.bytesSingle]), value]);
  if (value.includes(0))
    return Buffer.concat([
      Buffer.from([TAG.bytesLengthPrefixed]),
      fixtureUleb128(value.length),
      value,
    ]);
  return Buffer.concat([
    Buffer.from([TAG.bytesZeroTerminated]),
    value,
    Buffer.from([0]),
  ]);
};

const complexBytes = (real: number, imag: number): Buffer => {
  const special =
    real === 0 ||
    imag === 0 ||
    !Number.isFinite(real) ||
    !Number.isFinite(imag);
  return special
    ? Buffer.concat([
        Buffer.from([TAG.complexSpecial]),
        floatBytes(real),
        floatBytes(imag),
      ])
    : Buffer.concat([
        Buffer.from([TAG.complex]),
        fixtureDouble(real),
        fixtureDouble(imag),
      ]);
};

const namedBuiltinBytes = (tag: number, name: string): Buffer =>
  Buffer.concat([
    Buffer.from([tag]),
    Buffer.from(name, "utf8"),
    Buffer.from([0]),
  ]);

const lengthPrefixedBytes = (tag: number, value: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), fixtureUleb128(value.length), value]);

const ENCODERS: {
  readonly [K in NuitkaFixtureConstant["kind"]]: (
    constant: Extract<NuitkaFixtureConstant, { readonly kind: K }>,
  ) => Buffer;
} = {
  none: () => Buffer.from([TAG.none]),
  previous: () => Buffer.from([TAG.previous]),
  bool: ({ value }) => Buffer.from([value ? TAG.true : TAG.false]),
  int: ({ decimal }) => intBytes(decimal),
  float: ({ value }) => floatBytes(value),
  "float-special": ({ index }) => Buffer.from([TAG.floatSpecial, index]),
  text: ({ value }) => textBytes(value),
  "raw-text": ({ form, bytes }) => rawTextBytes(form, bytes),
  bytes: ({ value }) => bytesBytes(value),
  bytearray: ({ value }) => lengthPrefixedBytes(TAG.bytearray, value),
  "blob-data": ({ value }) => lengthPrefixedBytes(TAG.blobData, value),
  container: ({ container, elementCount, elements }) =>
    containerBytes(container, elementCount, elements ?? []),
  complex: ({ real, imag }) => complexBytes(real, imag),
  "builtin-anon": ({ index }) => Buffer.from([TAG.builtinAnon, index]),
  "builtin-special": ({ index }) => Buffer.from([TAG.builtinSpecial, index]),
  "builtin-named": ({ name }) => namedBuiltinBytes(TAG.builtinNamed, name),
  "builtin-exception": ({ name }) =>
    namedBuiltinBytes(TAG.builtinException, name),
  "code-object": (code) => codeObjectBytes(code),
  unknown: ({ tag }) => Buffer.from([tag]),
};

export const constantBytes = (constant: NuitkaFixtureConstant): Buffer =>
  (ENCODERS[constant.kind] as (value: NuitkaFixtureConstant) => Buffer)(
    constant,
  );

export const constantValuesChunkPart = (
  constants: readonly NuitkaFixtureConstant[],
): Buffer =>
  chunkPart(constants.length, Buffer.concat(constants.map(constantBytes)));

export const truncatedConstantsBlobBody = (): Buffer =>
  Buffer.concat([
    constantsChunkRecord({
      name: NUITKA_BYTECODE_CHUNK_NAME,
      part: bytecodeChunkPart(0, Buffer.alloc(0)),
    }),
    Buffer.from([0x00]),
    Buffer.alloc(996, 0x2f),
  ]);

export const moduleConstantsBlobBody = (
  moduleName: string,
  constants: readonly NuitkaFixtureConstant[],
): Buffer =>
  constantsStream([
    {
      name: NUITKA_BYTECODE_CHUNK_NAME,
      part: bytecodeChunkPart(0, Buffer.alloc(0)),
    },
    {
      name: NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
      part: constantValuesChunkPart([{ kind: "none" }]),
    },
    { name: moduleName, part: constantValuesChunkPart(constants) },
  ]);

export interface NuitkaConstantsBlobHeaderOptions {
  readonly crcMode?: "correct" | "mismatch";
  readonly sizeOverride?: number;
}

export const constantsBlobWithHeader = (
  body: Buffer,
  options: NuitkaConstantsBlobHeaderOptions = {},
): Buffer => {
  const correctCrc = fixtureCrc32(body);
  const crc =
    options.crcMode === "mismatch"
      ? (correctCrc ^ 0xffffffff) >>> 0
      : correctCrc;
  return Buffer.concat([
    fixtureU32(crc),
    fixtureU32(options.sizeOverride ?? body.length),
    body,
  ]);
};

export const NUITKA_PROTECTION_DIGEST_BYTES = 16;

export const commercialProtectedConstantsBlob = (
  payload: Buffer = Buffer.alloc(32, 0x5a),
): Buffer => {
  const afterHeader = Buffer.concat([
    Buffer.alloc(NUITKA_PROTECTION_DIGEST_BYTES, 0xd1),
    payload,
  ]);
  return Buffer.concat([
    fixtureU32((fixtureCrc32(afterHeader) ^ 0xffffffff) >>> 0),
    fixtureU32(afterHeader.length),
    afterHeader,
  ]);
};

export interface NuitkaHeaderlessIncbinOptions {
  readonly leadingCarrier?: Buffer;
  readonly trailingCarrier?: Buffer;
}

export const headerlessIncbinRegion = (
  chunks: readonly NuitkaFixtureChunk[],
  options: NuitkaHeaderlessIncbinOptions = {},
): Buffer =>
  Buffer.concat([
    options.leadingCarrier ?? Buffer.alloc(32, 0xab),
    constantsStream(chunks),
    options.trailingCarrier ?? Buffer.alloc(0),
  ]);

export const emptyBytecodeChunkRegion = (): Buffer =>
  Buffer.concat([
    constantsChunkRecord({
      name: NUITKA_BYTECODE_CHUNK_NAME,
      part: bytecodeChunkPart(0, Buffer.alloc(0)),
    }),
    Buffer.from([0x00]),
  ]);
