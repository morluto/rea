import { expect, it } from "vitest";
import { readElfDynamicEntry } from "./elfDynamicEntry.js";
import { readElfProgramHeader } from "./elfProgramHeader.js";
import { readElfRawTableDeclarations } from "./elfRawTableDeclarations.js";
import { elfRecordFormats } from "./elfRecords.fixture.js";
import { readElfSectionHeader } from "./elfSectionHeader.js";
import { readElfSymbol } from "./elfSymbol.js";

it.each([
  { record: "program header", read: readElfProgramHeader, 32: 32, 64: 56 },
  { record: "section header", read: readElfSectionHeader, 32: 40, 64: 64 },
  { record: "dynamic entry", read: readElfDynamicEntry, 32: 8, 64: 16 },
  { record: "symbol", read: readElfSymbol, 32: 16, 64: 24 },
  {
    record: "table declarations",
    read: (bytes: Uint8Array, elfClass: 32 | 64, littleEndian: boolean) =>
      readElfRawTableDeclarations(bytes, {
        elfClass,
        byteOrder: littleEndian ? "little" : "big",
      }),
    32: 52,
    64: 64,
  },
])("refuses every incomplete ELF $record", ({ read, ...lengths }) => {
  for (const { bits, littleEndian } of elfRecordFormats) {
    const length = lengths[bits];
    const backing = Buffer.alloc(length + 7, 0xff);
    for (let observed = 0; observed < length; observed++)
      expect(
        read(backing.subarray(7, 7 + observed), bits, littleEndian),
        `ELF${String(bits)}, ${String(observed)} bytes`,
      ).toEqual({
        ok: false,
        error: {
          kind: "truncated",
          message: expect.stringContaining("truncated"),
          extent: { availableBytes: observed, requiredBytes: length },
        },
      });
  }
});
