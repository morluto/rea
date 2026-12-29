import { expect, it, vi } from "vitest";
import {
  BinaryResourceFailure,
  mappedFileOffset,
} from "../../../src/domain/binaryContainer.js";
import { bufferByteSource } from "../../../src/domain/byteSource.js";
import { readBinaryContainer } from "../../../src/domain/native/readBinaryContainer.js";
import { goBinarySchema } from "../../../src/domain/go/goBinary.js";
import { createGoFunctionFixture } from "../../fixtures/go/functions.js";
import {
  createGoBinaryFixture,
  readGoFixture,
} from "../../fixtures/go/image.js";
import { readGoFunctionTable } from "../../../src/go/GoFunctionTable.js";

const readImage = (bytes: Buffer) =>
  readGoFixture(bytes, { includeFunctions: true });

const readContainer = (bytes: Buffer) =>
  readBinaryContainer(bytes, "inspect_go_binary");

it("observes named function coordinates without requiring a symbol table or nonzero header text base", async () => {
  const { bytes, table, text } = createGoFunctionFixture();
  const result = await readImage(bytes);
  expect(result.build_info?.go_version).toBe("go1.26.0");
  expect(result.functions).toMatchObject({
    state: "complete",
    text_start: "0x10600",
    declared_text_start: "0x0",
    text_start_source: ".text-section",
    table: { offset: table, bytes: 512 },
    entries: [
      {
        name: "main.加法",
        entry_address: "0x10600",
        file_offset: text,
        table_row_offset: table + 256,
        function_data_offset: table + 280,
        name_location: { offset: table + 72, bytes: 11 },
      },
      { name: "main.choose", entry_address: "0x10620", file_offset: text + 32 },
    ],
  });
});

it.each([
  ["reserved header", (b: Buffer, t: number) => b.writeUInt16LE(1, t + 4)],
  ["pointer width", (b: Buffer, t: number) => b.writeUInt8(4, t + 7)],
  [
    "subtable range",
    (b: Buffer, t: number) => b.writeBigUInt64LE(513n, t + 64),
  ],
  ["subtable order", (b: Buffer, t: number) => b.writeBigUInt64LE(71n, t + 40)],
  ["function record", (b: Buffer, t: number) => b.writeUInt32LE(0, t + 260)],
  [
    "contradictory entry",
    (b: Buffer, t: number) => b.writeUInt32LE(1, t + 280),
  ],
  ["unordered entries", (b: Buffer, t: number) => b.writeUInt32LE(0, t + 264)],
  [
    "entry outside text",
    (b: Buffer, t: number) => {
      b.writeUInt32LE(128, t + 264);
      b.writeUInt32LE(128, t + 296);
      b.writeUInt32LE(160, t + 272);
    },
  ],
  ["name range", (b: Buffer, t: number) => b.writeUInt32LE(56, t + 284)],
  ["unterminated name", (b: Buffer, t: number) => b.fill(65, t + 72, t + 128)],
  ["invalid UTF8", (b: Buffer, t: number) => b.writeUInt8(255, t + 72)],
  [
    "conflicting section address",
    (b: Buffer) => b.writeBigUInt64LE(1n, 512 + 16),
  ],
  ["duplicate table", (b: Buffer) => b.copy(b, 512, 448, 512)],
])(
  "keeps build information and explicit unknown functions after %s corruption",
  async (_name, change) => {
    const { bytes, table } = createGoFunctionFixture();
    change(bytes, table);
    const result = await readImage(bytes);
    expect(result.build_info).not.toBeNull();
    expect(result.functions).toMatchObject({
      state: "unavailable",
      reason: "malformed",
      entries: [],
    });
  },
);

it("refuses oversized function counts before allocating their entries", async () => {
  const { bytes, table } = createGoFunctionFixture();
  bytes.writeBigUInt64LE(0xffffffffffffffffn, table + 8);
  expect((await readGoFixture(bytes)).functions).toBeUndefined();
  expect(
    (await readGoFixture(bytes, { includeFunctions: false })).functions,
  ).toBeUndefined();
  await expect(readImage(bytes)).rejects.toThrow(BinaryResourceFailure);
});

it("applies the native structure budget before reading the named function section", async () => {
  const { bytes } = createGoFunctionFixture();
  const source = bufferByteSource(bytes, 0);
  const readRange = vi.fn(source.readRange);
  await expect(
    readGoFunctionTable({ ...source, readRange }, readContainer(bytes), {
      structureBytes: 511,
    }),
  ).rejects.toMatchObject({
    failure: { limit: { name: "max_structure_bytes", maximum: 511 } },
  });
  expect(readRange).not.toHaveBeenCalled();
});

it("reports an incomplete read of an admitted function section as an integrity failure", async () => {
  const { bytes, table } = createGoFunctionFixture();
  const source = bufferByteSource(bytes, 0);
  const readRange = vi.fn(async () => bytes.subarray(table, table + 71));
  await expect(
    readGoFunctionTable({ ...source, readRange }, readContainer(bytes)),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
  expect(readRange).toHaveBeenCalledWith(table, 512, undefined);
});

it("bounds cumulative name scanning even when rows reuse one long name", async () => {
  const fixture = createGoFunctionFixture();
  const bytes = Buffer.alloc(2 * 1024 * 1024);
  fixture.bytes.copy(bytes);
  const table = fixture.table;
  const functions = 600200;
  bytes.writeBigUInt64LE(BigInt(bytes.length), 160);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 168);
  bytes.writeBigUInt64LE(700000n, 448 + 32);
  for (const field of [40, 48, 56])
    bytes.writeBigUInt64LE(600100n, table + field);
  bytes.writeBigUInt64LE(BigInt(functions), table + 64);
  bytes.fill(65, table + 72, table + 600072);
  bytes[table + 600072] = 0;
  for (const [offset, value] of [
    [0, 0],
    [4, 24],
    [8, 32],
    [12, 40],
    [16, 64],
    [24, 0],
    [28, 0],
    [40, 32],
    [44, 0],
  ])
    bytes.writeUInt32LE(value!, table + functions + offset!);
  await expect(readImage(bytes)).rejects.toThrow(/cumulative 1 MiB/);
});

