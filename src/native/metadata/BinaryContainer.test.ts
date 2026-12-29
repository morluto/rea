import type {
  FileMapping,
  ZeroFillMapping,
} from "../../domain/virtualFileMapping.js";
import {
  readBinaryContainer,
  readBinaryContainerFromReader,
} from "../../domain/native/readBinaryContainer.js";
import {
  CPU,
  fatImage,
  machoImage,
} from "../../artifacts/apple/MachoImage.fixture.js";
import { expect, it } from "vitest";
import { writeMinimalElfHeader } from "../../../tests/fixtures/nativeHeaders.js";
import {
  BinaryFormatFailure,
  BinaryMappingFailure,
  BinaryReader,
  isBinaryStringReadLimit,
  createFileMappingIndex,
  mappedFileOffset,
} from "../../domain/binaryContainer.js";

it("preserves representable offsets for invalid file ranges", () => {
  const reader = new BinaryReader(Buffer.alloc(120), true, "elf");
  for (const read of [
    () => reader.range(128, 1, "segment"),
    () => reader.fileRange(128n, 1n, "segment"),
  ]) {
    try {
      read();
      throw new Error("Expected malformed range");
    } catch (error) {
      expect(error).toBeInstanceOf(BinaryFormatFailure);
      expect(error).toMatchObject({
        failure: { kind: "malformed", offset: 128, field: "segment" },
      });
    }
  }
  expect(() => reader.fileRange(2n ** 60n, 1n, "segment")).toThrow(
    BinaryFormatFailure,
  );
});

it("decodes signed and floating fields in both byte orders", () => {
  const bytes = Buffer.alloc(18);
  bytes.writeInt16LE(-2, 0);
  bytes.writeInt32LE(-3, 2);
  bytes.writeFloatLE(1.5, 6);
  bytes.writeBigInt64LE(-4n, 10);
  const little = new BinaryReader(bytes, true, "zip");
  expect([little.u8(0), little.i8(0), little.i16(0), little.i32(2)]).toEqual([
    0xfe, -2, -2, -3,
  ]);
  expect([little.f32(6), little.i64(10)]).toEqual([1.5, -4n]);
  bytes.writeDoubleBE(-0.25, 0);
  const big = new BinaryReader(bytes, false, "zip");
  expect([big.f64(0), big.i16(0), big.i32(0)]).toEqual([
    -0.25,
    bytes.readInt16BE(0),
    bytes.readInt32BE(0),
  ]);
  expect(() => little.i64(11)).toThrow(BinaryFormatFailure);
  expect(() => big.f32(15)).toThrow(BinaryFormatFailure);
});

