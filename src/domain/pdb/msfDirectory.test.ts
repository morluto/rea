import { expect, it } from "vitest";
import { MsfBlockClaims, parseMsfDirectory } from "./msfDirectory.js";
import type { MsfSuperblock } from "./msfSuperblock.js";

const NIL = 0xffffffff;

const superblock = (blockCount: number): MsfSuperblock => ({
  blockSize: 4096,
  freeBlockMapBlock: 1,
  blockCount,
  directoryBytes: 0,
  blockMapBlock: 3,
});

const directory = (
  streams: readonly { readonly size: number; readonly blocks: number[] }[],
): Buffer => {
  const words = [
    streams.length,
    ...streams.map(({ size }) => size),
    ...streams.flatMap(({ blocks }) => blocks),
  ];
  const bytes = Buffer.alloc(words.length * 4);
  words.forEach((word, index) => bytes.writeUInt32LE(word, index * 4));
  return bytes;
};

it("keeps a directory of a million empty streams compact and reads each stream on demand", () => {
  const count = 1_000_000;
  const bytes = Buffer.alloc((count + 1) * 4, 0xff);
  bytes.writeUInt32LE(count, 0);
  const table = parseMsfDirectory(
    superblock(8),
    bytes,
    new MsfBlockClaims(superblock(8)),
  );
  expect(table.count).toBe(count);
  expect(table.bytes(0)).toBeNull();
  expect(table.bytes(count - 1)).toBeNull();
  expect(table.bytes(count)).toBeUndefined();
  expect(table.stream(count - 1)).toEqual({
    bytes: null,
    blocks: new Uint32Array(0),
  });
  expect(table.stream(count)).toBeUndefined();
});

it("returns each stream's own blocks from the shared table", () => {
  const table = parseMsfDirectory(
    superblock(16),
    directory([
      { size: 5000, blocks: [4, 5] },
      { size: NIL, blocks: [] },
      { size: 0, blocks: [] },
      { size: 4096, blocks: [9] },
    ]),
    new MsfBlockClaims(superblock(16)),
  );
  expect(table.count).toBe(4);
  expect(Array.from(table.stream(0)!.blocks)).toEqual([4, 5]);
  expect(table.stream(1)).toEqual({ bytes: null, blocks: new Uint32Array(0) });
  expect(table.stream(2)).toEqual({ bytes: 0, blocks: new Uint32Array(0) });
  expect(Array.from(table.stream(3)!.blocks)).toEqual([9]);
  expect(table.bytes(3)).toBe(4096);
});

it("refuses a block that two streams both name", () => {
  expect(() =>
    parseMsfDirectory(
      superblock(16),
      directory([
        { size: 4096, blocks: [4] },
        { size: 4096, blocks: [4] },
      ]),
      new MsfBlockClaims(superblock(16)),
    ),
  ).toThrow(/another part of the container already uses/);
});

it("refuses bytes left after the block indexes the sizes require", () => {
  const bytes = Buffer.concat([
    directory([{ size: 0, blocks: [] }]),
    Buffer.alloc(4),
  ]);
  expect(() =>
    parseMsfDirectory(superblock(8), bytes, new MsfBlockClaims(superblock(8))),
  ).toThrow(/after the block indexes/);
});