it("bounds address-mapping work before visiting a large declared function table", async () => {
  const fixture = createGoFunctionFixture();
  const bytes = Buffer.alloc(8192);
  fixture.bytes.copy(bytes);
  bytes.writeBigUInt64LE(8192n, 160);
  bytes.writeBigUInt64LE(8192n, 168);
  bytes.writeBigUInt64LE(4096n, 448 + 32);
  bytes.writeBigUInt64LE(256n, fixture.table + 8);
  const container = readContainer(bytes);
  const mapping = container.mappings[0]!;
  await expect(
    readGoFunctionTable(bufferByteSource(bytes), {
      ...container,
      mappings: Array.from({ length: 10000 }, () => mapping),
    }),
  ).rejects.toMatchObject({
    failure: { limit: { name: "go_function_mapping_comparisons" } },
  });
});

it("rejects conflicting file and zero-fill aliases rather than picking a mapping", async () => {
  const { bytes, table } = createGoFunctionFixture();
  const container = readContainer(bytes);
  for (const patch of [
    { zero_fills: [{ address: BigInt(0x10000 + table), size: 1n }] },
    {
      mappings: [
        ...container.mappings,
        { address: BigInt(0x10000 + table), offset: 1, size: 1 },
      ],
    },
  ])
    expect(
      await readGoFunctionTable(bufferByteSource(bytes), {
        ...container,
        ...patch,
      }),
    ).toMatchObject({ state: "unavailable", reason: "malformed" });
});

it("rejects an entry outside .text that maps back to part of its file range", async () => {
  const { bytes, table, text } = createGoFunctionFixture();
  const programHeader = 128 + 56;
  const outside = 0x1100;
  const aliasAddress = BigInt(0x10000 + text + outside);
  bytes.writeUInt16LE(2, 56);
  bytes.writeUInt32LE(1, programHeader);
  bytes.writeUInt32LE(5, programHeader + 4);
  bytes.writeBigUInt64LE(BigInt(text + 32), programHeader + 8);
  bytes.writeBigUInt64LE(aliasAddress, programHeader + 16);
  bytes.writeBigUInt64LE(1n, programHeader + 32);
  bytes.writeBigUInt64LE(1n, programHeader + 40);
  bytes.writeBigUInt64LE(1n, programHeader + 48);

  const container = readContainer(bytes);
  expect(
    mappedFileOffset(container.mappings, aliasAddress, 1, container.zero_fills),
  ).toBe(text + 32);
  const control = await readImage(bytes);
  expect(control.functions).toMatchObject({
    state: "complete",
    entries: [{ file_offset: text }, { file_offset: text + 32 }],
  });

  bytes.writeUInt32LE(outside, table + 264);
  bytes.writeUInt32LE(outside + 1, table + 272);
  bytes.writeUInt32LE(outside, table + 296);
  const result = await readImage(bytes);
  expect(result.build_info?.go_version).toBe("go1.26.0");
  expect(result.functions).toMatchObject({
    state: "unavailable",
    reason: "malformed",
    limitation: expect.stringContaining("outside the mapped .text section"),
    entries: [],
  });
});

it("does not search anonymous sections or decode unsupported layouts and image types", async () => {
  for (const options of [
    { format: "pe" },
    { format: "macho" },
    { bits: 32 },
    { sectionless: true },
  ] as const) {
    expect(
      (await readImage(createGoBinaryFixture(options).bytes)).functions,
    ).toMatchObject({ state: "unavailable", entries: [] });
  }
  const { bytes, table } = createGoFunctionFixture();
  bytes.writeUInt32LE(0xfffffff0, table);
  expect((await readImage(bytes)).functions).toMatchObject({
    state: "unavailable",
    reason: "unsupported",
  });
  bytes.writeUInt16LE(3, 16);
  expect((await readImage(bytes)).functions).toMatchObject({
    state: "unavailable",
    reason: "unsupported",
  });
});

it("rejects provider reports with function coordinates outside their artifact or source table", async () => {
  const { bytes } = createGoFunctionFixture();
  const image = await readImage(bytes);
  const report = {
    ...image,
    build_info: null,
    artifact: {
      path: "/artifacts/app",
      bytes: bytes.length,
      sha256: "a".repeat(64),
    },
    limitations: [],
  };
  expect(goBinarySchema.safeParse(report).success).toBe(true);
  if (image.functions?.state !== "complete")
    throw new Error("Expected complete fixture");
  const first = image.functions.entries[0]!;
  for (const patch of [
    { entry_address: "invalid" },
    { file_offset: bytes.length },
    { name_location: { offset: bytes.length, bytes: 1 } },
    { function_data_offset: 0 },
    { table_row_offset: 0 },
  ])
    expect(
      goBinarySchema.safeParse({
        ...report,
        functions: { ...image.functions, entries: [{ ...first, ...patch }] },
      }).success,
    ).toBe(false);
  expect(
    goBinarySchema.safeParse({
      ...report,
      functions: { ...image.functions, text_start: "invalid" },
    }).success,
  ).toBe(false);
});
