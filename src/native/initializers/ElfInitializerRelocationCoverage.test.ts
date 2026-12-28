import { describe, expect, it } from "vitest";
import { sectionRelocations } from "./ElfInitializerSymbols.js";
import { InitializerNotes } from "./initializerNotes.js";
import type { NativeSection } from "../../domain/native/nativeSectionDirectory.js";

const section = (changes: Partial<NativeSection> = {}): NativeSection => ({
  index: 0,
  name: null,
  name_state: "unavailable",
  header_offset: 0,
  offset: 0n,
  size: 24n,
  address: 0n,
  type: 1,
  flags: 0n,
  link: 0,
  info: 0,
  entry_size: 0n,
  alignment: 1n,
  file_backed: true,
  compressed: false,
  ...changes,
});

it.each([
  ["compressed", { compressed: true }],
  ["unexpected record size", { entry_size: 8n }],
  ["unreadable target", {}],
] as const)(
  "does not certify raw initializer values for %s relocations with an unknown target",
  async (_case, changes) => {
    const target = section();
    const unrelated = section();
    const relocation = section({ type: 4, info: 42, ...changes });
    const result = await sectionRelocations({
      bytes: Buffer.alloc(32),
      bits: 64,
      little: true,
      machine: 62,
      sections: [target, unrelated, relocation],
      relocatable: true,
      wanted: [{ va: 0n, sectionIndex: 0 }],
      tables: new Map(),
      notes: new InitializerNotes(),
      fileOffset: () => null,
    });
    expect(result.complete).toBe(false);
  },
);

describe("sectionRelocations partial-write coverage", () => {
  it("keeps coverage incomplete when a partial-mapping relocation lies outside wanted VA bounds", async () => {
    const bytes = Buffer.alloc(64);
    bytes.writeBigUInt64LE(0x2000n, 0);
    bytes.writeBigUInt64LE(8n, 8); // R_X86_64_RELATIVE
    bytes.writeBigInt64LE(0x100n, 16);
    const notes = new InitializerNotes();
    const result = await sectionRelocations({
      bytes,
      bits: 64,
      little: true,
      machine: 62,
      sections: [
        section({ type: 4, flags: 2n, offset: 0n, size: 24n, entry_size: 24n }),
      ],
      relocatable: false,
      wanted: [{ va: 0x100n, sectionIndex: null }],
      tables: new Map(),
      notes,
      fileOffset: (address, width) =>
        address === 0x2000n && width === 1 ? 0 : null,
    });
    expect(result.complete).toBe(false);
    expect(notes.list()).toContain(
      "A section relocation extends beyond its target mapping; affected slots are unresolved.",
    );
  });
});

it.each([
  {
    name: "an unrelated compressed",
    target: 2,
    changes: { compressed: true },
    complete: true,
    skipped: true,
  },
  {
    name: "a GNU-style .zdebug_info",
    target: 2,
    changes: { name: ".zdebug_info", name_state: "known" },
    complete: true,
    skipped: true,
  },
  {
    name: "the wanted compressed",
    target: 1,
    changes: { compressed: true },
    complete: false,
    skipped: true,
  },
  {
    name: "an uncompressed .debug_info",
    target: 2,
    changes: { name: ".debug_info", name_state: "known" },
    complete: false,
    skipped: false,
  },
] as const)(
  "reads relocations past the stored bytes of $name section as complete=$complete",
  async ({ target, changes, complete, skipped }) => {
    const bytes = Buffer.alloc(64);
    bytes.writeBigUInt64LE(0x0en, 0);
    bytes.writeBigUInt64LE((1n << 32n) | 1n, 8);
    const sections = [
      section({ type: 0, file_backed: false }),
      section({ size: 16n }),
      section({ size: 16n }),
    ];
    sections[target] = section({ size: 16n, ...changes });
    const notes = new InitializerNotes();
    const result = await sectionRelocations({
      bytes,
      bits: 64,
      little: true,
      machine: 62,
      sections: [
        ...sections,
        section({ type: 4, info: target, size: 24n, entry_size: 24n }),
      ],
      relocatable: true,
      wanted: [{ va: 0n, sectionIndex: 1 }],
      tables: new Map(),
      notes,
      fileOffset: () => null,
    });
    expect(result.complete).toBe(complete);
    expect(notes.list()).toEqual(
      skipped
        ? []
        : [
            "A section relocation extends beyond its target mapping; affected slots are unresolved.",
          ],
    );
  },
);

it("keeps an unrelated known section from invalidating a wanted slot", async () => {
  const sections = [
    section(),
    section(),
    section({ type: 4, info: 1, compressed: true }),
  ];
  const result = await sectionRelocations({
    bytes: Buffer.alloc(32),
    bits: 64,
    little: true,
    machine: 62,
    sections,
    relocatable: true,
    wanted: [{ va: 0n, sectionIndex: 0 }],
    tables: new Map(),
    notes: new InitializerNotes(),
    fileOffset: () => null,
  });
  expect(result.complete).toBe(true);
});

it.each([true, false])(
  "keeps coverage unknown for zero sh_info with compressed=%s",
  async (compressed) => {
    const sections = [
      section({ type: 0, file_backed: false }),
      section(),
      section({ type: 4, info: 0, compressed }),
    ];
    const result = await sectionRelocations({
      bytes: Buffer.alloc(32),
      bits: 64,
      little: true,
      machine: 62,
      sections,
      relocatable: true,
      wanted: [{ va: 0n, sectionIndex: 1 }],
      tables: new Map(),
      notes: new InitializerNotes(),
      fileOffset: () => null,
    });
    expect(result.complete).toBe(false);
  },
);
