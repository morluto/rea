import { describe, expect, it } from "vitest";

import {
  bytecodeChunkPart,
  commercialProtectedConstantsBlob,
  constantBytes,
  constantValuesChunkPart,
  constantsBlobWithHeader,
  constantsChunkRecord,
  constantsStream,
  emptyBytecodeChunkRegion,
  fixtureCrc32,
  fixtureUleb128 as uleb,
  truncatedConstantsBlobBody,
  NUITKA_BYTECODE_CHUNK_NAME,
  rawChunkPart as rawPart,
  type NuitkaFixtureChunk,
  type NuitkaFixtureConstant,
} from "./NuitkaStream.fixture.js";
import {
  NUITKA_CONST_TAG,
  NUITKA_CONSTANTS_VALUE_COUNT_BYTES,
  NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
} from "./NuitkaWireFormat.js";
import {
  NUITKA_CONST_INT_MAX_DECIMAL_DIGITS,
  skipNuitkaConstantValue,
} from "./NuitkaConstantValueReader.js";
import type { NuitkaConstantValue } from "./nuitkaFacts.js";

const DECODER_SPECIFIER: string = "./NuitkaModuleDecoder.js";

type NuitkaConstantFact = {
  readonly moduleRef: string;
  readonly index: number;
  readonly sourceOffset: number;
  readonly decoded: "complete" | "partial" | "undecoded";
  readonly value: NuitkaConstantValue;
  readonly repeatsPrevious: boolean;
  readonly limitations: readonly string[];
};

import type { NuitkaModuleDecodeLimits } from "./NuitkaModuleDecoder.js";

type NuitkaChunkFact = {
  readonly name: string;
  readonly kind: "bytecode" | "constants" | "global-constants" | "files";
  readonly offset: number;
  readonly size: number;
  readonly declaredValueCount: number | null;
};

type NuitkaModuleDecodeResult = {
  readonly moduleListing: "decoded" | "unknown";
  readonly protection: "open-source" | "commercial-data-hiding" | "unknown";
  readonly crcStatus: "verified" | "mismatch" | "absent" | "unverified";
  readonly chunkCount: number | null;
  readonly modules: readonly string[];
  readonly constants: readonly NuitkaConstantFact[];
  readonly bytecodeChunk: {
    readonly exists: boolean;
    readonly size: number;
    readonly codeObjectCount: number | null;
  } | null;
  readonly chunks: readonly NuitkaChunkFact[];
  readonly constantsPartial: boolean;
  readonly limitations: readonly string[];
  readonly listingLimitations: readonly string[];
  readonly decodingLimitations: readonly string[];
  readonly limit: NuitkaModuleDecodeLimit | null;
  readonly ceiling: NuitkaModuleDecodeCeiling | null;
};

type NuitkaModuleDecodeCeiling = {
  readonly limit: number;
  readonly unit: string;
  readonly required: number;
};

type NuitkaModuleDecodeLimit = {
  readonly parameter:
    | "artifact_limits.nuitka.module_count"
    | "artifact_limits.nuitka.constant_count"
    | "artifact_limits.nuitka.constant_value_bytes";
  readonly unit: "count" | "bytes";
  readonly maximum: number;
  readonly required: number;
};

type NuitkaModuleDecoderModule = {
  readonly decodeNuitkaConstantsBlob: (
    blob: Buffer,
    options?: {
      readonly declaredCrc32?: number;
      readonly declaredSize?: number;
      readonly limits?: NuitkaModuleDecodeLimits;
      readonly retainedRepresentationBytes?: number;
    },
  ) => Promise<NuitkaModuleDecodeResult>;
};

const loadDecoder = async (): Promise<NuitkaModuleDecoderModule> =>
  (await import(DECODER_SPECIFIER)) as NuitkaModuleDecoderModule;

const LIMITS = {
  module_count: 100,
  constant_count: 100,
  constant_value_bytes: 100,
  constant_nesting_depth: 64,
  representation_bytes: 256 * 1024 * 1024,
};

const chunk = (name: string, part: Buffer): NuitkaFixtureChunk => ({
  name,
  part,
});

const decode = (
  blob: Buffer,
  options?: Parameters<
    NuitkaModuleDecoderModule["decodeNuitkaConstantsBlob"]
  >[1],
): Promise<NuitkaModuleDecodeResult> =>
  loadDecoder().then((module) =>
    module.decodeNuitkaConstantsBlob(blob, options),
  );

const moduleBlobWith = (part: Buffer): Buffer =>
  constantsStream([chunk("m", part)]);

const valuesOf = async (
  constants: readonly NuitkaFixtureConstant[],
): Promise<readonly NuitkaConstantValue[]> => {
  const result = await decode(
    moduleBlobWith(constantValuesChunkPart(constants)),
  );
  expect(result.moduleListing).toBe("decoded");
  expect(result.constantsPartial).toBe(false);
  expect(result.limitations).toEqual([]);
  expect(result.constants.map((fact) => fact.index)).toEqual(
    constants.map((_, index) => index),
  );
  for (const fact of result.constants) {
    expect(fact.decoded).toBe("complete");
    expect(fact.moduleRef).toBe("m");
  }
  return result.constants.map((fact) => fact.value);
};

const text = (value: string): NuitkaFixtureConstant => ({
  kind: "text",
  value,
});

const seven: NuitkaFixtureConstant = { kind: "int", decimal: "7" };

const UNKNOWN_TAG = 0x3f;
const NONE_TAG = 0x6e;
const END_TAG = 0x2e;

const doubleBits = (value: number): string => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return bytes.toString("hex");
};

