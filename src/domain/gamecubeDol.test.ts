import { describe, expect, it } from "vitest";

import { parseDolHeader } from "./gamecubeDol.js";

interface SlotSpec {
  readonly offset: number;
  readonly address: number;
  readonly size: number;
}

interface DolSpec {
  readonly text?: readonly SlotSpec[];
  readonly data?: readonly SlotSpec[];
  readonly bss?: { readonly address: number; readonly size: number };
  readonly entry: number;
}

const dol = (spec: DolSpec, fileLength: number): Uint8Array => {
  const bytes = new Uint8Array(fileLength);
  const view = new DataView(bytes.buffer);
  const writeSlots = (
    slots: readonly SlotSpec[],
    offsetBase: number,
    addressBase: number,
    sizeBase: number,
  ) =>
    slots.forEach((slot, index) => {
      view.setUint32(offsetBase + index * 4, slot.offset, false);
      view.setUint32(addressBase + index * 4, slot.address, false);
      view.setUint32(sizeBase + index * 4, slot.size, false);
    });
  writeSlots(spec.text ?? [], 0x00, 0x48, 0x90);
  writeSlots(spec.data ?? [], 0x1c, 0x64, 0xac);
  view.setUint32(0xd8, spec.bss?.address ?? 0, false);
  view.setUint32(0xdc, spec.bss?.size ?? 0, false);
  view.setUint32(0xe0, spec.entry, false);
  return bytes;
};

const text = { offset: 0x100, address: 0x8000_3100, size: 0x40 };
const data = { offset: 0x140, address: 0x8000_4000, size: 0x40 };

const parse = (spec: Partial<DolSpec>, fileLength = 0x200) =>
  parseDolHeader(
    dol({ text: [text], entry: text.address, ...spec }, fileLength),
  );

describe("DOL header parsing", () => {
  it("keeps slot identity while deriving gaps in address order", () => {
    const parsed = parseDolHeader(
      dol(
        {
          text: [{ offset: 0x100, address: 0x8000_3100, size: 0x20 }],
          data: [
            { offset: 0x120, address: 0x8000_4020, size: 8 },
            { offset: 0x128, address: 0x8000_4008, size: 8 },
          ],
          bss: { address: 0x8000_4000, size: 0x30 },
          entry: 0x8000_3100,
        },
        0x130,
      ),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.bssOverlaps).toEqual([0, 1]);
    expect(
      parsed.value.sections
        .filter(({ kind }) => kind === "data")
        .map(({ index, address }) => [index, address]),
    ).toEqual([
      [0, 0x8000_4020],
      [1, 0x8000_4008],
    ]);
    expect(parsed.value.bssGaps).toEqual([
      { address: 0x8000_4000, size: 8 },
      { address: 0x8000_4010, size: 0x10 },
      { address: 0x8000_4028, size: 8 },
    ]);
  });
  it("returns a realistic layout with BSS overlapping a data section", () => {
    const bytes = dol(
      {
        text: [
          { offset: 0x100, address: 0x8000_3100, size: 0x200 },
          { offset: 0x300, address: 0x8000_3300, size: 0x100 },
        ],
        data: [
          { offset: 0x400, address: 0x8000_4000, size: 0x80 },
          { offset: 0x480, address: 0x8000_5000, size: 0x40 },
          { offset: 0x4c0, address: 0x8000_5040, size: 0x30 },
        ],
        bss: { address: 0x8000_4010, size: 0x100 },
        entry: 0x8000_3104,
      },
      0x500,
    );
    expect(parseDolHeader(bytes)).toEqual({
      ok: true,
      value: {
        sections: [
          {
            kind: "text",
            index: 0,
            fileOffset: 0x100,
            address: 0x8000_3100,
            size: 0x200,
          },
          {
            kind: "text",
            index: 1,
            fileOffset: 0x300,
            address: 0x8000_3300,
            size: 0x100,
          },
          {
            kind: "data",
            index: 0,
            fileOffset: 0x400,
            address: 0x8000_4000,
            size: 0x80,
          },
          {
            kind: "data",
            index: 1,
            fileOffset: 0x480,
            address: 0x8000_5000,
            size: 0x40,
          },
          {
            kind: "data",
            index: 2,
            fileOffset: 0x4c0,
            address: 0x8000_5040,
            size: 0x30,
          },
        ],
        bss: { address: 0x8000_4010, size: 0x100 },
        bssGaps: [{ address: 0x8000_4080, size: 0x90 }],
        bssOverlaps: [0],
        entryPoint: 0x8000_3104,
      },
    });
  });

  it("ignores zero-size slots even when their offset and address are garbage", () => {
    const bytes = dol(
      {
        text: [
          { offset: 0x100, address: 0x8000_3100, size: 0x40 },
          { offset: 0x3, address: 0x1, size: 0 },
        ],
        data: [{ offset: 0xfff_fff0, address: 0x7fff_fff1, size: 0 }],
        entry: 0x8000_3100,
      },
      0x140,
    );
    const result = parseDolHeader(bytes);
    if (!result.ok) throw new Error(result.error);
    expect(result.value.sections).toHaveLength(1);
  });
});

