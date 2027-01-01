import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { readMipsElfMetadata } from "./MipsElfMetadata.js";
import { aps2Relocations } from "../../tests/fixtures/elfAndroidPacked.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

const payloadOffset = 132;
const source = (
  kind: "abi" | "attributes",
  storage: "plain" | "compressed" | "flagged-plain",
  little: boolean,
) => {
  const payload =
    kind === "abi"
      ? Buffer.from([0, 0, 32, 2, 1, 1, 0, 5, ...Array<number>(16).fill(0)])
      : Buffer.from([
          0x41,
          ...Array<number>(4).fill(0),
          0x67,
          0x6e,
          0x75,
          0,
          1,
          ...Array<number>(4).fill(0),
          4,
          1,
          8,
          0,
        ]);
  const word = (buffer: Buffer, value: number, at: number) =>
    little ? buffer.writeUInt32LE(value, at) : buffer.writeUInt32BE(value, at);
  if (kind === "attributes") {
    word(payload, 17, 1);
    word(payload, 9, 10);
  }
  const compressionHeader = Buffer.alloc(12);
  word(compressionHeader, 1, 0);
  word(compressionHeader, payload.length, 4);
  word(compressionHeader, 4, 8);
  const stored =
    storage === "compressed"
      ? Buffer.concat([compressionHeader, deflateSync(payload)])
      : payload;
  const bytes = Buffer.alloc(payloadOffset + stored.length);
  const half = (value: number, at: number) =>
    little ? bytes.writeUInt16LE(value, at) : bytes.writeUInt16BE(value, at);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, little ? 1 : 2, 1]);
  half(2, 16);
  half(8, 18);
  word(bytes, 1, 20);
  word(bytes, 52, 32);
  word(bytes, 0x70001001, 36);
  half(52, 40);
  half(32, 42);
  half(40, 46);
  half(2, 48);
  word(bytes, kind === "abi" ? 0x7000002a : 0x6ffffff5, 96);
  word(bytes, storage === "plain" ? 0 : 0x800, 100);
  word(bytes, payloadOffset, 108);
  word(bytes, stored.length, 112);
  stored.copy(bytes, payloadOffset);
  return bytes;
};

const readBufferMetadata = async (
  bytes: Buffer,
  byteOrder: "little" | "big",
  type: number,
) => {
  const reads: number[] = [];
  const handle = {
    stat: async () => ({ size: bytes.length }),
    read: async (
      target: Buffer,
      at: number,
      length: number,
      offset: number,
    ) => {
      reads.push(offset);
      return {
        bytesRead: bytes.copy(target, at, offset, offset + length),
      };
    },
  } as unknown as FileHandle;
  const result = await readMipsElfMetadata(
    handle,
    {
      elfClass: 32,
      byteOrder,
      type,
      flags: 0x70001001,
    },
    () => {},
  );
  return { result, reads };
};

for (const little of [false, true])
  for (const kind of ["abi", "attributes"] as const)
    it.each(["plain", "compressed", "flagged-plain"] as const)(
      `reads declared ${kind} storage as %s (little=${little})`,
      async (storage) => {
        const bytes = source(kind, storage, little);
        const original = Buffer.from(bytes);
        const { result, reads } = await readBufferMetadata(
          bytes,
          little ? "little" : "big",
          2,
        );
        if (storage === "plain") {
          expect(result).toMatchObject({
            ok: true,
            value:
              kind === "abi"
                ? { abiFlags: { version: 0, fpAbi: 5 } }
                : { gnuAttributes: { fpAbi: 1, msa: 0 } },
          });
          expect(reads).toContain(payloadOffset);
        } else {
          expect(result).toMatchObject({
            ok: false,
            error: expect.stringContaining(
              `compressed ${kind === "abi" ? "ABI flags" : "GNU attributes"} at file offset ${payloadOffset}`,
            ),
          });
          expect(reads).not.toContain(payloadOffset);
        }
        expect(bytes.equals(original)).toBe(true);
      },
    );