describe("constants blob chunk stream decoding", () => {
  it("keeps a named builtin with invalid UTF-8 undecoded instead of publishing it complete", async () => {
    const part = rawPart(
      1,
      Buffer.concat([
        Buffer.from([NUITKA_CONST_TAG.builtinNamed]),
        Buffer.from([0xff, 0x00]),
      ]),
    );

    const result = await decode(moduleBlobWith(part));

    expect(result.moduleListing).toBe("decoded");
    expect(result.constantsPartial).toBe(true);
    expect(result.constants).toHaveLength(1);
    expect(result.constants[0]?.decoded).toBe("undecoded");
    expect(result.constants[0]?.value).not.toMatchObject({
      value_kind: "builtin",
    });
    expect(result.limitations.join("\n")).toContain("not valid UTF-8");
  });

  it("decodes a complete stream and reports the bytecode chunk without its content or a code-object count", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const bytecodeContent = Buffer.alloc(48, 0xbc);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(3, bytecodeContent)),
      chunk(NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME, constantValuesChunkPart([])),
      chunk(".files", constantValuesChunkPart([])),
      chunk("hello", constantValuesChunkPart([])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.protection).toBe("open-source");
    expect(result.chunkCount).toBe(4);
    expect(result.bytecodeChunk).not.toBeNull();
    if (result.bytecodeChunk !== null) {
      expect(result.bytecodeChunk.exists).toBe(true);
      expect(result.bytecodeChunk.size).toBe(
        NUITKA_CONSTANTS_VALUE_COUNT_BYTES + bytecodeContent.length + 1,
      );
      expect(result.bytecodeChunk.codeObjectCount).toBeNull();
      expect(Object.keys(result.bytecodeChunk)).toEqual([
        "exists",
        "size",
        "codeObjectCount",
      ]);
    }
    expect(JSON.stringify(result)).not.toContain(
      bytecodeContent.toString("hex"),
    );
    expect(result.limitations.join("\n")).toMatch(/declares 3 values/);
  });

  it("keeps a malformed chunk name unknown instead of publishing U+FFFD", async () => {
    const part = constantValuesChunkPart([]);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(part.length);
    const stream = Buffer.concat([Buffer.from([0xff, 0x00]), size, part]);

    const result = await decode(stream);

    expect(result.moduleListing).toBe("unknown");
    expect(result.chunkCount).toBeNull();
    expect(result.chunks).toEqual([]);
    expect(result.limitations.join("\n")).toContain("not valid UTF-8");
  });

  it("reads a chunk named module_table as an ordinary module", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const part = constantValuesChunkPart([{ kind: "text", value: "kept" }]);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk("module_table", part),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.modules).toEqual(["module_table"]);
    expect(result.chunks.map((fact) => [fact.name, fact.kind])).toEqual([
      [NUITKA_BYTECODE_CHUNK_NAME, "bytecode"],
      ["module_table", "constants"],
    ]);
    expect(result.chunks[1]?.declaredValueCount).toBe(1);
    expect(result.constants.map((fact) => fact.value)).toEqual([
      {
        value_kind: "text",
        text: "kept",
        text_hex: "6b657074",
        text_byte_length: 4,
      },
    ]);
  });

  it("reports a truncated known value as truncated, not as an unknown tag", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const part = constantValuesChunkPart([{ kind: "float", value: 2.5 }]);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk("app.main", part.subarray(0, part.length - 2)),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.constants).toEqual([]);
    expect(result.constantsPartial).toBe(true);
    expect(result.limitations.join("\n")).toMatch(/truncated at offset 3/u);
    expect(result.limitations.join("\n")).not.toMatch(/unknown value tag/u);
  });

  it("rejects an out-of-bounds chunk size instead of inferring a count (13)", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      { name: "bad", part: Buffer.alloc(8), sizeOverride: 0xfffffff0 },
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("unknown");
    expect(result.chunkCount).toBeNull();
    expect(result.limitations.length).toBeGreaterThan(0);
    expect(result.modules).toEqual([]);
  });

  it("rejects duplicate chunk names and keeps the stream unknown (13)", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk("hello", constantValuesChunkPart([])),
      chunk("hello", constantValuesChunkPart([])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("unknown");
    expect(result.limitations.length).toBeGreaterThan(0);
    expect(result.modules).toEqual([]);
  });
});

describe("constants blob real chunk layout", () => {
  it("treats an empty chunk name as the __constants chunk, never as a terminator", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(
        NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
        constantValuesChunkPart([{ kind: "none" }]),
      ),
      chunk("hello", constantValuesChunkPart([{ kind: "bool", value: true }])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.chunkCount).toBe(2);
    expect(
      result.chunks.map((entry) => [entry.name, entry.declaredValueCount]),
    ).toEqual([
      ["", 1],
      ["hello", 1],
    ]);
    expect(result.constants.map((fact) => fact.moduleRef)).toEqual(["hello"]);
    expect(result.limitations.join("\n")).toMatch(
      /__constants chunk declares 1 value/,
    );
  });

  it("walks past the empty-named chunk to every later chunk and leaves values it cannot decode undecoded", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const opaque = Buffer.from([UNKNOWN_TAG]);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1, opaque)),
      chunk(
        NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
        bytecodeChunkPart(2, Buffer.concat([opaque, opaque])),
      ),
      chunk("__main__", bytecodeChunkPart(1, opaque)),
      chunk(".files", bytecodeChunkPart(1, opaque)),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.chunkCount).toBe(4);
    expect(result.chunks.map((entry) => [entry.name, entry.kind])).toEqual([
      [".bytecode", "bytecode"],
      ["", "global-constants"],
      ["__main__", "constants"],
      [".files", "files"],
    ]);
    expect(result.chunks.map((entry) => entry.declaredValueCount)).toEqual([
      null,
      2,
      1,
      1,
    ]);
    expect(
      result.constants.map((fact) => [
        fact.moduleRef,
        fact.decoded,
        fact.value,
      ]),
    ).toEqual([
      ["__main__", "undecoded", { value_kind: "unknown", tag_hex: "3f" }],
    ]);
    expect(result.constantsPartial).toBe(true);
    expect(result.limitations.join("\n")).toMatch(
      /__constants chunk declares 2 values/,
    );
    expect(result.limitations.join("\n")).toMatch(
      /\.files chunk declares 1 value/,
    );
  });

  it("rejects a chunk whose part cannot hold a value count and an end tag", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0, Buffer.alloc(0))),
      {
        name: "tiny",
        part: Buffer.alloc(NUITKA_CONSTANTS_VALUE_COUNT_BYTES, 0x2e),
      },
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("unknown");
    expect(result.chunkCount).toBeNull();
    expect(result.limitations.length).toBeGreaterThan(0);
  });

  it("reports the end tag among the declared values as a chunk that ends early", async () => {
    const result = await decode(
      moduleBlobWith(rawPart(3, Buffer.from([NONE_TAG, END_TAG]))),
    );

    expect(result.moduleListing).toBe("decoded");
    expect(result.constants.map((fact) => [fact.index, fact.decoded])).toEqual([
      [0, "complete"],
    ]);
    expect(result.constantsPartial).toBe(true);
    expect(result.decodingLimitations.join("\n")).toMatch(
      /reaches its end tag at offset 3 after 1 of 3 declared values; the remaining 2 are not decoded/,
    );
  });

  it("reports bytes that remain after the declared values and the end tag", async () => {
    const part = constantValuesChunkPart([{ kind: "none" }]);
    const result = await decode(
      moduleBlobWith(Buffer.concat([part, Buffer.from([0x00])])),
    );

    expect(result.moduleListing).toBe("decoded");
    expect(result.constants.map((fact) => fact.decoded)).toEqual(["complete"]);
    expect(result.constantsPartial).toBe(true);
    expect(result.decodingLimitations.join("\n")).toMatch(
      /2 bytes remain in the constants chunk "m" after the declared 1 values/,
    );
  });
});

