import { expect, it } from "vitest";
import type { BinaryHardeningRow } from "../../domain/native/binaryHardening.js";
import { elfHardeningFixture } from "./BinaryHardening.fixture.js";
import { readElfHardening } from "./ElfHardening.js";

const EM_S390 = 22;
const EM_ALPHA = 0x9026;
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const DT_HASH = 4n;
const DT_SYMENT = 11n;
const DT_GNU_HASH = 0x6ffffef5n;

const states = (rows: readonly BinaryHardeningRow[]) =>
  Object.fromEntries(rows.map((entry) => [entry.property, entry.state]));

const elf64 = (bytes: Buffer, little: boolean) => ({
  u16: (at: number) =>
    little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at),
  u32: (at: number) =>
    little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at),
  u64: (at: number) =>
    little ? bytes.readBigUInt64LE(at) : bytes.readBigUInt64BE(at),
  set32: (value: number, at: number) =>
    little ? bytes.writeUInt32LE(value, at) : bytes.writeUInt32BE(value, at),
  set64: (value: bigint, at: number) =>
    little
      ? bytes.writeBigUInt64LE(value, at)
      : bytes.writeBigUInt64BE(value, at),
});

const programAt = (bytes: Buffer, little: boolean, type: number): number => {
  const view = elf64(bytes, little);
  const phoff = Number(view.u64(32));
  for (let index = 0; index < view.u16(56); index += 1) {
    const at = phoff + index * 56;
    if (view.u32(at) === type) return at;
  }
  throw new Error(`Missing program type ${String(type)}`);
};

const dynamicEntryAt = (
  bytes: Buffer,
  little: boolean,
  tag: bigint,
): number => {
  const view = elf64(bytes, little);
  const start = Number(view.u64(programAt(bytes, little, PT_DYNAMIC) + 8));
  for (let at = start; view.u64(at) !== 0n; at += 16)
    if (view.u64(at) === tag) return at;
  throw new Error(`Missing dynamic tag ${tag.toString()}`);
};

const appendTable = (
  image: Buffer,
  little: boolean,
  table: Buffer,
  tag: bigint,
  replacing: bigint,
): Buffer => {
  const at = image.length + ((8 - (image.length % 8)) % 8);
  const bytes = Buffer.concat([image, Buffer.alloc(at - image.length), table]);
  const view = elf64(bytes, little);
  const load = programAt(bytes, little, PT_LOAD);
  view.set64(BigInt(bytes.length), load + 32);
  view.set64(BigInt(bytes.length), load + 40);
  const entry = dynamicEntryAt(bytes, little, replacing);
  view.set64(tag, entry);
  view.set64(BigInt(at), entry + 8);
  return bytes;
};

const wideSysvHash = (little: boolean, symbols: number): Buffer => {
  const table = Buffer.alloc(8 * (2 + 1 + symbols));
  const view = elf64(table, little);
  view.set64(1n, 0);
  view.set64(BigInt(symbols), 8);
  view.set64(1n, 16);
  return table;
};

const gnuHash = (little: boolean, symbols: number): Buffer => {
  const chains = symbols - 1;
  const table = Buffer.alloc(16 + 8 + 4 + chains * 4);
  const view = elf64(table, little);
  view.set32(1, 0);
  view.set32(1, 4);
  view.set32(1, 8);
  view.set32(1, 24);
  view.set32(1, 28 + (chains - 1) * 4);
  return table;
};

const wideHashImage = (machine: number, little: boolean): Buffer => {
  const image = elfHardeningFixture({
    bits: 64,
    little,
    machine,
    sections: false,
    stackChk: true,
    fortify: true,
  });
  return appendTable(image, little, wideSysvHash(little, 3), DT_HASH, DT_HASH);
};

it.each([
  ["s390x", EM_S390, false],
  ["Alpha", EM_ALPHA, true],
] as const)(
  "counts every dynamic import through 8-byte %s DT_HASH entries",
  (_label, machine, little) => {
    expect(
      states(readElfHardening(wideHashImage(machine, little)).rows),
    ).toMatchObject({
      stack_protector: "enabled",
      fortify: "enabled",
    });
  },
);

it("agrees with DT_GNU_HASH when an s390x image carries both hash tables", () => {
  const bytes = appendTable(
    wideHashImage(EM_S390, false),
    false,
    gnuHash(false, 3),
    DT_GNU_HASH,
    DT_SYMENT,
  );
  expect(states(readElfHardening(bytes).rows)).toMatchObject({
    stack_protector: "enabled",
    fortify: "enabled",
  });
});
