import { expect, it } from "vitest";
import { bufferByteSource } from "../../domain/byteSource.js";
import {
  elfHardeningFixture,
  machoHardeningFixture,
} from "./BinaryHardening.fixture.js";
import { readElfHardeningFromHandle } from "./ElfHardening.js";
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

const distantNames = (stackSymbol: string) => {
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

const elfWithDistantImports = (): Buffer => {
  const base = elfHardeningFixture({ sections: false });
  const { strings, offsets } = distantNames("__stack_chk_fail");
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

const machoWithImports = ({
  strings,
  offsets,
}: ReturnType<typeof distantNames>): Buffer => {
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

it("reads distant ELF import names without rereading the string table for each import", async () => {
  const bytes = elfWithDistantImports();
  const { source, bytesRead } = countingSource(bytes);
  const { rows } = await readElfHardeningFromHandle(source);
  expect(
    rows.find(({ property }) => property === "stack_protector"),
  ).toMatchObject({ state: "enabled" });
  expect(bytesRead()).toBeLessThan(bytes.length * 2);
});

it("reads distant Mach-O import names without rereading the string table for each import", async () => {
  const bytes = machoWithImports(distantNames("___stack_chk_fail"));
  const { source, bytesRead } = countingSource(bytes);
  const [image] = await readMachoHardeningFromHandle(source);
  expect(
    image?.rows.find(({ property }) => property === "stack_protector"),
  ).toMatchObject({ state: "enabled" });
  expect(bytesRead()).toBeLessThan(bytes.length * 2);
});

it("keeps a found Mach-O stack protector import when later names exceed the scan budget", async () => {
  const strings = Buffer.from(
    `\0___stack_chk_fail\0${"A".repeat(65535)}\0`,
    "latin1",
  );
  const [image] = await readMachoHardeningFromHandle(
    bufferByteSource(
      machoWithImports({
        strings,
        offsets: [1, ...Array.from({ length: 300 }, () => 19)],
      }),
    ),
  );
  expect(
    image?.rows.find(({ property }) => property === "stack_protector"),
  ).toMatchObject({ state: "enabled" });
});