describe("constant value decoding: scalars and text", () => {
  it("decodes text/bytes/int/float/bool/none with order and offsets", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          { kind: "none" },
          { kind: "bool", value: true },
          { kind: "int", decimal: "340282366920938463463374607431768211456" },
          { kind: "float", value: 2.5 },
          { kind: "text", value: "héllo" },
          { kind: "bytes", value: Buffer.from([1, 2, 3]) },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.constants).toHaveLength(6);
    const byIndex = new Map(result.constants.map((c) => [c.index, c]));
    expect(byIndex.get(0)?.value).toEqual({ value_kind: "none" });
    expect(byIndex.get(0)?.moduleRef).toBe("hello");
    expect(byIndex.get(1)?.value).toEqual({
      value_kind: "bool",
      bool_value: true,
    });
    expect(byIndex.get(2)?.value).toEqual({
      value_kind: "int",
      integer_decimal: "340282366920938463463374607431768211456",
    });
    expect(byIndex.get(3)?.value).toEqual({
      value_kind: "float",
      float_value: 2.5,
      float_bits_hex: doubleBits(2.5),
      float_special: null,
    });
    expect(byIndex.get(4)?.value).toEqual({
      value_kind: "text",
      text: "héllo",
      text_hex: Buffer.from("héllo", "utf8").toString("hex"),
      text_byte_length: Buffer.from("héllo", "utf8").length,
    });
    expect(byIndex.get(5)?.value).toEqual({
      value_kind: "bytes",
      bytes_hex: "010203",
      bytes_length: 3,
    });
    for (const fact of result.constants) {
      expect(fact.decoded).toBe("complete");
      expect(fact.repeatsPrevious).toBe(false);
      expect(Number.isInteger(fact.sourceOffset)).toBe(true);
    }
    const offsets = result.constants.map((c) => c.sourceOffset);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
  });

  it("reads every text form as the same text", async () => {
    expect(
      await valuesOf([
        text(""),
        text("a"),
        text("main"),
        text("hello world"),
        text("a\0b"),
      ]),
    ).toEqual([
      { value_kind: "text", text: "", text_hex: "", text_byte_length: 0 },
      { value_kind: "text", text: "a", text_hex: "61", text_byte_length: 1 },
      {
        value_kind: "text",
        text: "main",
        text_hex: "6d61696e",
        text_byte_length: 4,
      },
      {
        value_kind: "text",
        text: "hello world",
        text_hex: Buffer.from("hello world").toString("hex"),
        text_byte_length: 11,
      },
      {
        value_kind: "text",
        text: "a\0b",
        text_hex: "610062",
        text_byte_length: 3,
      },
    ]);
  });

  it("keeps text whose UTF-8 is not strictly decodable as null text with exact bytes", async () => {
    expect(
      await valuesOf([
        {
          kind: "raw-text",
          form: "zero-terminated",
          bytes: Buffer.from("eda080", "hex"),
        },
        {
          kind: "raw-text",
          form: "attribute-name",
          bytes: Buffer.from([0xff, 0xfe, 0x41]),
        },
        {
          kind: "raw-text",
          form: "length-prefixed",
          bytes: Buffer.from([0xc3, 0x28]),
        },
      ]),
    ).toEqual([
      {
        value_kind: "text",
        text: null,
        text_hex: "eda080",
        text_byte_length: 3,
      },
      {
        value_kind: "text",
        text: null,
        text_hex: "fffe41",
        text_byte_length: 3,
      },
      { value_kind: "text", text: null, text_hex: "c328", text_byte_length: 2 },
    ]);
  });
});

describe("constant value decoding: long text, bytes and integers", () => {
  it("keeps a leading byte-order mark as content and reads a multi-byte length", async () => {
    const long = "x".repeat(300);
    expect(
      await valuesOf([
        {
          kind: "raw-text",
          form: "zero-terminated",
          bytes: Buffer.from("efbbbf23", "hex"),
        },
        { kind: "raw-text", form: "length-prefixed", bytes: Buffer.from(long) },
      ]),
    ).toEqual([
      {
        value_kind: "text",
        text: "\ufeff#",
        text_hex: "efbbbf23",
        text_byte_length: 4,
      },
      {
        value_kind: "text",
        text: long,
        text_hex: Buffer.from(long).toString("hex"),
        text_byte_length: 300,
      },
    ]);
  });

  it("reads every bytes form, a bytearray and raw blob data", async () => {
    const nulBearing = Buffer.from([0x41, 0x00, 0x42]);
    expect(
      await valuesOf([
        { kind: "bytes", value: Buffer.from([0x7f]) },
        { kind: "bytes", value: Buffer.from("ab") },
        { kind: "bytes", value: nulBearing },
        { kind: "bytearray", value: nulBearing },
        { kind: "blob-data", value: Buffer.alloc(4, 0x5a) },
      ]),
    ).toEqual([
      { value_kind: "bytes", bytes_hex: "7f", bytes_length: 1 },
      { value_kind: "bytes", bytes_hex: "6162", bytes_length: 2 },
      { value_kind: "bytes", bytes_hex: "410042", bytes_length: 3 },
      { value_kind: "bytearray", bytes_hex: "410042", bytes_length: 3 },
      { value_kind: "blob-data", data_hex: "5a5a5a5a", data_length: 4 },
    ]);
  });

  it("reads small and large integers of either sign across limb counts", async () => {
    const magnitudes = [
      0n,
      1n,
      (1n << 31n) - 2n,
      (1n << 31n) - 1n,
      (1n << 62n) + 12345n,
      (1n << 93n) - 5n,
      1n << 124n,
      (1n << 155n) + 7n,
      (1n << 217n) * 3n + 1n,
      (1n << 279n) - 1n,
    ];
    const decimals = [...magnitudes, ...magnitudes.map((value) => -value)].map(
      (value) => value.toString(),
    );

    expect(
      await valuesOf(
        decimals.map((integer_decimal) => ({
          kind: "int" as const,
          decimal: integer_decimal,
        })),
      ),
    ).toEqual(
      decimals.map((integer_decimal) => ({
        value_kind: "int",
        integer_decimal,
      })),
    );
  });
});

