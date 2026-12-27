import { expect, it } from "vitest";
import {
  ELF_SHN_XINDEX,
  ElfSymbolSectionIndexTables,
  readElfSymbolSectionReference,
} from "./elfSymbolSectionIndex.js";

const layout = (overrides = {}) => ({
  type: 18,
  link: 3,
  size: 8n,
  entry_size: 4n,
  file_backed: true,
  compressed: false,
  ...overrides,
});

it.each([true, false])(
  "resolves extended indices in the ELF byte order (little=%s)",
  (little) => {
    for (const index of [0xff00, 0xfff1, 0xffff, 0x10000]) {
      const carrier = new Uint8Array(24);
      const bytes = carrier.subarray(7, 15);
      new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(
        4,
        index,
        little,
      );
      expect(
        readElfSymbolSectionReference(
          ELF_SHN_XINDEX,
          1,
          0x10001,
          little,
          bytes,
        ),
      ).toEqual({
        ok: true,
        value: { kind: "section", index },
      });
    }
  },
);

it("keeps raw special indices distinct from ordinary and extended sections", () => {
  for (const [raw, kind] of [
    [0, "undefined"],
    [0xfff1, "absolute"],
    [0xfff2, "common"],
  ] as const)
    expect(readElfSymbolSectionReference(raw, 1, 0x10001, true)).toEqual({
      ok: true,
      value: { kind },
    });
  expect(readElfSymbolSectionReference(0xff00, 1, 0x10001, true)).toEqual({
    ok: true,
    value: { kind: "reserved", index: 0xff00 },
  });
  expect(
    readElfSymbolSectionReference(1, 1, 2, true, new Uint8Array()),
  ).toEqual({
    ok: true,
    value: { kind: "section", index: 1 },
  });
  expect(readElfSymbolSectionReference(2, 1, 2, true).ok).toBe(false);
});

it.each([true, false])(
  "measures short extended section indices inside the supplied view (little=%s)",
  (little) => {
    const backing = new Uint8Array(21).fill(0xff);
    const start = 5;
    new DataView(backing.buffer).setUint32(start + 4, 42, little);
    for (const [length, availableBytes] of [0, 0, 0, 0, 0, 1, 2, 3].entries()) {
      const view = backing.subarray(start, start + length);
      expect(
        readElfSymbolSectionReference(ELF_SHN_XINDEX, 1, 70000, little, view),
      ).toEqual({
        ok: false,
        error: {
          kind: "truncated",
          message: "extended symbol section-index entry is truncated",
          extent: { availableBytes, requiredBytes: 4 },
        },
      });
    }
    expect(
      readElfSymbolSectionReference(
        ELF_SHN_XINDEX,
        1,
        70000,
        little,
        backing.subarray(start, start + 8),
      ),
    ).toEqual({ ok: true, value: { kind: "section", index: 42 } });
  },
);

it("rejects invalid symbol positions without claiming a short read", () => {
  for (const position of [
    -1,
    0.5,
    Number.NaN,
    Number.MAX_SAFE_INTEGER,
    Number.POSITIVE_INFINITY,
  ]) {
    expect(
      readElfSymbolSectionReference(
        ELF_SHN_XINDEX,
        position,
        70000,
        true,
        new Uint8Array(8),
      ),
    ).toMatchObject({ ok: false, error: { kind: "malformed" } });
  }
});

it("does not invent a section when the companion table is missing or its entry is invalid", () => {
  expect(
    readElfSymbolSectionReference(ELF_SHN_XINDEX, 1, 70000, true),
  ).toMatchObject({ ok: false, error: { kind: "malformed" } });
  for (const index of [0, 70000, 0xffffffff]) {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setUint32(4, index, true);
    expect(
      readElfSymbolSectionReference(ELF_SHN_XINDEX, 1, 70000, true, bytes),
    ).toMatchObject({ ok: false, error: { kind: "malformed" } });
  }
});

it("selects the uniquely linked companion and checks its complete declared extent", () => {
  const unrelated = layout({ link: 9 });
  const selected = layout();
  const tables = new ElfSymbolSectionIndexTables([unrelated, selected]);
  expect(tables.tableFor(3, 2n)).toEqual({ ok: true, value: selected });
  expect(tables.tableFor(4, 2n).ok).toBe(false);
  expect(tables.tableFor(3, 3n).ok).toBe(false);
  expect(
    new ElfSymbolSectionIndexTables([selected, selected]).tableFor(3, 2n).ok,
  ).toBe(false);
  for (const invalid of [
    { size: 7n },
    { size: 12n },
    { entry_size: 0n },
    { entry_size: 8n },
    { file_backed: false },
    { compressed: true },
  ])
    expect(
      new ElfSymbolSectionIndexTables([layout(invalid)]).tableFor(3, 2n).ok,
    ).toBe(false);
});
