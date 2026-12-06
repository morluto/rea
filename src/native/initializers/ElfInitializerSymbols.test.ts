import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { zstdByteFrame } from "../../../tests/fixtures/zstandardByteFrame.js";
import { runWithAnalysisOperationSnapshot } from "../../domain/analysisOperationSnapshot.js";
import { ZSTD_MAX_FRAMES_ENVIRONMENT } from "../../domain/compression/zstandardFrameAllowance.js";
import type { NativeSection } from "../../domain/native/nativeSectionDirectory.js";
import { InitializerNotes } from "./initializerNotes.js";
import { loadElfSymbolIndex } from "./ElfInitializerSymbols.js";

const section = (changes: Partial<NativeSection>): NativeSection => ({
  index: 0,
  name: null,
  name_state: "known",
  header_offset: 0,
  offset: 0n,
  size: 0n,
  address: 0n,
  type: 0,
  flags: 0n,
  link: 0,
  info: 0,
  entry_size: 0n,
  alignment: 1n,
  file_backed: true,
  compressed: false,
  ...changes,
});

const compressedChdr = (content: Buffer): Buffer => {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(1, 0);
  header.writeBigUInt64LE(BigInt(content.length), 8);
  header.writeBigUInt64LE(1n, 16);
  return Buffer.concat([header, deflateSync(content)]);
};

const symbolRecord = (nameOffset: number): Buffer => {
  const record = Buffer.alloc(24);
  record.writeUInt32LE(nameOffset, 0);
  record[4] = 0x12;
  record.writeUInt16LE(0xfff1, 6);
  return record;
};

/** Two symbol tables that both link one SHF_COMPRESSED string table. */
const twoTables = (strings: Buffer) => {
  const first = Buffer.concat([symbolRecord(0), symbolRecord(1)]);
  const second = Buffer.concat([symbolRecord(0), symbolRecord(7)]);
  const bytes = Buffer.concat([first, second, strings]);
  const sections = [
    section({ index: 0 }),
    section({
      index: 1,
      type: 2,
      link: 3,
      offset: 0n,
      size: 48n,
      entry_size: 24n,
    }),
    section({
      index: 2,
      type: 2,
      link: 3,
      offset: 48n,
      size: 48n,
      entry_size: 24n,
    }),
    section({
      index: 3,
      type: 3,
      offset: 96n,
      size: BigInt(strings.length),
      flags: 0x800n,
      compressed: true,
    }),
  ];
  return { bytes, sections };
};

const load = (
  bytes: Buffer,
  sections: readonly NativeSection[],
  inflateBudget: number,
) => {
  const notes = new InitializerNotes();
  const facts = {
    bits: 64 as const,
    little: true,
    machine: 62,
    bytes,
    inflateBudget,
    decodedSections: new Map<number, Buffer | null>(),
  };
  const index = loadElfSymbolIndex(facts, sections, notes);
  return { index, facts, notes };
};

it("decodes a compressed string table shared by two symbol tables once", () => {
  const names = Buffer.from("\0alpha\0beta\0", "latin1");
  const { bytes, sections } = twoTables(compressedChdr(names));
  const { index, facts } = load(bytes, sections, 4096);
  expect(index.tables.get(1)?.map((symbol) => symbol.name)).toEqual([
    null,
    "alpha",
  ]);
  expect(index.tables.get(2)?.map((symbol) => symbol.name)).toEqual([
    null,
    "beta",
  ]);
  expect(facts.inflateBudget).toBe(4096 - names.length);
  expect(index.incomplete).toBe(false);
});

it("charges a malformed shared compressed string table once and keeps its names null", () => {
  const strings = compressedChdr(Buffer.from("\0alpha\0beta\0", "latin1"));
  strings.fill(0xff, 24, 30);
  const { bytes, sections } = twoTables(strings);
  const { index, facts, notes } = load(bytes, sections, 4096);
  const charged = 4096 - (facts.inflateBudget ?? 0);
  expect(charged).toBeGreaterThan(0);
  // The same stream read through one table alone costs the same.
  const alone = load(
    bytes,
    sections.map((candidate) =>
      candidate.index === 2 ? { ...candidate, type: 0 } : candidate,
    ),
    4096,
  );
  expect(charged).toBe(4096 - (alone.facts.inflateBudget ?? 0));
  expect(facts.decodedSections.get(3)).toBeNull();
  for (const table of [1, 2])
    expect(
      index.tables.get(table)?.every((symbol) => symbol.name === null),
    ).toBe(true);
  expect(index.incomplete).toBe(true);
  expect(notes.recorded).toBeGreaterThan(0);
});

/** A zstd-compressed string table of two frames, so a one-frame allowance refuses it. */
const twoFrameStrings = (): Buffer => {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(2, 0);
  header.writeBigUInt64LE(2n, 8);
  header.writeBigUInt64LE(1n, 16);
  return Buffer.concat([header, zstdByteFrame(0x61), zstdByteFrame(0x62)]);
};

it("names the Zstandard frame allowance when it refuses a string table", () => {
  const { bytes, sections } = twoTables(twoFrameStrings());
  const { index, notes } = runWithAnalysisOperationSnapshot(
    { revision: 1, overrides: { "zstd.max_frames": 1 } },
    () => load(bytes, sections, 4096),
  );
  expect(notes.recorded).toBeGreaterThan(0);
  expect([...notes.list()].join("\n")).toContain("zstd.max_frames");
  expect(index.tables.get(1)?.every((symbol) => symbol.name === null)).toBe(
    true,
  );
  expect(index.incomplete).toBe(true);
});

it("names a misconfigured Zstandard frame allowance instead of calling the table malformed", () => {
  const { bytes, sections } = twoTables(twoFrameStrings());
  const previous = process.env[ZSTD_MAX_FRAMES_ENVIRONMENT];
  process.env[ZSTD_MAX_FRAMES_ENVIRONMENT] = "0";
  try {
    const { index, notes } = load(bytes, sections, 4096);
    const text = [...notes.list()].join("\n");
    expect(text).toContain("misconfigured");
    expect(text).not.toContain("malformed");
    expect(index.incomplete).toBe(true);
  } finally {
    if (previous === undefined) delete process.env[ZSTD_MAX_FRAMES_ENVIRONMENT];
    else process.env[ZSTD_MAX_FRAMES_ENVIRONMENT] = previous;
  }
});
