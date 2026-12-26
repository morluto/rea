import { expect, it } from "vitest";
import { type ByteSource, bufferByteSource } from "../../domain/byteSource.js";
import {
  elfHardeningFixture,
  machoHardeningFixture,
} from "./BinaryHardening.fixture.js";
import { readElfHardeningFromHandle } from "./ElfHardening.js";
import {
  HardeningStringTable,
  MAX_RETAINED_STRING_TABLE_BYTES,
} from "./HardeningStringTable.js";
import { STREAM_WINDOW_BYTES } from "./HardeningSymbolNameWindow.js";
import { readMachoHardeningFromHandle } from "./MachoHardening.js";

const IMPORTS = 400;
const NAME_SPACING = 200_000;

const countingSource = (bytes: Buffer) => {
  const source = bufferByteSource(bytes, 4096);
  let bytesRead = 0;
  return {
    source: {
      ...source,
      readRange: (offset: number, length: number) => {
        bytesRead += length;
        return source.readRange(offset, length);
      },
    },
    bytesRead: () => bytesRead,
  };
};

interface ImportNames {
  readonly strings: Buffer;
  readonly offsets: readonly number[];
}

const distantNames = (stackSymbol: string): ImportNames => {
  const strings = Buffer.alloc(NAME_SPACING + IMPORTS * 8, 0);
  const offsets = Array.from({ length: IMPORTS }, (_, index) => {
    const offset = 1 + (index % 2) * NAME_SPACING + index * 4;
    strings.write(`f${String(index % 10)}`, offset, "latin1");
    return offset;
  });
  const stackOffset = IMPORTS * 8;
  strings.write(stackSymbol, stackOffset, "latin1");
  return { strings, offsets: [...offsets, stackOffset] };
};

const elfWithImports = ({ strings, offsets }: ImportNames): Buffer => {
  const base = elfHardeningFixture({ sections: false });
  const symbols = Buffer.alloc((offsets.length + 1) * 24);
  offsets.forEach((offset, index) => {
    symbols.writeUInt32LE(offset, (index + 1) * 24);
    symbols[(index + 1) * 24 + 4] = 0x12;
  });
  const hash = Buffer.alloc(12 + (offsets.length + 1) * 4);
  hash.writeUInt32LE(1, 0);
  hash.writeUInt32LE(offsets.length + 1, 4);
  const start = Math.ceil(base.length / 8) * 8;
  const symbolsAt = start + Math.ceil(hash.length / 8) * 8;
  const stringsAt = symbolsAt + symbols.length;
  const bytes = Buffer.alloc(stringsAt + strings.length);
  base.copy(bytes);
  hash.copy(bytes, start);
  symbols.copy(bytes, symbolsAt);
  strings.copy(bytes, stringsAt);
  const programs = Number(bytes.readBigUInt64LE(32));
  const width = bytes.readUInt16LE(54);
  const headers = Array.from(
    { length: bytes.readUInt16LE(56) },
    (_, index) => programs + index * width,
  );
  const load = headers.find((at) => bytes.readUInt32LE(at) === 1)!;
  const dynamic = headers.find((at) => bytes.readUInt32LE(at) === 2)!;
  const loadOffset = bytes.readBigUInt64LE(load + 8);
  const address = (offset: number): bigint =>
    bytes.readBigUInt64LE(load + 16) + BigInt(offset) - loadOffset;
  bytes.writeBigUInt64LE(BigInt(bytes.length) - loadOffset, load + 32);
  bytes.writeBigUInt64LE(BigInt(bytes.length) - loadOffset, load + 40);
  const values = new Map([
    [4n, address(start)],
    [5n, address(stringsAt)],
    [6n, address(symbolsAt)],
    [10n, BigInt(strings.length)],
  ]);
  const tags = Number(bytes.readBigUInt64LE(dynamic + 8));
  const tagBytes = Number(bytes.readBigUInt64LE(dynamic + 32));
  for (let at = tags; at < tags + tagBytes; at += 16) {
    const value = values.get(bytes.readBigUInt64LE(at));
    if (value !== undefined) bytes.writeBigUInt64LE(value, at + 8);
  }
  return bytes;
};