it("decodes numeric fields at nonzero buffer offsets and preserves malformed and truncated range failures", () => {
  const backing = Buffer.from([
    0xff, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0xfe,
  ]);
  const window = backing.subarray(1, 9);
  const little = new BinaryReader(window, true, "zip");
  const big = new BinaryReader(window, false, "zip");

  expect(little.u16(2)).toBe(0x0403);
  expect(big.u16(2)).toBe(0x0304);
  expect(little.u32(2)).toBe(0x06050403);
  expect(big.u32(2)).toBe(0x03040506);
  expect(little.word(2, 32)).toBe(0x06050403n);
  expect(big.word(2, 32)).toBe(0x03040506n);
  expect(little.word(0, 64)).toBe(0x0807060504030201n);
  expect(big.word(0, 64)).toBe(0x0102030405060708n);

  const captureFailure = (read: () => unknown): BinaryFormatFailure => {
    try {
      read();
      throw new Error("Expected BinaryFormatFailure");
    } catch (error) {
      expect(error).toBeInstanceOf(BinaryFormatFailure);
      return error as BinaryFormatFailure;
    }
  };

  const malformed = captureFailure(() => little.u32(9));
  expect(malformed.kind).toBe("malformed");
  expect(malformed.message).toBe(
    "32-bit field range is truncated or outside the file",
  );
  expect(malformed.failure).toEqual({
    kind: "malformed",
    format: "zip",
    detail: "32-bit field range is truncated or outside the file",
    field: "32-bit field",
    offset: 9,
  });

  expect(captureFailure(() => little.u16(-1)).failure).toEqual({
    kind: "malformed",
    format: "zip",
    detail: "16-bit field range is truncated or outside the file",
    field: "16-bit field",
    offset: -1,
  });
  expect(captureFailure(() => little.u16(Number.NaN)).failure).toEqual({
    kind: "malformed",
    format: "zip",
    detail: "16-bit field range is truncated or outside the file",
    field: "16-bit field",
  });
  expect(captureFailure(() => little.range(0, -1, "span")).kind).toBe(
    "malformed",
  );
  expect(captureFailure(() => little.range(0, 1.5, "span")).kind).toBe(
    "malformed",
  );

  const truncated = captureFailure(() => little.u32(6));
  expect(truncated.kind).toBe("truncated");
  expect(truncated.message).toBe(
    "32-bit field range is truncated or outside the file",
  );
  expect(truncated.failure).toEqual({
    kind: "truncated",
    format: "zip",
    detail: "32-bit field range is truncated or outside the file",
    field: "32-bit field",
    offset: 6,
    extent: { availableBytes: 2, requiredBytes: 4 },
  });
  expect(captureFailure(() => little.u16(7)).failure).toEqual({
    kind: "truncated",
    format: "zip",
    detail: "16-bit field range is truncated or outside the file",
    field: "16-bit field",
    offset: 7,
    extent: { availableBytes: 1, requiredBytes: 2 },
  });
  expect(captureFailure(() => little.word(1, 64)).failure).toEqual({
    kind: "truncated",
    format: "zip",
    detail: "64-bit field range is truncated or outside the file",
    field: "64-bit field",
    offset: 1,
    extent: { availableBytes: 7, requiredBytes: 8 },
  });
  expect(
    captureFailure(() => little.range(8, 1, "tail")).failure,
  ).toMatchObject({
    offset: 8,
    extent: { availableBytes: 0, requiredBytes: 1 },
  });
  expect(
    captureFailure(() => little.table(3n, 2, 4, "rows")).failure,
  ).toMatchObject({
    offset: 3,
    extent: { availableBytes: 5, requiredBytes: 8 },
  });
  const huge = captureFailure(() =>
    little.fileRange(1n, (1n << 53n) + 1n, "payload"),
  );
  expect(huge.failure).toMatchObject({
    kind: "truncated",
    offset: 1,
    field: "payload",
  });
  expect(huge.failure).not.toHaveProperty("extent");
});

it("distinguishes a mapped string read allowance from malformed bytes", () => {
  const bytes = Buffer.from("long-name\0");
  const index = createFileMappingIndex([
    { address: 100n, offset: 0, size: bytes.length },
  ]);
  let failure: unknown;
  try {
    index.readCString(bytes, 100n, 3);
  } catch (cause) {
    failure = cause;
  }
  expect(isBinaryStringReadLimit(failure)).toBe(true);
  expect(failure).toMatchObject({
    failure: { kind: "limit", limit: { maximum: 3 } },
  });
  expect(index.readCString(bytes, 100n, bytes.length).toString()).toBe(
    "long-name",
  );
});

const outcome = (translate: () => number): number | string => {
  try {
    return translate();
  } catch (cause) {
    if (cause instanceof BinaryMappingFailure) return cause.reason;
    if (cause instanceof BinaryFormatFailure) return cause.message;
    throw cause;
  }
};

