import { expect, it } from "vitest";

import {
  clipRange,
  confirmsPeSignature,
  coverageGaps,
  findSignatureMatches,
  mergeByteRanges,
  MIN_ZERO_RUN_BYTES,
  parseDxbcExtent,
  parsePeExtent,
  sampleEntropy,
  ZeroRunTracker,
} from "./rawInventory.js";

const peHeader = (sections: { rawOffset: number; rawBytes: number }[]) => {
  const header = Buffer.alloc(4096);
  header[0] = 0x4d;
  header[1] = 0x5a;
  header.writeUInt32LE(0x80, 0x3c);
  header.write("PE\0\0", 0x80, "latin1");
  header.writeUInt16LE(sections.length, 0x80 + 6);
  header.writeUInt16LE(0xe0, 0x80 + 20);
  const table = 0x80 + 24 + 0xe0;
  sections.forEach((section, index) => {
    header.writeUInt32LE(section.rawBytes, table + index * 40 + 16);
    header.writeUInt32LE(section.rawOffset, table + index * 40 + 20);
  });
  return header;
};

it("finds each signature kind at its exact offset", () => {
  const bytes = Buffer.alloc(256);
  bytes.writeUInt32LE(0xfd2fb528, 16); // zstd
  bytes.set([0x1f, 0x8b, 0x08], 32); // gzip
  bytes.writeUInt32LE(0x184d2204, 48); // lz4
  bytes.set([0x7f, 0x45, 0x4c, 0x46], 64); // ELF
  bytes.writeUInt32LE(0x07230203, 80); // SPIR-V little-endian words
  bytes.set([0x44, 0x58, 0x42, 0x43], 96); // DXBC
  bytes.set([0x44, 0x44, 0x53, 0x20], 112); // DDS
  bytes.set([0x4f, 0x67, 0x67, 0x53], 128); // Ogg
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 144); // PNG
  bytes.set([0x4d, 0x5a], 160); // MZ
  const matches = findSignatureMatches(bytes, 0);
  const byKind = new Map(matches.map((match) => [match.kind, match.offset]));
  expect(byKind.get("zstd-frame")).toBe(16);
  expect(byKind.get("gzip-stream")).toBe(32);
  expect(byKind.get("lz4-frame")).toBe(48);
  expect(byKind.get("elf-image")).toBe(64);
  expect(byKind.get("spirv-module")).toBe(80);
  expect(byKind.get("dxbc-container")).toBe(96);
  expect(byKind.get("dds-texture")).toBe(112);
  expect(byKind.get("ogg-stream")).toBe(128);
  expect(byKind.get("png-image")).toBe(144);
  expect(byKind.get("pe-image")).toBe(160);
});

it("admits only zlib headers whose check byte completes the word", () => {
  expect(
    findSignatureMatches(Buffer.from([0x78, 0xda, 0x41]), 0),
  ).toMatchObject([{ kind: "zlib-stream", offset: 0 }]);
  expect(findSignatureMatches(Buffer.from([0x78, 0xdb, 0x41]), 0)).toEqual([]);
  // A trailing 0x78 without its check byte is not a candidate.
  expect(findSignatureMatches(Buffer.from([0x41, 0x78]), 0)).toEqual([]);
});

it("reports matches against the buffer's base offset", () => {
  const bytes = Buffer.alloc(32);
  bytes.set([0x1f, 0x8b, 0x08], 7);
  expect(findSignatureMatches(bytes, 1000)).toEqual([
    { kind: "gzip-stream", offset: 1007, span: 3 },
  ]);
});

it("sizes a PE from its section table and clamps at the file end", () => {
  const header = peHeader([
    { rawOffset: 0x200, rawBytes: 0x400 },
    { rawOffset: 0x600, rawBytes: 0x800 },
  ]);
  expect(parsePeExtent(header, 0x1000, 0)).toBe(0xe00);
  // An embedded image's extent stays inside its carrier.
  expect(parsePeExtent(header, 0x1000, 0x800)).toBe(0x800);
  expect(confirmsPeSignature(header)).toBe(true);
});

it("keeps a PE candidate's extent unknown past the probe or section cap", () => {
  const beyond = peHeader([{ rawOffset: 0x200, rawBytes: 0x100 }]);
  beyond.writeUInt32LE(0x8000, 0x3c); // e_lfanew past the probed header
  expect(parsePeExtent(beyond, 0x10000, 0)).toBeNull();
  expect(confirmsPeSignature(beyond)).toBe(false);
  const crowded = peHeader([{ rawOffset: 0x200, rawBytes: 0x100 }]);
  crowded.writeUInt16LE(200, 0x80 + 6); // implausible section count
  expect(parsePeExtent(crowded, 0x10000, 0)).toBeNull();
});

it("reads the DXBC total-size field and rejects implausible sizes", () => {
  const header = Buffer.alloc(64);
  header.write("DXBC", 0, "latin1");
  header.writeUInt32LE(512, 24);
  expect(parseDxbcExtent(header, 4096, 0)).toBe(512);
  header.writeUInt32LE(8192, 24);
  expect(parseDxbcExtent(header, 4096, 0)).toBeNull();
  header.writeUInt32LE(8, 24);
  expect(parseDxbcExtent(header, 4096, 0)).toBeNull();
});

it("merges overlapping ranges and reports only the unexplained gaps", () => {
  const explained = mergeByteRanges([
    { offset: 100, length: 50 },
    { offset: 140, length: 60 },
    { offset: 400, length: 16 },
  ]);
  expect(explained).toEqual([
    { offset: 100, length: 100 },
    { offset: 400, length: 16 },
  ]);
  expect(
    coverageGaps({ offset: 0, length: 512 }, [
      ...explained,
      { offset: 300, length: 64 },
    ]),
  ).toEqual([
    { offset: 0, length: 100 },
    { offset: 200, length: 100 },
    { offset: 364, length: 36 },
    { offset: 416, length: 96 },
  ]);
});

it("clips ranges to the examined window", () => {
  const examined = { offset: 100, length: 100 };
  expect(clipRange({ offset: 50, length: 100 }, examined)).toEqual({
    offset: 100,
    length: 50,
  });
  expect(clipRange({ offset: 300, length: 10 }, examined)).toBeUndefined();
});

it("tracks zero runs across chunk boundaries and keeps short runs as content", () => {
  const tracker = new ZeroRunTracker();
  const first = Buffer.alloc(128, 0x41);
  first.fill(0, 100);
  const second = Buffer.alloc(128, 0);
  second.fill(0x41, 100);
  tracker.write(first, 0);
  tracker.write(second, 128);
  // The boundary-spanning run is 100 + 28 + 100 = 156 bytes of NUL from 100 to 228.
  const runs = tracker.finish(256);
  expect(runs).toEqual([{ offset: 100, length: 128 }]);
  expect(128 >= MIN_ZERO_RUN_BYTES).toBe(true);

  const short = new ZeroRunTracker();
  const bytes = Buffer.alloc(15, 0);
  short.write(bytes, 0);
  expect(short.finish(15)).toEqual([]);
});

it("measures high entropy for random bytes and low for padding", () => {
  const flat = Buffer.alloc(4096, 0);
  expect(sampleEntropy(flat)).toBe(0);
  const varied = Buffer.alloc(4096);
  for (let index = 0; index < varied.length; index += 1)
    varied[index] = index % 251;
  expect(sampleEntropy(varied)!).toBeGreaterThan(7);
});
