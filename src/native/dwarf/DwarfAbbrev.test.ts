import { describe, expect, it } from "vitest";
import { MAX_DWARF_ABBREV_ENTRIES } from "../../domain/native/dwarfUnits.js";
import { DwarfAbbrevCache } from "./DwarfAbbrev.js";
import { abbrevTable, compileUnitAbbrev, uleb } from "./DwarfUnits.fixture.js";

const cache = (bytes: Buffer) => new DwarfAbbrevCache(bytes, true);

it("distinguishes a DWARF table terminator from a null abbreviation tag", () => {
  expect(cache(Buffer.of(0)).get(0)).toMatchObject({
    kind: "ok",
    end: 1,
    entries: new Map(),
  });
  const bytes = abbrevTable([
    { code: 1, tag: 0, children: false, attributes: [] },
  ]);
  expect(cache(bytes).get(0)).toMatchObject({
    kind: "malformed",
    message: "Abbreviation tag must be nonzero",
  });
});

describe("DWARF abbreviation tables", () => {
  const abbrevTableOfSize = (entries: number) =>
    abbrevTable(
      Array.from({ length: entries }, (_, index) => ({
        code: index + 1,
        tag: 0x11,
        children: false,
        attributes: [],
      })),
    );

  it("parses implicit_const and caches the table", () => {
    const bytes = compileUnitAbbrev([
      { name: 0x13, form: 0x21, implicit: 0x1c },
    ]);
    const table = cache(bytes);
    const first = table.get(0);
    expect(first).toBe(table.get(0));
    expect(first).toMatchObject({ kind: "ok" });
    if (first.kind !== "ok") return;
    expect(first.entries.get(1)?.attributes[0]).toMatchObject({
      name: 0x13,
      form: 0x21,
      implicit: 28n,
    });
  });

  it("rejects duplicate codes and a children flag other than 0 or 1", () => {
    const entry = Buffer.concat([
      uleb(7),
      uleb(0x11),
      Buffer.from([0]),
      uleb(0),
      uleb(0),
    ]);
    const duplicate = Buffer.concat([
      entry,
      uleb(7),
      uleb(0x11),
      Buffer.from([0]),
    ]);
    expect(cache(duplicate).get(0)).toMatchObject({
      kind: "malformed",
      message: "Duplicate abbreviation code 7",
    });
    const children = Buffer.concat([uleb(1), uleb(0x11), Buffer.from([2])]);
    expect(cache(children).get(0)).toMatchObject({
      kind: "malformed",
      message: "Abbreviation children flag is not 0 or 1",
    });
  });

  it("rejects offsets outside the section, including the exact end", () => {
    const table = cache(Buffer.of(0));
    for (const offset of [-1, 1, 4])
      expect(table.get(offset)).toEqual({ kind: "out-of-range" });
    expect(cache(Buffer.alloc(0)).get(0)).toEqual({ kind: "out-of-range" });
  });

  it("stops at the abbreviation entry budget", () => {
    const entries = Array.from(
      { length: MAX_DWARF_ABBREV_ENTRIES + 1 },
      (_, index) =>
        Buffer.concat([
          uleb(index + 1),
          uleb(0x11),
          Buffer.from([0]),
          uleb(0),
          uleb(0),
        ]),
    );
    const parsed = cache(Buffer.concat(entries)).get(0);
    expect(parsed.kind).toBe("budget");
  });

  it.each([
    { name: 0, form: 0x0b },
    { name: 0x25, form: 0 },
  ])("rejects a half-zero attribute pair $name/$form", (attribute) => {
    expect(cache(compileUnitAbbrev([attribute])).get(0)).toMatchObject({
      kind: "malformed",
    });
  });

  it("accepts unknown nonzero attributes before the zero-pair terminator", () => {
    const attribute = { name: 0x2001, form: 0x0b };
    const parsed = cache(compileUnitAbbrev([attribute])).get(0);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    expect(parsed.entries.get(1)?.attributes).toEqual([
      { ...attribute, implicit: null },
    ]);
  });

  it("applies the entry budget per table and evicts instead of refusing a later table", () => {
    const full = abbrevTableOfSize(MAX_DWARF_ABBREV_ENTRIES);
    const next = compileUnitAbbrev([]);
    const tables = cache(Buffer.concat([full, next]));
    const first = tables.get(0);
    expect(first.kind).toBe("ok");
    const second = tables.get(full.length);
    expect(second.kind).toBe("ok");
    if (second.kind === "ok") expect(second.entries.size).toBe(1);
    expect(tables.get(0)).not.toBe(first);
    expect(tables.get(0)).toEqual(first);
  });

  it("refreshes reused tables and evicts only the least recently used table", () => {
    const first = abbrevTableOfSize(1);
    const second = abbrevTableOfSize(MAX_DWARF_ABBREV_ENTRIES - 1);
    const third = abbrevTableOfSize(1);
    const secondOffset = first.length;
    const thirdOffset = secondOffset + second.length;
    const tables = cache(Buffer.concat([first, second, third]));

    const hot = tables.get(0);
    const cold = tables.get(secondOffset);
    expect(hot.kind).toBe("ok");
    expect(cold.kind).toBe("ok");
    expect(tables.get(0)).toBe(hot);

    const inserted = tables.get(thirdOffset);
    expect(inserted.kind).toBe("ok");
    expect(tables.get(0)).toBe(hot);
    expect(tables.get(thirdOffset)).toBe(inserted);

    const reloaded = tables.get(secondOffset);
    expect(reloaded).not.toBe(cold);
    expect(reloaded).toEqual(cold);
  });

  it("recognizes a section that holds exactly one table", () => {
    const table = compileUnitAbbrev([]);
    expect(cache(table).holdsOneTable()).toBe(true);
    expect(cache(Buffer.concat([table, table])).holdsOneTable()).toBe(false);
    expect(cache(Buffer.from([1])).holdsOneTable()).toBe(false);
  });

  it("bounds aggregate parsing work when overlapping tables evict each other", () => {
    const full = abbrevTableOfSize(MAX_DWARF_ABBREV_ENTRIES);
    const tables = cache(full);
    const secondOffset = 5;
    expect(tables.get(0).kind).toBe("ok");
    let exhausted = false;
    for (let index = 0; index < 256; index += 1) {
      const offset = index % 2 === 0 ? secondOffset : 0;
      const result = tables.get(offset);
      if (result.kind === "budget") {
        expect(result.message).toContain("aggregate parsing work allowance");
        expect(tables.get(offset)).toBe(result);
        exhausted = true;
        break;
      }
      expect(result.kind).toBe("ok");
    }
    expect(exhausted).toBe(true);
  });
});

describe("DWARF abbreviation hasLowPc precomputation", () => {
  it("records whether DW_AT_low_pc is present on each entry", () => {
    const bytes = abbrevTable([
      {
        code: 1,
        tag: 0x11,
        children: false,
        attributes: [
          { name: 0x03, form: 0x08 },
          { name: 0x11, form: 0x01 },
        ],
      },
      {
        code: 2,
        tag: 0x11,
        children: false,
        attributes: [{ name: 0x03, form: 0x08 }],
      },
    ]);
    const parsed = cache(bytes).get(0);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    expect(parsed.entries.get(1)?.hasLowPc).toBe(true);
    expect(parsed.entries.get(2)?.hasLowPc).toBe(false);
  });
});