const random = (seed: number) => {
  let state = seed;
  return (limit: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
};

it("indexes exactly the spans mappedFileOffset accepts, rejects and translates", () => {
  const next = random(0x5eed);
  const seen = new Set<string>();
  for (let round = 0; round < 150; round++) {
    const mappings: FileMapping[] = Array.from({ length: 1 + next(6) }, () => ({
      address: 0x1000n + BigInt(next(96)),
      offset: next(4) === 0 ? 0x400 : next(256),
      size: next(48),
    }));
    if (next(3) === 0 && mappings[0] !== undefined)
      mappings.push({
        address: mappings[0].address + 4n,
        offset: mappings[0].offset + 4,
        size: Math.max(0, mappings[0].size - 4),
      });
    const zeroFills: ZeroFillMapping[] = Array.from(
      { length: next(3) },
      () => ({
        address: 0x1000n + BigInt(next(160)),
        size: BigInt(next(16)),
      }),
    );
    const lookup = createFileMappingIndex(mappings, zeroFills).offset;
    const indexed: (number | string)[] = [];
    const scanned: (number | string)[] = [];
    const starts = new Set([0xff8n, 0x10a7n]);
    for (const { address, size } of [...mappings, ...zeroFills]) {
      const end = address + BigInt(size);
      starts
        .add(address - 1n)
        .add(address)
        .add(end - 1n)
        .add(end);
    }
    for (const address of starts) {
      for (const size of [1, 2, 4, 9, 20]) {
        indexed.push(outcome(() => lookup(address, size)));
        scanned.push(
          outcome(() => mappedFileOffset(mappings, address, size, zeroFills)),
        );
      }
    }
    expect(indexed, `round ${String(round)}`).toEqual(scanned);
    for (const value of scanned)
      seen.add(typeof value === "number" ? "translated" : value);
  }
  expect([...seen].sort()).toEqual(["ambiguous", "translated", "unmapped"]);
});

it("maps adjacent ranges sharing one file translation", () => {
  const { offset: lookup, prefix } = createFileMappingIndex([
    { address: 0x1000n, offset: 0x400, size: 0x10 },
    { address: 0x1010n, offset: 0x410, size: 0x10 },
  ]);
  expect(lookup(0x1008n, 8)).toBe(0x408);
  expect(lookup(0x100cn, 8)).toBe(0x40c);
  expect(prefix(0x100cn, 32)).toEqual({
    address: 0x100cn,
    offset: 0x40c,
    size: 20,
  });
  expect(prefix(0x100cn, 5)).toEqual({
    address: 0x100cn,
    offset: 0x40c,
    size: 5,
  });
  expect(prefix(0xfffn, 32)).toBeNull();
});

it("rejects partially overlapping mappings with different file translations", () => {
  const { offset: lookup, prefix } = createFileMappingIndex([
    { address: 0x1000n, offset: 0x400, size: 0x20 },
    { address: 0x1018n, offset: 0x900, size: 0x10 },
  ]);
  expect(lookup(0x1000n, 0x10)).toBe(0x400);
  expect(() => lookup(0x1010n, 0x10)).toThrow(/ambiguous/u);
  expect(prefix(0x1010n, 0x10)).toEqual({
    address: 0x1010n,
    offset: 0x410,
    size: 8,
  });
  expect(prefix(0x1018n, 0x10)).toBeNull();
});

const mappings = [
  { address: 100n, offset: 0, size: 4 },
  { address: 104n, offset: 4, size: 4 },
];
it("maps a span crossing adjacent ranges with one consistent file translation", () => {
  expect(mappedFileOffset(mappings, 102n, 4)).toBe(2);
  expect(mappedFileOffset(mappings, 108n, 0)).toBe(8);
});
it.each([
  [[{ address: 105n, offset: 5, size: 3 }], "unmapped"],
  [[{ address: 104n, offset: 7, size: 4 }], "ambiguous"],
  [[...mappings, { address: 103n, offset: 7, size: 2 }], "ambiguous"],
] as const)(
  "refuses gaps or inconsistent translations across the selected span",
  (ranges, reason) => {
    expect(() => mappedFileOffset([mappings[0]!, ...ranges], 102n, 4)).toThrow(
      expect.objectContaining({
        _tag: "ParseFailureError",
        kind: "malformed",
        reason,
      }),
    );
  },
);
it("refuses a zero-fill alias inside a span spanning multiple mappings", () => {
  const fills = [{ address: 104n, size: 1n }];
  expect(() => mappedFileOffset(mappings, 102n, 4, fills)).toThrow(/zero-fill/);
  const { prefix } = createFileMappingIndex(mappings, fills);
  expect(prefix(102n, 4)).toEqual({ address: 102n, offset: 2, size: 2 });
  expect(prefix(104n, 4)).toBeNull();
  expect(prefix(105n, 4)).toEqual({ address: 105n, offset: 5, size: 3 });
});

it("reads strings across discontiguous file ranges up to the NUL before a zero-fill alias", async () => {
  const ranges = [mappings[0]!, { address: 104n, offset: 8, size: 4 }];
  const index = createFileMappingIndex(ranges, [{ address: 106n, size: 2n }]);
  const bytes = Buffer.from("ABCDxxxxE\0xx");
  expect(index.readCString(bytes, 102n, 8).toString()).toBe("CDE");
  const fromReader = await index.readCStringFromReader(
    async (offset) => bytes.subarray(offset, offset + 1),
    102n,
    8,
  );
  expect(fromReader.toString()).toBe("CDE");
  expect(() => mappedFileOffset(ranges, 102n, 4)).toThrow(/ambiguous/);
});

it.each([
  ["empty", () => Buffer.alloc(0)],
  ["too long", (size: number) => Buffer.alloc(size + 1)],
] as const)(
  "refuses a positional string prefix that is %s",
  async (_name, prefix) => {
    const index = createFileMappingIndex(mappings);
    await expect(
      index.readCStringFromReader(
        async (_offset, size) => prefix(size),
        100n,
        4,
      ),
    ).rejects.toMatchObject({ failure: { kind: "truncated" } });
  },
);

it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
  "preserves zero-span and invalid-size semantics for %s",
  (size) => {
    const index = createFileMappingIndex(mappings);
    expect(outcome(() => index.offset(104n, size))).toEqual(
      outcome(() => mappedFileOffset(mappings, 104n, size)),
    );
  },
);