describe("constant value decoding: floats and complex numbers", () => {
  it("names the special floats and carries their canonical bits", async () => {
    type NuitkaFloatFact = Extract<
      NuitkaConstantValue,
      { value_kind: "float" }
    >;
    const [
      positiveZero,
      negativeZero,
      positiveNan,
      negativeNan,
      infinity,
      negativeInfinity,
    ] = (await valuesOf([
      { kind: "float-special", index: 0 },
      { kind: "float-special", index: 1 },
      { kind: "float-special", index: 2 },
      { kind: "float-special", index: 3 },
      { kind: "float-special", index: 4 },
      { kind: "float-special", index: 5 },
    ])) as [
      NuitkaFloatFact,
      NuitkaFloatFact,
      NuitkaFloatFact,
      NuitkaFloatFact,
      NuitkaFloatFact,
      NuitkaFloatFact,
    ];
    expect([positiveZero.float_value, negativeZero.float_value]).toEqual([
      0, -0,
    ]);
    for (const value of [positiveNan, negativeNan, infinity, negativeInfinity])
      expect(value.float_value).toBeNull();
    for (const [value, expected] of [
      [positiveZero, 0],
      [negativeZero, -0],
      [infinity, Number.POSITIVE_INFINITY],
      [negativeInfinity, Number.NEGATIVE_INFINITY],
    ] as const) {
      const bits = Buffer.from(value.float_bits_hex, "hex");
      expect(bits.length).toBe(8);
      expect(Object.is(bits.readDoubleLE(0), expected)).toBe(true);
    }
    expect([
      positiveZero.float_bits_hex,
      negativeZero.float_bits_hex,
      infinity.float_bits_hex,
      negativeInfinity.float_bits_hex,
    ]).toEqual([
      doubleBits(0),
      doubleBits(-0),
      doubleBits(Number.POSITIVE_INFINITY),
      doubleBits(Number.NEGATIVE_INFINITY),
    ]);
    for (const [value, bits] of [
      [positiveNan, "000000000000f87f"],
      [negativeNan, "000000000000f8ff"],
    ] as const) {
      expect(value.float_bits_hex).toBe(bits);
      expect(Number.isNaN(Buffer.from(bits, "hex").readDoubleLE(0))).toBe(true);
    }
    const double = (value: number): Buffer => {
      const bytes = Buffer.alloc(8);
      bytes.writeDoubleLE(value);
      return bytes;
    };
    const raw = await decode(
      moduleBlobWith(
        rawPart(
          2,
          Buffer.concat([
            Buffer.from([0x66]),
            double(Number.NaN),
            Buffer.from([0x66]),
            double(Number.POSITIVE_INFINITY),
          ]),
        ),
      ),
    );
    expect(raw.constants.map((fact) => fact.value)).toEqual([
      {
        value_kind: "float",
        float_value: null,
        float_bits_hex: doubleBits(Number.NaN),
        float_special: null,
      },
      {
        value_kind: "float",
        float_value: null,
        float_bits_hex: doubleBits(Number.POSITIVE_INFINITY),
        float_special: null,
      },
    ]);
  });

  it("reads a complex number by its bits and by its special parts", async () => {
    expect(
      await valuesOf([
        { kind: "complex", real: 1.5, imag: -2.25 },
        { kind: "complex", real: 0, imag: -2.25 },
      ]),
    ).toEqual([
      {
        value_kind: "complex",
        real: {
          float_value: 1.5,
          float_bits_hex: doubleBits(1.5),
          float_special: null,
        },
        imag: {
          float_value: -2.25,
          float_bits_hex: doubleBits(-2.25),
          float_special: null,
        },
      },
      {
        value_kind: "complex",
        real: {
          float_value: 0,
          float_bits_hex: "0000000000000000",
          float_special: "positive-zero",
        },
        imag: {
          float_value: -2.25,
          float_bits_hex: doubleBits(-2.25),
          float_special: null,
        },
      },
    ]);
  });
});

describe("constant value decoding: containers are counted, never expanded", () => {
  it("reports containers as type and count only, never expanded content", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          {
            kind: "container",
            container: "tuple",
            elementCount: 3,
            elements: [
              { kind: "int", decimal: "1" },
              { kind: "int", decimal: "2" },
              { kind: "int", decimal: "3" },
            ],
          },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.constants).toHaveLength(1);
    expect(result.constants[0]?.value).toEqual({
      value_kind: "container",
      container_kind: "tuple",
      element_count: 3,
    });
    expect(
      result.constants.filter((c) => c.value.value_kind === "int"),
    ).toHaveLength(0);
  });

  it("keeps deeply nested containers as a truncated fact", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const deepElement = (depth: number): NuitkaFixtureConstant =>
      depth === 0
        ? { kind: "int", decimal: "7" }
        : {
            kind: "container",
            container: "list",
            elementCount: 1,
            elements: [deepElement(depth - 1)],
          };
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          {
            kind: "container",
            container: "list",
            elementCount: 1,
            elements: [deepElement(64)],
          },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.constants).toHaveLength(1);
    expect(result.constants[0]?.decoded).not.toBe("complete");
    expect(result.limitations.length).toBeGreaterThan(0);
  });
});

describe("constant value decoding: every tag, and unknown tags", () => {
  it("reads a value for every tag of the 4.3.5 table", async () => {
    const NONE = 0x6e;
    const ZERO_DOUBLE = Buffer.alloc(8);
    const operands: ReadonlyMap<number, Buffer> = new Map([
      [0x70, Buffer.alloc(0)],
      [0x6e, Buffer.alloc(0)],
      [0x74, Buffer.alloc(0)],
      [0x46, Buffer.alloc(0)],
      [0x54, Buffer.from([0x00])],
      [0x4c, Buffer.from([0x00])],
      [0x44, Buffer.from([0x00])],
      [0x53, Buffer.from([0x00])],
      [0x50, Buffer.from([0x00])],
      [0x65, Buffer.from([0x00])],
      [0x6c, Buffer.from([0x01])],
      [0x71, Buffer.from([0x01])],
      [0x67, Buffer.from([0x01, 0x05])],
      [0x47, Buffer.from([0x01, 0x05])],
      [0x69, Buffer.from([0x01])],
      [0x49, Buffer.from([0x01])],
      [0x5a, Buffer.from([0x00])],
      [0x66, ZERO_DOUBLE],
      [0x73, Buffer.alloc(0)],
      [0x77, Buffer.from([0x61])],
      [0x76, Buffer.from([0x01, 0x61])],
      [0x75, Buffer.from([0x61, 0x00])],
      [0x61, Buffer.from([0x61, 0x00])],
      [0x62, Buffer.from([0x01, 0x41])],
      [0x63, Buffer.from([0x41, 0x00])],
      [0x64, Buffer.from([0x41])],
      [0x42, Buffer.from([0x01, 0x41])],
      [0x3a, Buffer.from([NONE, NONE, NONE])],
      [0x3b, Buffer.from([NONE, NONE, NONE])],
      [0x4a, Buffer.from([0x5a, 0x00, 0x5a, 0x00])],
      [0x6a, Buffer.alloc(16)],
      [0x4d, Buffer.from([0x00])],
      [0x51, Buffer.from([0x00])],
      [0x58, Buffer.from([0x01, 0x41])],
      [0x41, Buffer.from([NONE, NONE])],
      [0x48, Buffer.from([NONE])],
      [0x4f, Buffer.from("len\0", "latin1")],
      [0x45, Buffer.from("A\0", "latin1")],
      [0x43, Buffer.from([0x00, 0x77, 0x66, 0x00, 0x54, 0x00, 0x00])],
      [0x4b, Buffer.from([0x00])],
      [0x57, Buffer.from([0x00, 0x77, 0x43, 0x00, 0x54, 0x00])],
      [0x59, Buffer.from([0x00, 0x00, 0x54, 0x00])],
    ]);
    const { NUITKA_CONST_TAG } = await import("./NuitkaWireFormat.js");
    const tags = new Set(Object.values(NUITKA_CONST_TAG));
    tags.delete(NUITKA_CONST_TAG.end);
    expect([...operands.keys()].sort((left, right) => left - right)).toEqual(
      [...tags].sort((left, right) => left - right),
    );

    for (const [tag, operand] of operands) {
      const count = tag === 0x70 ? 2 : 1;
      const bytes =
        tag === 0x70
          ? Buffer.from([NONE, tag])
          : Buffer.concat([Buffer.from([tag]), operand]);
      const result = await decode(moduleBlobWith(rawPart(count, bytes)));
      expect(
        result.constants.map((fact) => fact.decoded),
        `tag 0x${tag.toString(16)}`,
      ).toEqual(Array.from({ length: count }, () => "complete"));
      expect(result.limitations, `tag 0x${tag.toString(16)}`).toEqual([]);
    }
  });

  it("stops at an unknown tag, keeps decoded facts, and leaves the rest undecoded", async () => {
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          { kind: "int", decimal: "1" },
          { kind: "unknown", tag: UNKNOWN_TAG },
          { kind: "int", decimal: "2" },
        ]),
      ),
    ]);

    const result = await decode(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.constants).toHaveLength(2);
    expect(result.constants[1]).toMatchObject({
      index: 1,
      decoded: "undecoded",
      value: { value_kind: "unknown", tag_hex: "3f" },
      repeatsPrevious: false,
    });
    expect(result.constantsPartial).toBe(true);
    expect(result.decodingLimitations.join("\n")).toMatch(
      /stopped at unknown value tag 0x3f at offset 4/,
    );
    expect(result.constants.filter((c) => c.index > 1)).toHaveLength(0);
  });
});