const abiProgramHeader = (
  little: boolean,
  fileSize: number,
  memorySize: number,
) => {
  const bytes = Buffer.alloc(108);
  const half = (value: number, at: number) =>
    little ? bytes.writeUInt16LE(value, at) : bytes.writeUInt16BE(value, at);
  const word = (value: number, at: number) =>
    little ? bytes.writeUInt32LE(value, at) : bytes.writeUInt32BE(value, at);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, little ? 1 : 2, 1]);
  half(2, 16);
  half(8, 18);
  word(1, 20);
  word(52, 28);
  word(0x70001001, 36);
  half(52, 40);
  half(32, 42);
  half(1, 44);
  half(40, 46);
  word(0x70000003, 52);
  word(84, 56);
  word(fileSize, 68);
  word(memorySize, 72);
  bytes.set([0, 0, 32, 2, 1, 1, 0, 5], 84);
  return bytes;
};

it.each([false, true])(
  "keeps ABI flags unknown when a debug file declares the record without its bytes (little=%s)",
  async (little) => {
    const byteOrder = little ? "little" : "big";
    const kept = await readBufferMetadata(
      abiProgramHeader(little, 24, 24),
      byteOrder,
      2,
    );
    expect(kept.result).toMatchObject({
      ok: true,
      value: { abiFlags: { fpAbi: 5 }, limitations: [] },
    });
    const removed = await readBufferMetadata(
      abiProgramHeader(little, 0, 24),
      byteOrder,
      2,
    );
    expect(removed.result).toEqual({
      ok: true,
      value: {
        abiFlags: null,
        gnuAttributes: null,
        limitations: [
          {
            kind: "unexamined_declarations",
            message: expect.stringContaining("has no bytes in this file"),
          },
        ],
      },
    });
    expect(removed.reads).not.toContain(84);
  },
);

it.each([
  [0, 0],
  [0, 23],
  [23, 24],
])(
  "rejects an ABI record of %i file bytes and %i memory bytes",
  async (fileSize, memorySize) => {
    const { result } = await readBufferMetadata(
      abiProgramHeader(true, fileSize, memorySize),
      "little",
      2,
    );
    expect(result).toMatchObject({
      ok: false,
      error: "unsupported MIPS ABI record size; expected 24 bytes",
    });
  },
);

it.each([false, true])(
  "retains unknown shared-load coverage for compressed relocation declarations (%s)",
  async (compressed) => {
    const bytes = Buffer.alloc(4112);
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    bytes.writeUInt16LE(3, 16);
    bytes.writeUInt16LE(8, 18);
    bytes.writeUInt32LE(1, 20);
    bytes.writeUInt32LE(52, 28);
    bytes.writeUInt32LE(128, 32);
    bytes.writeUInt32LE(0x70001001, 36);
    bytes.writeUInt16LE(52, 40);
    bytes.writeUInt16LE(32, 42);
    bytes.writeUInt16LE(2, 44);
    bytes.writeUInt16LE(40, 46);
    bytes.writeUInt16LE(2, 48);
    bytes.writeUInt32LE(1, 52);
    bytes.writeUInt32LE(bytes.length, 68);
    bytes.writeUInt32LE(bytes.length, 72);
    bytes.writeUInt32LE(2, 84);
    bytes.writeUInt32LE(256, 88);
    bytes.writeUInt32LE(256, 92);
    bytes.writeUInt32LE(32, 100);
    bytes.writeUInt32LE(32, 104);
    bytes.writeUInt32LE(9, 172);
    bytes.writeUInt32LE(compressed ? 0x800 : 0, 176);
    bytes.writeUInt32LE(4096, 184);
    bytes.writeUInt32LE(16, 188);
    bytes.writeUInt32LE(8, 204);
    for (const [index, tag, value] of [
      [0, 17, 4096],
      [1, 18, 16],
      [2, 19, 8],
    ] as const) {
      bytes.writeUInt32LE(tag, 256 + index * 8);
      bytes.writeUInt32LE(value, 260 + index * 8);
    }
    const { result, reads } = await readBufferMetadata(bytes, "little", 3);
    expect(result).toMatchObject({
      ok: true,
      value: {
        abiFlags: null,
        sharedLoad: compressed
          ? {
              status: "unavailable",
              reason: expect.stringContaining("compressed storage"),
            }
          : { status: "complete", relocationCount: 2, relocationTypes: [0] },
      },
    });
    expect(reads.includes(4096)).toBe(!compressed);
  },
);