it.each([false, true])(
  "keeps conflict classification before gap and zero-fill checks (%s)",
  (conflicting) => {
    const ranges = [
      { address: 100n, offset: 0, size: 2 },
      { address: 104n, offset: conflicting ? 8 : 4, size: 2 },
    ];
    const zeroFills = [{ address: 102n, size: 1n }];
    const index = createFileMappingIndex(ranges, zeroFills);
    expect(outcome(() => index.offset(101n, 4))).toBe(
      conflicting ? "ambiguous" : "unmapped",
    );
    expect(outcome(() => index.offset(101n, 4))).toEqual(
      outcome(() => mappedFileOffset(ranges, 101n, 4, zeroFills)),
    );
  },
);

it.each([
  { magic: 0xfeedface, bits: 32, headerSize: 28 },
  { magic: 0xfeedfacf, bits: 64, headerSize: 32 },
  { magic: 0xcefaedfe, bits: 32, headerSize: 28 },
  { magic: 0xcffaedfe, bits: 64, headerSize: 32 },
])(
  "reports a thin header cut before $headerSize bytes as truncated after recognizing magic $magic",
  ({ magic, bits, headerSize }) => {
    for (const size of [4, 11, 12, headerSize - 1]) {
      const bytes = Buffer.alloc(size);
      bytes.writeUInt32BE(magic);
      expect(() => readBinaryContainer(bytes, "elf-directory")).toThrow(
        expect.objectContaining({
          message: `truncated Mach-O header: a ${bits}-bit header needs ${headerSize} bytes; the file has ${size}`,
          failure: expect.objectContaining({
            kind: "truncated",
            format: "macho",
            field: "header",
            extent: { availableBytes: size, requiredBytes: headerSize },
            offset: 0,
          }),
        }),
      );
    }
  },
);

it("keeps a JVM-sized FAT count unconfirmed while rejecting malformed zero-count FAT", () => {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32BE(0xcafebabe);
  bytes.writeUInt32BE(0x0000003d, 4); // JVM major version 61; no FAT table follows.
  expect(() => readBinaryContainer(bytes, "elf-directory")).toThrow(
    new BinaryFormatFailure(
      "unrecognized",
      "Only ELF, PE, and thin Mach-O native images are supported",
    ),
  );
  bytes.writeUInt32BE(0, 4);
  expect(() => readBinaryContainer(bytes, "elf-directory")).toThrow(
    new BinaryFormatFailure(
      "malformed",
      "FAT header declares no architectures",
      { format: "macho" },
    ),
  );
});

it("requires an observed thin slice before identifying a FAT image", () => {
  const cpu = CPU.arm64;
  const thin = machoImage({ cpu, wide: true });
  const read = (bytes: Uint8Array) =>
    readBinaryContainer(
      Buffer.from(fatImage([{ cpu, bytes }])),
      "elf-directory",
    );

  expect(() => read(thin)).toThrow(
    new BinaryFormatFailure(
      "unsupported",
      "Universal/fat Mach-O containers require selecting a thin slice",
    ),
  );
  expect(() => read(Buffer.alloc(thin.length))).toThrow(
    new BinaryFormatFailure(
      "unrecognized",
      "Only ELF, PE, and thin Mach-O native images are supported",
    ),
  );
});