describe("constant value decoding: containers and repeated values", () => {
  it("reads every container kind as kind and element count", async () => {
    expect(
      (
        await valuesOf([
          {
            kind: "container",
            container: "list",
            elements: [text("a"), text("b")],
          },
          { kind: "container", container: "set", elements: [] },
          { kind: "container", container: "frozenset", elements: [text("c")] },
          {
            kind: "container",
            container: "dict",
            elements: [text("k"), text("v"), text("k2"), text("v2")],
          },
          {
            kind: "container",
            container: "frozendict",
            elements: [text("k"), text("v")],
          },
          {
            kind: "container",
            container: "slice",
            elements: [seven, seven, seven],
          },
          {
            kind: "container",
            container: "range",
            elements: [seven, seven, seven],
          },
          {
            kind: "container",
            container: "generic-alias",
            elements: [text("list"), text("T")],
          },
          {
            kind: "container",
            container: "union-type",
            elements: [text("int")],
          },
        ])
      ).map((value) =>
        value.value_kind === "container"
          ? [value.container_kind, value.element_count]
          : null,
      ),
    ).toEqual([
      ["list", 2],
      ["set", 0],
      ["frozenset", 1],
      ["dict", 2],
      ["frozendict", 1],
      ["slice", 3],
      ["range", 3],
      ["generic-alias", 2],
      ["union-type", 1],
    ]);
  });

  it("reads a previous tag as the value in the slot before it", async () => {
    const result = await decode(
      moduleBlobWith(
        constantValuesChunkPart([
          text("main"),
          { kind: "previous" },
          { kind: "int", decimal: "5" },
          { kind: "previous" },
          {
            kind: "container",
            container: "tuple",
            elements: [{ kind: "int", decimal: "1" }, { kind: "previous" }],
          },
        ]),
      ),
    );

    expect(result.constantsPartial).toBe(false);
    expect(
      result.constants.map((fact) => [fact.repeatsPrevious, fact.value]),
    ).toEqual([
      [
        false,
        {
          value_kind: "text",
          text: "main",
          text_hex: "6d61696e",
          text_byte_length: 4,
        },
      ],
      [
        true,
        {
          value_kind: "text",
          text: "main",
          text_hex: "6d61696e",
          text_byte_length: 4,
        },
      ],
      [false, { value_kind: "int", integer_decimal: "5" }],
      [true, { value_kind: "int", integer_decimal: "5" }],
      [
        false,
        { value_kind: "container", container_kind: "tuple", element_count: 2 },
      ],
    ]);
  });

  it("refuses a previous tag that starts a sequence", async () => {
    const result = await decode(
      moduleBlobWith(
        constantValuesChunkPart([{ kind: "previous" }, { kind: "none" }]),
      ),
    );

    expect(
      result.constants.map((fact) => [fact.index, fact.decoded, fact.value]),
    ).toEqual([[0, "undecoded", { value_kind: "unknown", tag_hex: "70" }]]);
    expect(result.constantsPartial).toBe(true);
    expect(result.decodingLimitations.join("\n")).toMatch(
      /the previous tag has no value before it/,
    );
  });
});

describe("constant value decoding: builtins and code objects", () => {
  it("reads indexed and named builtins", async () => {
    expect(
      await valuesOf([
        { kind: "builtin-anon", index: 0 },
        { kind: "builtin-anon", index: 10 },
        { kind: "builtin-anon", index: 9 },
        { kind: "builtin-special", index: 2 },
        { kind: "builtin-named", name: "len" },
        { kind: "builtin-exception", name: "TypeError" },
      ]),
    ).toEqual([
      {
        value_kind: "builtin",
        reference: "anonymous",
        index: 0,
        name: "type(None)",
      },
      {
        value_kind: "builtin",
        reference: "anonymous",
        index: 10,
        name: "types.UnionType",
      },
      { value_kind: "builtin", reference: "anonymous", index: 9, name: null },
      {
        value_kind: "builtin",
        reference: "special",
        index: 2,
        name: "sys.version_info",
      },
      { value_kind: "builtin", reference: "named", index: null, name: "len" },
      {
        value_kind: "builtin",
        reference: "exception",
        index: null,
        name: "TypeError",
      },
    ]);
  });

  it("reads every code object kind with the fields its flags announce", async () => {
    const values = await valuesOf([
      {
        kind: "code-object",
        codeKind: "function",
        name: "inner",
        line: 12,
        variableNames: ["self", "x"],
        argumentCount: 2,
        qualnamePrefix: "Outer",
        freeVariableNames: ["cell"],
        keywordOnlyCount: 1,
        positionalOnlyCount: 2,
        flags: 0x40 | 0x80,
      },
      {
        kind: "code-object",
        codeKind: "function",
        name: "left",
        line: 2,
        argumentCount: 1,
        positionalOnlyCount: 1,
        flags: 0x40,
      },
      {
        kind: "code-object",
        codeKind: "class",
        name: "MyClass",
        line: 3,
        flags: 0x40,
      },
      {
        kind: "code-object",
        codeKind: "generator-expression",
        line: 7,
        variableNames: [".0"],
        freeVariableNames: ["y"],
        flags: 0x10,
      },
      { kind: "code-object", codeKind: "module", flags: 0x80000000 },
      text("after"),
    ]);
    const absent = {
      keyword_only_count: 0,
      positional_only_count: 0,
      qualname: null,
      free_variable_count: null,
    };

    expect(values[0]).toEqual({
      value_kind: "code-object",
      code_kind: "function",
      name: "inner",
      line_number: 12,
      variable_count: 2,
      argument_count: 2,
      keyword_only_count: 1,
      positional_only_count: 2,
      qualname: "Outer.inner",
      free_variable_count: 1,
      flags: [
        "qualname",
        "free-vars",
        "kw-only",
        "pos-only",
        "optimized",
        "newlocals",
      ],
    });
    expect(values[1]).toEqual({
      value_kind: "code-object",
      code_kind: "function",
      name: "left",
      line_number: 2,
      variable_count: 0,
      argument_count: 1,
      keyword_only_count: 0,
      positional_only_count: 1,
      qualname: null,
      free_variable_count: null,
      flags: ["pos-only", "optimized"],
    });
    expect(values[2]).toEqual({
      value_kind: "code-object",
      code_kind: "class",
      name: "MyClass",
      line_number: 3,
      variable_count: 0,
      argument_count: 0,
      ...absent,
      flags: ["optimized"],
    });
    expect(values[3]).toEqual({
      value_kind: "code-object",
      code_kind: "generator-expression",
      name: "<genexpr>",
      line_number: 7,
      variable_count: 1,
      argument_count: 1,
      keyword_only_count: 0,
      positional_only_count: 0,
      qualname: null,
      free_variable_count: 1,
      flags: ["free-vars", "generator"],
    });
    expect(values[4]).toEqual({
      value_kind: "code-object",
      code_kind: "module",
      name: "<module>",
      line_number: 1,
      variable_count: null,
      argument_count: 0,
      ...absent,
      flags: ["flag-0x80000000"],
    });
    expect(values[5]).toEqual({
      value_kind: "text",
      text: "after",
      text_hex: Buffer.from("after").toString("hex"),
      text_byte_length: 5,
    });
  });
});