const machoWithImports = ({ strings, offsets }: ImportNames): Buffer => {
  const base = machoHardeningFixture({ stackChk: true });
  const symbols = Buffer.alloc(offsets.length * 16);
  offsets.forEach((offset, index) => {
    symbols.writeUInt32LE(offset, index * 16);
    symbols[index * 16 + 4] = 1;
  });
  let command = 32;
  while (base.readUInt32LE(command) !== 2)
    command += base.readUInt32LE(command + 4);
  const symbolsAt = Math.ceil(base.length / 8) * 8;
  const bytes = Buffer.alloc(symbolsAt + symbols.length + strings.length);
  base.copy(bytes);
  symbols.copy(bytes, symbolsAt);
  strings.copy(bytes, symbolsAt + symbols.length);
  bytes.writeUInt32LE(symbolsAt, command + 8);
  bytes.writeUInt32LE(offsets.length, command + 12);
  bytes.writeUInt32LE(symbolsAt + symbols.length, command + 16);
  bytes.writeUInt32LE(strings.length, command + 20);
  return bytes;
};

const repeatedLongNames = (stackSymbol: string): ImportNames => ({
  strings: Buffer.from(`\0${"A".repeat(65535)}\0${stackSymbol}\0`, "latin1"),
  offsets: [65537, ...Array.from({ length: 300 }, () => 1)],
});

const elfStackProtector = async (source: ByteSource) =>
  (await readElfHardeningFromHandle(source)).rows.find(
    ({ property }) => property === "stack_protector",
  );

const machoStackProtector = async (source: ByteSource) =>
  (await readMachoHardeningFromHandle(source))[0]?.rows.find(
    ({ property }) => property === "stack_protector",
  );

it.each([
  ["ELF", elfWithImports, elfStackProtector, "__stack_chk_fail"],
  ["Mach-O", machoWithImports, machoStackProtector, "___stack_chk_fail"],
] as const)(
  "reads distant %s import names without rereading the string table for each import",
  async (_format, build, stackProtector, symbol) => {
    const bytes = build(distantNames(symbol));
    const { source, bytesRead } = countingSource(bytes);
    expect(await stackProtector(source)).toMatchObject({ state: "enabled" });
    expect(bytesRead()).toBeLessThan(bytes.length * 2);
  },
);

it.each([
  ["ELF", elfWithImports, elfStackProtector, "__stack_chk_fail"],
  ["Mach-O", machoWithImports, machoStackProtector, "___stack_chk_fail"],
] as const)(
  "keeps an early %s import at a high string offset when later names exceed the scan budget",
  async (_format, build, stackProtector, symbol) => {
    const bytes = build(repeatedLongNames(symbol));
    expect(await stackProtector(bufferByteSource(bytes))).toMatchObject({
      state: "enabled",
    });
  },
);

it("stops reading Mach-O import names after the stack protector import", async () => {
  const windows = 40;
  const strings = Buffer.alloc(windows * STREAM_WINDOW_BYTES);
  strings.write("___stack_chk_fail", 1, "latin1");
  const offsets = Array.from({ length: windows }, (_, index) => {
    const offset = 1 + index * STREAM_WINDOW_BYTES;
    if (index > 0) strings.write("import", offset, "latin1");
    return offset;
  });
  const { source, bytesRead } = countingSource(
    machoWithImports({ strings, offsets }),
  );
  expect(await machoStackProtector(source)).toMatchObject({ state: "enabled" });
  expect(bytesRead()).toBeLessThan(STREAM_WINDOW_BYTES * 2);
});

it("reads only the unread parts of a string table window", () => {
  const table = new HardeningStringTable(100, 50);
  table.store(110, Buffer.alloc(10, 1));
  table.store(130, Buffer.alloc(5, 2));
  expect(table.missing(105, 40)).toEqual([
    { start: 105, end: 110 },
    { start: 120, end: 130 },
    { start: 135, end: 145 },
  ]);
  table.store(120, Buffer.alloc(10, 3));
  expect(table.missing(110, 25)).toEqual([]);
  expect([...table.window(118, 14)]).toEqual([
    1, 1, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 2,
  ]);
});

it("does not retain a string table above its size limit", () => {
  const table = new HardeningStringTable(
    0,
    MAX_RETAINED_STRING_TABLE_BYTES + 1,
  );
  const bytes = Buffer.from([1, 2, 3]);
  table.store(5, bytes);
  expect(table.missing(5, 3)).toEqual([{ start: 5, end: 8 }]);
  expect(table.window(5, 3).equals(bytes)).toBe(true);
});