describe("DOL header admission", () => {
  it.each<[string, Partial<DolSpec>, number, string]>([
    [
      "file data inside the header",
      { text: [{ ...text, offset: 0xe0 }] },
      0x200,
      "text 0: file offset 0xe0 overlaps the 256-byte DOL header",
    ],
    [
      "file data past the end of the file",
      {},
      0x13c,
      "text 0: file range 0x100..0x140 exceeds the 316-byte file",
    ],
    [
      "a load address below memory",
      { text: [{ ...text, address: 0x7fff_ff00 }], entry: 0x7fff_ff00 },
      0x140,
      "text 0: load address 0x7fffff00 is below 0x80000000",
    ],
    [
      "a load range past the exclusive memory end",
      { data: [{ ...data, address: 0x817f_ffe0 }] },
      0x180,
      "data 0: load range 0x817fffe0..0x81800020 exceeds 0x81800000",
    ],
    [
      "an unaligned text file offset",
      { text: [{ ...text, offset: 0x102 }] },
      0x142,
      "text 0: file offset 0x102 must be 4-byte aligned",
    ],
    [
      "an unaligned text load address",
      { text: [{ ...text, address: 0x8000_3102 }], entry: 0x8000_3104 },
      0x140,
      "text 0: load address 0x80003102 must be 4-byte aligned",
    ],
    [
      "an unaligned text size",
      { text: [{ ...text, size: 0x42 }] },
      0x142,
      "text 0: size 0x42 must be 4-byte aligned",
    ],
    [
      "no used text section",
      { text: [], data: [data], entry: data.address },
      0x180,
      "DOL has no used text section",
    ],
    [
      "overlapping load addresses",
      {
        text: [{ ...text, size: 0x100 }],
        data: [{ offset: 0x400, address: 0x8000_3180, size: 0x40 }],
      },
      0x440,
      "text 0 and data 0 overlap in load address range",
    ],
    [
      "overlapping file ranges",
      {
        text: [
          { ...text, size: 0x100 },
          { offset: 0x180, address: 0x8000_4000, size: 0x40 },
        ],
      },
      0x200,
      "text 0 and text 1 overlap in file range",
    ],
    [
      "an entry point at the end of text",
      { entry: 0x8000_3140 },
      0x140,
      "entry point 0x80003140 is outside every used text section",
    ],
    [
      "an unaligned entry point",
      { entry: 0x8000_3102 },
      0x140,
      "entry point 0x80003102 must be 4-byte aligned",
    ],
    [
      "an entry point inside data",
      { data: [data], entry: data.address },
      0x180,
      "entry point 0x80004000 is outside every used text section",
    ],
    [
      "BSS below memory",
      { bss: { address: 0x7000_0000, size: 0x10 } },
      0x140,
      "bss: load address 0x70000000 is below 0x80000000",
    ],
    [
      "BSS past the memory end",
      { bss: { address: 0x817f_fff0, size: 0x20 } },
      0x140,
      "bss: load range 0x817ffff0..0x81800010 exceeds 0x81800000",
    ],
    [
      "BSS wrapping past 32 bits",
      { bss: { address: 0xffff_fff0, size: 0x100 } },
      0x140,
      "bss: load range 0xfffffff0..0x1000000f0 exceeds 0x81800000",
    ],
    [
      "BSS overlapping text",
      { bss: { address: 0x8000_3120, size: 0x10 } },
      0x140,
      "bss and text 0 overlap in load address range",
    ],
  ])("refuses %s", (_name, spec, fileLength, error) => {
    expect(parse(spec, fileLength)).toEqual({ ok: false, error });
  });

  it("refuses a file shorter than the 256-byte header", () => {
    expect(parseDolHeader(new Uint8Array(0xff))).toEqual({
      ok: false,
      error: "DOL header is truncated: needs 256 bytes; the file has 255",
    });
  });

  it.each<[string, Partial<DolSpec>, number]>([
    [
      "a load range ending at the exclusive memory end",
      { data: [{ ...data, address: 0x817f_ffc0 }] },
      0x180,
    ],
    [
      "unaligned data",
      { data: [{ offset: 0x140, address: 0x8000_4003, size: 0x21 }] },
      0x161,
    ],
    [
      "sections that only touch",
      { text: [text, { offset: 0x140, address: 0x8000_3140, size: 0x40 }] },
      0x180,
    ],
  ])("accepts %s", (_name, spec, fileLength) => {
    expect(parse(spec, fileLength).ok).toBe(true);
  });

  it.each([
    [
      "every data section that BSS overlaps",
      { address: 0x8000_4020, size: 0x1100 },
      [0, 1],
    ],
    ["no section around a gap", { address: 0x8000_4040, size: 0x100 }, []],
    ["zero-size BSS outside memory", { address: 0x1234_5678, size: 0 }, []],
  ])("reports BSS overlaps: %s", (_name, bss, bssOverlaps) => {
    const spec = {
      bss,
      data: [
        data,
        { offset: 0x180, address: 0x8000_5000, size: 0x40 },
        { offset: 0x1c0, address: 0x8000_6000, size: 0x40 },
      ],
    };
    expect(parse(spec)).toMatchObject({
      ok: true,
      value: { bss, bssOverlaps },
    });
  });
});