describe("constant value decoding: code object defaults and corrupt operands", () => {
  it("leaves a code object without optional fields at its defaults", async () => {
    expect(
      await valuesOf([
        { kind: "code-object", codeKind: "function", name: "f", line: 1 },
      ]),
    ).toEqual([
      {
        value_kind: "code-object",
        code_kind: "function",
        name: "f",
        line_number: 1,
        variable_count: 0,
        argument_count: 0,
        keyword_only_count: 0,
        positional_only_count: 0,
        qualname: null,
        free_variable_count: null,
        flags: [],
      },
    ]);
  });

  it("stops a chunk at a known tag whose operand breaks the rules", async () => {
    const int: NuitkaFixtureConstant = { kind: "int", decimal: "1" };
    const cases: readonly (readonly [Buffer, RegExp, string])[] = [
      [
        Buffer.from([0x5a, 0x07]),
        /special float index 7 is outside the 4.3.5 table/,
        "5a",
      ],
      [
        Buffer.concat([
          Buffer.from([0x4a]),
          constantBytes(int),
          Buffer.from([0x5a, 0x00]),
        ]),
        /parts of a special complex number are not floats/,
        "4a",
      ],
      [
        Buffer.concat([Buffer.from([0x43, 0x00]), constantBytes(int)]),
        /code object name is not valid UTF-8 text/,
        "43",
      ],
      [
        Buffer.concat([
          Buffer.from([0x43, 0x00]),
          constantBytes(text("f")),
          Buffer.from([0x00]),
          constantBytes(int),
        ]),
        /code object variable names are not a container/,
        "43",
      ],
      [
        Buffer.concat([
          Buffer.from([0x6c]),
          Buffer.alloc(11, 0x80),
          Buffer.from([0x00]),
        ]),
        /variable-length integer exceeds 64 bits/,
        "6c",
      ],
      [
        Buffer.from([0x54, 0x01, UNKNOWN_TAG]),
        /unknown value tag 0x3f at offset 5/,
        "54",
      ],
    ];

    for (const [value, note, tagHex] of cases) {
      const result = await decode(
        moduleBlobWith(
          rawPart(
            3,
            Buffer.concat([
              Buffer.from([NONE_TAG]),
              value,
              Buffer.from([NONE_TAG]),
            ]),
          ),
        ),
      );
      const label = value.toString("hex");
      expect(
        result.constants.map((fact) => [
          fact.index,
          fact.decoded,
          fact.sourceOffset,
          fact.value,
        ]),
        label,
      ).toEqual([
        [0, "complete", 2, { value_kind: "none" }],
        [1, "undecoded", 3, { value_kind: "unknown", tag_hex: tagHex }],
      ]);
      expect(result.constantsPartial, label).toBe(true);
      expect(result.decodingLimitations.join("\n"), label).toMatch(note);
    }
  });

  it("stops a chain of compound tags without unbounded recursion", async () => {
    const result = await decode(
      moduleBlobWith(rawPart(1, Buffer.alloc(400_000, 0x4a))),
    );

    expect(
      result.constants.map((fact) => [fact.index, fact.decoded, fact.value]),
    ).toEqual([[0, "undecoded", { value_kind: "unknown", tag_hex: "4a" }]]);
    expect(result.constantsPartial).toBe(true);
    expect(result.decodingLimitations.join("\n")).toMatch(
      /stopped at offset 3: the parts of a special complex number are not floats/,
    );
  });
});

describe("constant representation budget", () => {
  const LARGE_TEXT: NuitkaFixtureConstant = {
    kind: "text",
    value: "x".repeat(300),
  };
  const VALUE_ALLOWANCE = { ...LIMITS, constant_value_bytes: 65536 };

  it("charges a repeated value again each time it is published", async () => {
    const values = [
      LARGE_TEXT,
      { kind: "previous" } as const,
      { kind: "previous" } as const,
      { kind: "previous" } as const,
    ];
    const within = await decode(
      moduleBlobWith(constantValuesChunkPart(values)),
      {
        limits: { ...VALUE_ALLOWANCE, representation_bytes: 4000 },
      },
    );

    expect(within.limit).toBeNull();
    expect(within.constantsPartial).toBe(false);
    expect(within.constants.map((fact) => fact.repeatsPrevious)).toEqual([
      false,
      true,
      true,
      true,
    ]);

    const beyond = await decode(
      moduleBlobWith(constantValuesChunkPart(values)),
      {
        limits: { ...VALUE_ALLOWANCE, representation_bytes: 3000 },
      },
    );

    expect(beyond.constants.map((fact) => fact.index)).toEqual([0, 1, 2]);
    expect(beyond.limit).toEqual({
      parameter: "artifact_limits.nuitka.representation_bytes",
      unit: "bytes",
      maximum: 3000,
      required: expect.any(Number),
    });
    expect(beyond.limit?.required ?? 0).toBeGreaterThan(3000);
    expect(beyond.constantsPartial).toBe(true);
  });

  it("shares the allowance with what the caller already retained", async () => {
    const result = await decode(
      moduleBlobWith(constantValuesChunkPart([LARGE_TEXT])),
      {
        limits: { ...VALUE_ALLOWANCE, representation_bytes: 500 },
        retainedRepresentationBytes: 480,
      },
    );

    expect(result.limit?.parameter).toBe(
      "artifact_limits.nuitka.representation_bytes",
    );
    expect(result.limit?.required ?? 0).toBeGreaterThan(500);
  });

  it("does not charge values that belong to no module", async () => {
    const result = await decode(
      constantsStream([
        chunk(
          NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
          constantValuesChunkPart([LARGE_TEXT]),
        ),
        chunk("m", constantValuesChunkPart([text("hi")])),
      ]),
      { limits: { ...VALUE_ALLOWANCE, representation_bytes: 1000 } },
    );

    expect(result.limit).toBeNull();
    expect(result.constantsPartial).toBe(false);
    expect(result.constants.map((fact) => fact.value)).toEqual([
      { value_kind: "text", text: "hi", text_hex: "6869", text_byte_length: 2 },
    ]);
  });

  it("charges container elements only as their kind and count", async () => {
    const big: NuitkaFixtureConstant = {
      kind: "text",
      value: "y".repeat(60_000),
    };
    const result = await decode(
      moduleBlobWith(
        constantValuesChunkPart([
          { kind: "container", container: "tuple", elements: [big, big, big] },
        ]),
      ),
      { limits: { ...VALUE_ALLOWANCE, representation_bytes: 2000 } },
    );

    expect(result.limit).toBeNull();
    expect(result.constants.map((fact) => fact.value)).toEqual([
      { value_kind: "container", container_kind: "tuple", element_count: 3 },
    ]);
  });
});

