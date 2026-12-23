import { expect, it } from "vitest";

import { inspectApplePef } from "../../../src/domain/apple/pef.js";

const bufferSource = (bytes: Buffer) => ({
  length: bytes.length,
  read: async (offset: number, length: number) =>
    bytes.subarray(offset, offset + length),
});

const buildPef = (gapBytes: number, trailingBytes = 0): Buffer => {
  const headerSize = 40;
  const sectionTableSize = 28 * 2;
  const headerEnd = headerSize + sectionTableSize;
  const sec0Data = Buffer.from([0x4e, 0x80, 0x00, 0x20]);
  const sec1Data = Buffer.from([1, 2, 3, 4, 5, 6]);
  const sec0Offset = headerEnd;
  const sec1Offset = sec0Offset + sec0Data.length + gapBytes;

  const header = Buffer.alloc(headerSize);
  header.write("Joy!peffpwpc", 0, "latin1");
  header.writeUInt32BE(1, 12);
  header.writeUInt16BE(2, 32); // sectionCount
  header.writeUInt16BE(1, 34); // instSectionCount

  const s0 = Buffer.alloc(28);
  s0.writeInt32BE(-1, 0);
  s0.writeUInt32BE(sec0Data.length, 8);
  s0.writeUInt32BE(sec0Data.length, 12);
  s0.writeUInt32BE(sec0Data.length, 16);
  s0.writeUInt32BE(sec0Offset, 20);
  s0.writeUInt8(0, 24); // code
  s0.writeUInt8(1, 25); // process

  const s1 = Buffer.alloc(28);
  s1.writeInt32BE(-1, 0);
  s1.writeUInt32BE(sec1Data.length, 8);
  s1.writeUInt32BE(sec1Data.length, 12);
  s1.writeUInt32BE(sec1Data.length, 16);
  s1.writeUInt32BE(sec1Offset, 20);
  s1.writeUInt8(3, 24); // constant
  s1.writeUInt8(1, 25); // process

  return Buffer.concat([
    header,
    s0,
    s1,
    sec0Data,
    Buffer.alloc(gapBytes, 0xaa),
    sec1Data,
    Buffer.alloc(trailingBytes, 0xbb),
  ]);
};

it("keeps a contiguous PEF container limitation-free", async () => {
  const result = await inspectApplePef(bufferSource(buildPef(0)));
  expect(result.kind).toBe("apple-pef");
  if (result.kind !== "apple-pef") return;
  expect(result.limitations).toEqual([]);
});

it("reports an interior gap between PEF sections", async () => {
  const result = await inspectApplePef(bufferSource(buildPef(64)));
  expect(result.kind).toBe("apple-pef");
  if (result.kind !== "apple-pef") return;
  expect(result.limitations).toEqual([
    "64 byte(s) in 1 range(s), starting at offset 100, lie outside the PEF header and section data and were not exposed as entries.",
  ]);
});

it("preserves the trailing-bytes message when only trailing bytes are unexposed", async () => {
  const result = await inspectApplePef(bufferSource(buildPef(0, 12)));
  expect(result.kind).toBe("apple-pef");
  if (result.kind !== "apple-pef") return;
  expect(result.limitations).toEqual([
    "12 byte(s) after the PEF header and section data, starting at offset 106, were not exposed as entries.",
  ]);
});