const relrWord = Buffer.from([0, 3, 0, 0]);
const packedRel = aps2Relocations([{ offset: 768n, info: 3n }], "rel");

it.each([
  { name: "absent", tags: [], payload: Buffer.alloc(0), count: 0 },
  {
    name: "shared name and PIE declarations",
    tags: [
      [14, 1],
      [0x6ffffffb, 0x08000000],
    ],
    payload: Buffer.alloc(0),
    count: 0,
    identity: { declaresSoname: true, declaresPie: true },
  },
  {
    name: "ordinary REL",
    tags: [
      [17, 512],
      [18, 8],
      [19, 8],
    ],
    payload: Buffer.from([0, 3, 0, 0, 3, 0, 0, 0]),
    count: 1,
  },
  {
    name: "standard RELR",
    tags: [
      [36, 512],
      [35, relrWord.length],
      [37, 4],
    ],
    payload: relrWord,
    reason: "shared RELR relocation declarations",
  },
  {
    name: "Android RELR",
    tags: [
      [0x6fffe000, 512],
      [0x6fffe001, relrWord.length],
      [0x6fffe003, 4],
    ],
    payload: relrWord,
    reason: "Android relocation declarations",
  },
  {
    name: "Android packed REL",
    tags: [
      [0x6000000f, 512],
      [0x60000010, packedRel.length],
    ],
    payload: packedRel,
    reason: "Android relocation declarations",
  },
  {
    name: "Android RELR section",
    tags: [],
    payload: relrWord,
    sectionType: 0x6fffff00,
    reason: "section relocation declarations",
  },
  {
    name: "Android packed REL section",
    tags: [],
    payload: packedRel,
    sectionType: 0x60000001,
    reason: "section relocation declarations",
  },
] as const)(
  "reports only inspected MIPS shared relocations ($name)",
  async (row) => {
    const bytes = Buffer.alloc(1024);
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    bytes.writeUInt16LE(3, 16);
    bytes.writeUInt16LE(8, 18);
    bytes.writeUInt32LE(1, 20);
    bytes.writeUInt32LE(52, 28);
    bytes.writeUInt32LE(0x70001001, 36);
    bytes.writeUInt16LE(52, 40);
    bytes.writeUInt16LE(32, 42);
    bytes.writeUInt16LE(2, 44);
    bytes.writeUInt16LE(40, 46);
    bytes.writeUInt32LE(1, 52);
    bytes.writeUInt32LE(bytes.length, 68);
    bytes.writeUInt32LE(bytes.length, 72);
    bytes.writeUInt32LE(2, 84);
    bytes.writeUInt32LE(256, 88);
    bytes.writeUInt32LE(256, 92);
    bytes.writeUInt32LE((row.tags.length + 1) * 8, 100);
    bytes.writeUInt32LE((row.tags.length + 1) * 8, 104);
    for (const [index, [tag, value]] of row.tags.entries()) {
      bytes.writeUInt32LE(tag, 256 + index * 8);
      bytes.writeUInt32LE(value, 260 + index * 8);
    }
    if ("sectionType" in row) {
      bytes.writeUInt32LE(640, 32);
      bytes.writeUInt16LE(2, 48);
      bytes.writeUInt32LE(row.sectionType, 684);
      bytes.writeUInt32LE(512, 696);
      bytes.writeUInt32LE(row.payload.length, 700);
    }
    row.payload.copy(bytes, 512);
    const path = join(
      await createTestTempDirectory("rea-mips-relocations-"),
      "image.elf",
    );
    await writeFile(path, bytes);
    const handle = closedAfterTest(await open(path, "r"));
    const result = await readMipsElfMetadata(
      handle,
      { elfClass: 32, byteOrder: "little", type: 3, flags: 0x70001001 },
      () => {},
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        sharedLoad:
          "reason" in row
            ? {
                status: "unavailable",
                reason: expect.stringContaining(row.reason),
              }
            : {
                status: "complete",
                relocationCount: row.count,
                ...("identity" in row ? row.identity : {}),
              },
      },
    });
  },
);