describe("inventory aggregation facts (chunks, value hex)", () => {
  it("reports chunk facts with blob-relative offsets, kinds, and declared counts", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const values = constantValuesChunkPart([
      { kind: "int", decimal: "42" },
      { kind: "text", value: "hi" },
    ]);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(2)),
      chunk(NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME, constantValuesChunkPart([])),
      chunk("hello", values),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.chunkCount).toBe(3);
    expect(result.chunks).toHaveLength(3);
    const [bytecode, globalChunk, valuesChunk] = result.chunks;
    expect(bytecode).toMatchObject({
      name: NUITKA_BYTECODE_CHUNK_NAME,
      kind: "bytecode",
      offset: NUITKA_BYTECODE_CHUNK_NAME.length + 1 + 4,
      declaredValueCount: null,
    });
    expect(globalChunk).toMatchObject({
      name: NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
      kind: "global-constants",
      declaredValueCount: 0,
    });
    expect(valuesChunk).toMatchObject({
      name: "hello",
      kind: "constants",
      declaredValueCount: 2,
    });
    expect(valuesChunk?.offset).toBeGreaterThan(globalChunk?.offset ?? 0);
    expect(globalChunk?.offset).toBeGreaterThan(bytecode?.offset ?? 0);
    expect(bytecode?.size).toBe(NUITKA_CONSTANTS_VALUE_COUNT_BYTES + 64 + 1);
  });

  it("keeps exact byte representations for text/bytes/float values", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          { kind: "text", value: "héllo" },
          { kind: "bytes", value: Buffer.from([1, 2, 3]) },
          { kind: "float", value: 2.5 },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    const byKind = new Map(
      result.constants.map((c) => [c.value.value_kind, c.value]),
    );
    expect(byKind.get("text")).toEqual({
      value_kind: "text",
      text: "héllo",
      text_hex: Buffer.from("héllo", "utf8").toString("hex"),
      text_byte_length: Buffer.from("héllo", "utf8").length,
    });
    expect(byKind.get("bytes")).toEqual({
      value_kind: "bytes",
      bytes_hex: "010203",
      bytes_length: 3,
    });
    expect(byKind.get("float")).toEqual({
      value_kind: "float",
      float_value: 2.5,
      float_bits_hex: doubleBits(2.5),
      float_special: null,
    });
  });

  it("keeps chunk facts empty and the listing unknown on a stream that cannot be fully parsed", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();

    const result = await decodeNuitkaConstantsBlob(
      truncatedConstantsBlobBody(),
    );

    expect(result.chunks).toEqual([]);
    expect(result.modules).toEqual([]);
    expect(result.moduleListing).toBe("unknown");
  });
});

describe("protection and incomplete-stream fail-closed", () => {
  it("reports a blob whose stream cannot be parsed as open-source, with no chunk count", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const body = truncatedConstantsBlobBody();

    const result = await decodeNuitkaConstantsBlob(body, {
      declaredCrc32: fixtureCrc32(body),
      declaredSize: body.length,
    });

    expect(result.protection).toBe("open-source");
    expect(result.crcStatus).toBe("verified");
    expect(result.chunkCount).toBeNull();
    expect(result.moduleListing).toBe("unknown");
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
    expect(result.limitations.join("\n")).toMatch(/chunk/i);
  });

  it("refuses to publish content for the synthetic commercial protection marker", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const blob = commercialProtectedConstantsBlob();
    const body = blob.subarray(8);
    const declaredSize = body.readUInt32LE(4);

    const result = await decodeNuitkaConstantsBlob(body, {
      declaredCrc32: blob.readUInt32LE(0),
      declaredSize,
    });

    expect(result.protection).toBe("commercial-data-hiding");
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
    expect(result.bytecodeChunk).toBeNull();
    expect(result.limitations.length).toBeGreaterThan(0);
  });

  it("decodes the module-mode empty .bytecode chunk once the blob is bounded at its record end", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const blob = constantsChunkRecord(
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0, Buffer.alloc(0))),
    );

    const result = await decodeNuitkaConstantsBlob(blob);

    expect(result.moduleListing).toBe("decoded");
    expect(result.crcStatus).toBe("absent");
    expect(result.chunkCount).toBe(1);
    expect(result.bytecodeChunk).toEqual({
      exists: true,
      size: NUITKA_CONSTANTS_VALUE_COUNT_BYTES + 1,
      codeObjectCount: null,
    });
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
  });

  it("stays unknown when carrier bytes follow the last chunk inside the blob span", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();

    const result = await decodeNuitkaConstantsBlob(emptyBytecodeChunkRegion());

    expect(result.moduleListing).toBe("unknown");
    expect(result.crcStatus).toBe("absent");
    expect(result.chunkCount).toBeNull();
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
    expect(result.limitations.length).toBeGreaterThan(0);
  });

  it("stays unknown for an empty blob without fabricating facts", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();

    const result = await decodeNuitkaConstantsBlob(Buffer.alloc(0));

    expect(result.moduleListing).toBe("unknown");
    expect(result.chunkCount).toBeNull();
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
  });

  it("does not decrypt the commercial payload even with header facts present", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const blob = constantsBlobWithHeader(commercialProtectedConstantsBlob());

    const result = await decodeNuitkaConstantsBlob(blob.subarray(8), {
      declaredCrc32: blob.readUInt32LE(0),
      declaredSize: blob.readUInt32LE(4),
    });

    expect(result.protection).toBe("commercial-data-hiding");
    expect(result.crcStatus).toBe("verified");
    expect(result.constants).toEqual([]);
  });
});

const none = (): NuitkaFixtureConstant => ({ kind: "none" });
const list = (
  elements: readonly NuitkaFixtureConstant[],
): NuitkaFixtureConstant => ({
  kind: "container",
  container: "list",
  elementCount: elements.length,
  elements,
});