const elfWithLoadSegment = (fileSize: bigint): Buffer => {
  const bytes = Buffer.alloc(64 + 56);
  writeMinimalElfHeader(bytes);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt32LE(1, 64); // PT_LOAD
  bytes.writeUInt32LE(5, 68);
  bytes.writeBigUInt64LE(0x400000n, 80);
  bytes.writeBigUInt64LE(0x400000n, 88);
  bytes.writeBigUInt64LE(fileSize, 96);
  bytes.writeBigUInt64LE(fileSize, 104);
  bytes.writeBigUInt64LE(0x1000n, 112);
  return bytes;
};

it("names a load segment that runs past the end of the file as truncated", () => {
  expect(
    readBinaryContainer(elfWithLoadSegment(120n), "elf-directory").mappings,
  ).toHaveLength(1);
  expect(() =>
    readBinaryContainer(elfWithLoadSegment(0x1000n), "elf-directory"),
  ).toThrow(
    expect.objectContaining({
      failure: {
        kind: "truncated",
        format: "elf",
        detail: "ELF load segment range is outside the file",
        offset: 0,
        field: "ELF load segment",
        extent: { availableBytes: 120, requiredBytes: 4096 },
      },
    }),
  );
});

it("measures a short PT_LOAD from p_offset using p_filesz, not p_memsz", () => {
  const bytes = elfWithLoadSegment(57n);
  bytes.writeBigUInt64LE(64n, 72);
  bytes.writeBigUInt64LE(4096n, 104);
  bytes.writeBigUInt64LE(1n, 112);
  expect(() => readBinaryContainer(bytes, "elf-directory")).toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "truncated",
        offset: 64,
        extent: { availableBytes: 56, requiredBytes: 57 },
      }),
    }),
  );
});

it("omits an inexact PT_LOAD width without losing the failure site", () => {
  const bytes = elfWithLoadSegment((1n << 53n) + 1n);
  expect(() => readBinaryContainer(bytes, "elf-directory")).toThrow(
    expect.objectContaining({
      failure: {
        kind: "truncated",
        format: "elf",
        detail: "ELF load segment range is outside the file",
        offset: 0,
        field: "ELF load segment",
      },
    }),
  );
});

it("maps across unsorted adjacent ranges with an overlapping agreeing alias", () => {
  const ranges = [
    mappings[1]!,
    { address: 102n, offset: 2, size: 4 },
    mappings[0]!,
  ];
  const zeroFills = [{ address: 107n, size: 1n }];
  expect(mappedFileOffset(ranges, 102n, 5, zeroFills)).toBe(2);
  expect(outcome(() => mappedFileOffset(ranges, 102n, 6, zeroFills))).toBe(
    "ambiguous",
  );
});

it.each([100n, 104n])(
  "refuses a conflicting file or zero-fill alias overlapping either end at %s",
  (address) => {
    const backed = [{ address: 100n, offset: 0, size: 8 }];
    const alias = { address, offset: 16, size: 3 };
    expect(outcome(() => mappedFileOffset([...backed, alias], 102n, 4))).toBe(
      "ambiguous",
    );
    expect(
      outcome(() => mappedFileOffset(backed, 102n, 4, [{ address, size: 3n }])),
    ).toBe("ambiguous");
  },
);

it("keeps exact point mappings at shared endpoints", () => {
  expect(mappedFileOffset(mappings, 104n, 0)).toBe(4);
  expect(
    outcome(() =>
      mappedFileOffset(
        [mappings[0]!, { address: 104n, offset: 9, size: 4 }],
        104n,
        0,
      ),
    ),
  ).toBe("ambiguous");
});

it.each([28, 32])(
  "measures a short load-command table after a %i-byte Mach-O header",
  async (headerSize) => {
    const bytes = Buffer.alloc(headerSize + 8);
    bytes.writeUInt32LE(headerSize === 28 ? 0xfeedface : 0xfeedfacf);
    bytes.writeUInt32LE(1, 16);
    bytes.writeUInt32LE(16, 20);
    const failure = {
      kind: "truncated",
      format: "macho",
      field: "Mach-O load commands",
      offset: headerSize,
      extent: { availableBytes: 8, requiredBytes: 16 },
    };
    expect(() => readBinaryContainer(bytes, "elf-directory")).toThrow(
      expect.objectContaining({ failure: expect.objectContaining(failure) }),
    );
    await expect(
      readBinaryContainerFromReader(
        {
          size: bytes.length,
          readRange: async (offset, length) =>
            bytes.subarray(offset, offset + length),
        },
        "elf-directory",
        async () => {},
      ),
    ).rejects.toMatchObject({ failure });
  },
);