describe("constants blob decode limits: admission", () => {
  it("stops at module_count before decoding values when module chunks outnumber it", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0)),
      chunk("m.a", constantValuesChunkPart([none()])),
      chunk("m.b", constantValuesChunkPart([none()])),
      chunk("m.c", constantValuesChunkPart([none()])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, module_count: 2 },
    });

    expect(result.limit).toEqual({
      parameter: "artifact_limits.nuitka.module_count",
      unit: "count",
      maximum: 2,
      required: 3,
    });
    expect(result.constants).toEqual([]);
  });

  it("stops the chunk walk at module_count instead of materializing every record", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream(
      Array.from({ length: 300 }, (_, index) =>
        chunk(`m${index}`, constantValuesChunkPart([none()])),
      ),
    );

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, module_count: 5 },
    });

    expect(result.limit).toMatchObject({
      parameter: "artifact_limits.nuitka.module_count",
      maximum: 5,
    });
    expect(result.chunks).toEqual([]);
    expect(result.chunkCount).toBeNull();
  });

  it("stops at constant_count before decoding the chunk that exceeds it", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk("m.a", constantValuesChunkPart(Array.from({ length: 60 }, none))),
      chunk("m.b", constantValuesChunkPart(Array.from({ length: 60 }, none))),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, constant_count: 100 },
    });

    expect(result.limit).toEqual({
      parameter: "artifact_limits.nuitka.constant_count",
      unit: "count",
      maximum: 100,
      required: 120,
    });
  });

  it("stops at constant_value_bytes for one oversized text value", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(
        "m",
        constantValuesChunkPart([{ kind: "text", value: "x".repeat(101) }]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, constant_value_bytes: 100 },
    });

    expect(result.limit).toEqual({
      parameter: "artifact_limits.nuitka.constant_value_bytes",
      unit: "bytes",
      maximum: 100,
      required: 101,
    });
  });

  it("groups its notes by the fact they qualify and publishes each once", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(
        "m",
        constantValuesChunkPart([{ kind: "unknown", tag: UNKNOWN_TAG }]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      declaredSize: stream.length + 1,
    });

    expect(result.listingLimitations).toEqual([]);
    expect(result.decodingLimitations).toHaveLength(1);
    expect(result.decodingLimitations[0]).toMatch(/unknown value tag/);
    expect(result.limitations).toEqual([
      expect.stringMatching(/contradicts the blob length/),
      result.decodingLimitations[0],
    ]);
  });
});

describe("constants blob decode limits: integers and nesting", () => {
  const integerBeyondTheCeiling = (limbs: number): Buffer => {
    const body = Buffer.alloc(limbs * 3);
    for (let index = 0; index < limbs; index += 1)
      body.set([0xff, 0xff, 0x07], index * 3);
    return Buffer.concat([Buffer.from([0x67]), uleb(limbs), body]);
  };

  it("stops at the fixed integer digit ceiling instead of converting", async () => {
    const result = await decode(
      moduleBlobWith(rawPart(1, integerBeyondTheCeiling(112_368))),
    );

    expect(result.constants).toEqual([]);
    expect(result.limit).toBeNull();
    expect(result.ceiling).toEqual({
      limit: NUITKA_CONST_INT_MAX_DECIMAL_DIGITS,
      unit: "digits",
      required: expect.any(Number),
    });
    expect(result.ceiling?.required ?? 0).toBeGreaterThan(
      NUITKA_CONST_INT_MAX_DECIMAL_DIGITS,
    );
    expect(result.constantsPartial).toBe(true);
  });

  it("reports constant_value_bytes when it is the smaller allowance for an integer", async () => {
    const result = await decode(
      moduleBlobWith(rawPart(1, integerBeyondTheCeiling(112_368))),
      {
        limits: { ...LIMITS, constant_value_bytes: 500_000 },
      },
    );

    expect(result.ceiling).toBeNull();
    expect(result.limit).toEqual({
      parameter: "artifact_limits.nuitka.constant_value_bytes",
      unit: "bytes",
      maximum: 500_000,
      required: expect.any(Number),
    });
    expect(result.limit?.required ?? 0).toBeGreaterThan(1_000_000);
  });

  it("publishes a small integer behind leading zero limbs, and zero", async () => {
    const limbs = 112_400;
    const small = await decode(
      moduleBlobWith(
        rawPart(
          1,
          Buffer.concat([
            Buffer.from([0x67]),
            uleb(limbs),
            Buffer.alloc(limbs - 1),
            Buffer.from([0x05]),
          ]),
        ),
      ),
    );
    const zero = await decode(
      moduleBlobWith(
        rawPart(
          1,
          Buffer.concat([
            Buffer.from([0x67]),
            uleb(limbs),
            Buffer.alloc(limbs),
          ]),
        ),
      ),
    );

    expect(small.constants.map((fact) => fact.value)).toEqual([
      { value_kind: "int", integer_decimal: "5" },
    ]);
    expect(zero.constants.map((fact) => fact.value)).toEqual([
      { value_kind: "int", integer_decimal: "0" },
    ]);
    for (const result of [small, zero]) {
      expect(result.limit).toBeNull();
      expect(result.ceiling).toBeNull();
      expect(result.constantsPartial).toBe(false);
    }
  });

  it("uses constant_nesting_depth as the container ceiling instead of a fixed depth", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(
        "m",
        constantValuesChunkPart([
          list([list([list([{ kind: "int", decimal: "7" }])])]),
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, constant_nesting_depth: 2 },
    });

    expect(result.limit).toBeNull();
    expect(result.constants[0]?.decoded).toBe("partial");
    expect(result.decodingLimitations.join("\n")).toMatch(
      /2-level nesting ceiling/,
    );
  });
});

describe("unpublished constant walk", () => {
  const budget = { maxValueBytes: 65536, maxDepth: 64 };

  it("advances over a value without materializing its representation", () => {
    const part = constantValuesChunkPart([
      { kind: "text", value: "x".repeat(300) },
      { kind: "previous" },
    ]);

    const read = skipNuitkaConstantValue(
      part,
      NUITKA_CONSTANTS_VALUE_COUNT_BYTES,
      budget,
    );
    expect("failure" in read).toBe(false);
    if ("failure" in read) return;
    expect(read.kept).toEqual({ nestedKind: "text" });

    const repeated = skipNuitkaConstantValue(
      part,
      read.next,
      budget,
      read.kept,
    );
    expect("failure" in repeated).toBe(false);
    if ("failure" in repeated) return;
    expect(repeated.kept).toEqual({ nestedKind: "text" });
    expect(repeated.next).toBe(read.next + 1);
    expect(repeated.repeatsPrevious).toBe(true);
    expect(part[repeated.next]).toBe(NUITKA_CONST_TAG.end);
  });

  it("walks a name-based chunk with repeats and publishes no constant rows", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0)),
      chunk(
        NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
        constantValuesChunkPart([
          { kind: "text", value: "x".repeat(300) },
          { kind: "previous" },
          { kind: "previous" },
        ]),
      ),
      chunk("hello", constantValuesChunkPart([{ kind: "none" }])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.limit).toBeNull();
    expect(result.constantsPartial).toBe(false);
    expect(result.constants.map((fact) => fact.moduleRef)).toEqual(["hello"]);
    expect(result.decodingLimitations.join("\n")).toMatch(
      /belong to no module/,
    );
  });
});
