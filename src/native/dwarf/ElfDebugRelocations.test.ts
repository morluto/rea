import { expect, it } from "vitest";
import { bufferByteSource } from "../../domain/byteSource.js";
import {
  write16,
  writeWrapped32 as write32,
  writeWrappedWord as writeWord,
} from "../BinaryInteger.fixture.js";
import { locateDwarfSectionsFromHandle } from "./DwarfSections.js";
import { parseDwarfCompileUnits } from "./DwarfUnitParser.js";
import {
  abbrevTable,
  compileUnit,
  compileUnitAbbrev,
  elfCompressedBody,
  elfDebugImage,
  frameUnit,
  uleb,
  type ElfSectionSpec,
} from "./DwarfUnits.fixture.js";

interface Layout {
  readonly bits: 32 | 64;
  readonly little: boolean;
  readonly machine: number;
  readonly encoding: "rel" | "rela";
  readonly type: number;
}

interface SymbolSpec {
  readonly section: number;
  readonly value?: number;
}

interface RecordSpec {
  readonly offset: number;
  readonly symbol: number;
  readonly addend?: number;
  readonly type?: number;
}

const X86_64: Layout = {
  bits: 64,
  little: true,
  machine: 62,
  encoding: "rela",
  type: 10,
};

const ABBREV = 2;
const STR = 3;
const LINE = 4;
const SYMTAB = 5;
const NAME_AT = 12;
const DIR_AT = 16;
const LINE_AT = 20;
const STRINGS = Buffer.from("wrong\0main.c\0/src\0", "latin1");
const SYMBOLS: readonly SymbolSpec[] = [
  { section: 0 },
  { section: ABBREV },
  { section: STR },
  { section: LINE },
  { section: STR, value: 13 },
];

const symbolTable = (
  { bits, little }: Layout,
  symbols: readonly SymbolSpec[],
): ElfSectionSpec => {
  const size = bits === 64 ? 24 : 16;
  const body = Buffer.alloc(symbols.length * size);
  symbols.forEach(({ section, value }, index) => {
    const at = index * size;
    write16(body, at + (bits === 64 ? 6 : 14), section, little);
    writeWord(
      body,
      at + (bits === 64 ? 8 : 4),
      BigInt(value ?? 0),
      bits,
      little,
    );
  });
  return { name: ".symtab", body, type: 2, entrySize: size };
};

const relocationSection = (
  layout: Layout,
  records: readonly RecordSpec[],
  target = 1,
  link = SYMTAB,
): ElfSectionSpec => {
  const { bits, little, encoding } = layout;
  const word = bits / 8;
  const entrySize = word * (encoding === "rela" ? 3 : 2);
  const body = Buffer.alloc(records.length * entrySize);
  records.forEach((record, index) => {
    const at = index * entrySize;
    const type = record.type ?? layout.type;
    const info =
      bits === 64
        ? (BigInt(record.symbol) << 32n) | BigInt(type)
        : (BigInt(record.symbol) << 8n) | BigInt(type);
    writeWord(body, at, BigInt(record.offset), bits, little);
    writeWord(body, at + word, info, bits, little);
    if (encoding === "rela")
      writeWord(
        body,
        at + word * 2,
        BigInt.asUintN(bits, BigInt(record.addend ?? 0)),
        bits,
        little,
      );
  });
  return {
    name: encoding === "rela" ? ".rela.debug_info" : ".rel.debug_info",
    body,
    type: encoding === "rela" ? 4 : 9,
    info: target,
    link,
    entrySize,
  };
};

const word32 = (value: number, little = true): Buffer => {
  const bytes = Buffer.alloc(4);
  write32(bytes, 0, value, little);
  return bytes;
};

const STRING_ABBREV = compileUnitAbbrev([
  { name: 0x03, form: 0x0e },
  { name: 0x1b, form: 0x0e },
  { name: 0x10, form: 0x17 },
]);

const RECORDS: readonly RecordSpec[] = [
  { offset: 6, symbol: 1 },
  { offset: NAME_AT, symbol: 2, addend: 6 },
  { offset: DIR_AT, symbol: 4 },
  { offset: LINE_AT, symbol: 3, addend: 0x40 },
];

const read = async (bytes: Buffer, pause?: () => Promise<void>) => {
  const located = await locateDwarfSectionsFromHandle(
    bufferByteSource(bytes),
    undefined,
    pause,
  );
  if (located.info === null) throw new Error("fixture has no .debug_info");
  return {
    located,
    walk: parseDwarfCompileUnits({
      info: located.info,
      abbrev: located.abbrev,
      str: located.str,
      lineStr: located.lineStr,
      strOffsets: located.strOffsets,
      little: located.byte_order === "little",
      infoFileOffset: located.infoFileOffset,
      pageOffset: 0,
      pageLimit: 32,
      ...(located.relocateDebugField === undefined
        ? {}
        : { relocate: located.relocateDebugField }),
    }),
  };
};

const stringImage = (
  records: readonly RecordSpec[],
  layout: Layout = X86_64,
  options: {
    readonly symbols?: readonly SymbolSpec[];
    readonly relocation?: Partial<ElfSectionSpec>;
    readonly extra?: readonly ElfSectionSpec[];
  } = {},
): Buffer => {
  const stored = (addend: number) =>
    word32(layout.encoding === "rel" ? addend : 0, layout.little);
  return elfDebugImage(
    {
      info: compileUnit({
        little: layout.little,
        attributes: [stored(6), stored(0), stored(0x40)],
      }),
      abbrev: STRING_ABBREV,
      str: STRINGS,
    },
    {
      bits: layout.bits,
      little: layout.little,
      machine: layout.machine,
      extra: [
        { name: ".debug_line", body: Buffer.alloc(0x80) },
        symbolTable(layout, options.symbols ?? SYMBOLS),
        { ...relocationSection(layout, records), ...options.relocation },
        ...(options.extra ?? []),
      ],
    },
  );
};

const UNRESOLVED = { state: "unresolved", value: null };

it.each([
  ["x86-64 RELA", X86_64],
  ["x32 RELA", { ...X86_64, bits: 32 }],
  ["i386 REL", { ...X86_64, bits: 32, machine: 3, encoding: "rel", type: 1 }],
  ["ARM REL", { ...X86_64, bits: 32, machine: 40, encoding: "rel", type: 2 }],
  [
    "big-endian MIPS REL",
    { bits: 32, little: false, machine: 8, encoding: "rel", type: 2 },
  ],
  [
    "big-endian s390x RELA",
    { bits: 64, little: false, machine: 22, encoding: "rela", type: 4 },
  ],
] as const)(
  "resolves strings and stmt_list through %s records",
  async (_, layout) => {
    const { located, walk } = await read(stringImage(RECORDS, layout));
    expect(located.unappliedDebugRelocations).toEqual([]);
    expect(walk.units[0]).toMatchObject({
      abbrev_offset: 0,
      name: { state: "present", value: "main.c" },
      comp_dir: { state: "present", value: "/src" },
      stmt_list: { state: "present", value: 0x40 },
      issues: [],
    });
  },
);

it("resolves 64-bit DWARF offsets", async () => {
  const layout = { ...X86_64, type: 1 };
  const bytes = elfDebugImage(
    {
      info: compileUnit({
        dwarf64: true,
        attributes: [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)],
      }),
      abbrev: STRING_ABBREV,
      str: STRINGS,
    },
    {
      extra: [
        { name: ".debug_line", body: Buffer.alloc(0x80) },
        symbolTable(layout, SYMBOLS),
        relocationSection(layout, [
          { offset: 14, symbol: 1 },
          { offset: 24, symbol: 2, addend: 6 },
          { offset: 32, symbol: 4 },
          { offset: 40, symbol: 3, addend: 0x40 },
        ]),
      ],
    },
  );
  expect((await read(bytes)).walk.units[0]).toMatchObject({
    name: { state: "present", value: "main.c" },
    comp_dir: { state: "present", value: "/src" },
    stmt_list: { state: "present", value: 0x40 },
    issues: [],
  });
});

it("selects each merged unit's abbreviation table through its relocation", async () => {
  const first = compileUnitAbbrev([{ name: 0x03, form: 0x08 }]);
  const second = abbrevTable([
    {
      code: 1,
      tag: 0x11,
      children: false,
      attributes: [{ name: 0x25, form: 0x08 }],
    },
  ]);
  const unit = compileUnit({ attributes: [Buffer.from("text\0")] });
  const bytes = elfDebugImage(
    {
      info: Buffer.concat([unit, unit]),
      abbrev: Buffer.concat([first, second]),
      str: STRINGS,
    },
    {
      extra: [
        { name: ".debug_line", body: Buffer.alloc(0) },
        symbolTable(X86_64, SYMBOLS),
        relocationSection(X86_64, [
          { offset: 6, symbol: 1 },
          { offset: unit.length + 6, symbol: 1, addend: first.length },
        ]),
      ],
    },
  );
  const { walk } = await read(bytes);
  expect(walk.units).toMatchObject([
    { abbrev_offset: 0, name: { value: "text" }, issues: [] },
    { abbrev_offset: first.length, producer: { value: "text" }, issues: [] },
  ]);
});

it("resolves strx strings through relocated bases and string offsets", async () => {
  const strOffsets = frameUnit(
    Buffer.concat([Buffer.from([5, 0, 0, 0]), Buffer.alloc(8)]),
  );
  const symtab = 6;
  const image = (stringOffsets: Partial<ElfSectionSpec>) =>
    elfDebugImage(
      {
        info: compileUnit({
          version: 5,
          attributes: [uleb(1), Buffer.alloc(4)],
        }),
        abbrev: compileUnitAbbrev([
          { name: 0x03, form: 0x1a },
          { name: 0x72, form: 0x17 },
        ]),
        str: STRINGS,
        strOffsets,
      },
      {
        extra: [
          { name: ".debug_line", body: Buffer.alloc(0) },
          symbolTable(X86_64, [
            { section: 0 },
            { section: STR },
            { section: 4 },
          ]),
          relocationSection(
            X86_64,
            [{ offset: 14, symbol: 2, addend: 8 }],
            1,
            symtab,
          ),
          {
            ...relocationSection(
              X86_64,
              [
                { offset: 8, symbol: 1 },
                { offset: 12, symbol: 1, addend: 6 },
              ],
              4,
              symtab,
            ),
            name: ".rela.debug_str_offsets",
            ...stringOffsets,
          },
        ],
      },
    );
  expect((await read(image({}))).walk.units[0]).toMatchObject({
    name: { state: "present", value: "main.c" },
    issues: [],
  });
  const undecoded = await read(image({ type: 0x40000014 }));
  expect(undecoded.located.unappliedDebugRelocations).toEqual([
    ".rela.debug_str_offsets",
  ]);
  expect(undecoded.walk.units[0]?.name).toEqual(UNRESOLVED);
});

it("applies records to decompressed .debug_info", async () => {
  const info = compileUnit({
    attributes: [Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(4)],
  });
  const bytes = elfDebugImage(
    {
      info: elfCompressedBody(info, "zlib"),
      abbrev: STRING_ABBREV,
      str: STRINGS,
    },
    {
      infoFlags: 0x800n,
      extra: [
        { name: ".debug_line", body: Buffer.alloc(0) },
        symbolTable(X86_64, SYMBOLS),
        relocationSection(X86_64, RECORDS),
      ],
    },
  );
  expect((await read(bytes)).walk.units[0]?.name.value).toBe("main.c");
});

it("finds records in tables that are not sorted by offset", async () => {
  const { walk } = await read(stringImage([...RECORDS].reverse()));
  expect(walk.units[0]).toMatchObject({
    name: { value: "main.c" },
    comp_dir: { value: "/src" },
    stmt_list: { value: 0x40 },
    issues: [],
  });
});

it.each<[string, readonly RecordSpec[]]>([
  ["an undecoded kind", [{ offset: NAME_AT, symbol: 2, type: 21 }]],
  [
    "two records at one offset",
    [
      { offset: NAME_AT, symbol: 2 },
      { offset: NAME_AT, symbol: 2, addend: 6 },
    ],
  ],
  ["a symbol in another section", [{ offset: NAME_AT, symbol: 1 }]],
  ["an undefined symbol", [{ offset: NAME_AT, symbol: 0 }]],
  ["a symbol outside the table", [{ offset: NAME_AT, symbol: 99 }]],
  ["a negative result", [{ offset: NAME_AT, symbol: 2, addend: -1 }]],
])("leaves only the affected field unresolved for %s", async (_, name) => {
  const { located, walk } = await read(
    stringImage([RECORDS[0]!, ...name, ...RECORDS.slice(2)]),
  );
  expect(located.unappliedDebugRelocations).toEqual([]);
  expect(walk.units[0]).toMatchObject({
    name: UNRESOLVED,
    comp_dir: { state: "present", value: "/src" },
    stmt_list: { state: "present", value: 0x40 },
  });
  expect(walk.units[0]?.issues.map(({ code }) => code)).toEqual([
    "unapplied_relocation",
  ]);
});

it.each<[string, RecordSpec, readonly string[]]>([
  [
    "starts inside one field and ends in the next",
    { offset: NAME_AT + 2, symbol: 2 },
    ["name", "comp_dir"],
  ],
  [
    "starts at one field and covers the next",
    { offset: NAME_AT, symbol: 2, type: 1 },
    ["name", "comp_dir"],
  ],
  [
    "ends in the first byte of a field",
    { offset: LINE_AT - 7, symbol: 2, type: 1 },
    ["name", "comp_dir", "stmt_list"],
  ],
  [
    "starts at the last byte of a field",
    { offset: LINE_AT + 3, symbol: 2 },
    ["stmt_list"],
  ],
])(
  "leaves every field unresolved that a second record covers when it %s",
  async (_, overlapping, affected) => {
    const resolved = {
      name: { state: "present", value: "main.c" },
      comp_dir: { state: "present", value: "/src" },
      stmt_list: { state: "present", value: 0x40 },
    };
    for (const records of [
      [...RECORDS, overlapping].sort((a, b) => a.offset - b.offset),
      [overlapping, ...[...RECORDS].reverse()],
    ]) {
      const { walk } = await read(stringImage(records));
      expect(walk.units[0]).toMatchObject({
        ...resolved,
        ...Object.fromEntries(affected.map((field) => [field, UNRESOLVED])),
      });
    }
  },
);

it("ignores R_NONE records", async () => {
  const { walk } = await read(
    stringImage([
      ...RECORDS.slice(0, 2),
      { offset: NAME_AT, symbol: 0, type: 0 },
      ...RECORDS.slice(2),
    ]),
  );
  expect(walk.units[0]?.name.value).toBe("main.c");
});

it.each<[string, Buffer]>([
  ["an unsupported machine", stringImage(RECORDS, { ...X86_64, machine: 8 })],
  [
    "a wrong entry size",
    stringImage(RECORDS, X86_64, { relocation: { entrySize: 16 } }),
  ],
  [
    "a link that is not a symbol table",
    stringImage(RECORDS, X86_64, { relocation: { link: LINE } }),
  ],
  [
    "a partial record",
    stringImage(RECORDS, X86_64, { relocation: { body: Buffer.alloc(30) } }),
  ],
])("names the table left unapplied by %s", async (_, bytes) => {
  const { located, walk } = await read(bytes);
  expect(located.unappliedDebugRelocations).toEqual([".rela.debug_info"]);
  expect(walk.units[0]).toMatchObject({
    abbrev_offset: 0,
    name: UNRESOLVED,
    comp_dir: UNRESOLVED,
    stmt_list: UNRESOLVED,
  });
});

it("resolves symbols whose section index is extended", async () => {
  const symbols = SYMBOLS.map((symbol, index) =>
    index === 2 ? { ...symbol, section: 0xffff } : symbol,
  );
  const companion = Buffer.alloc(symbols.length * 4);
  write32(companion, 8, STR, true);
  const extended = await read(
    stringImage(RECORDS, X86_64, {
      symbols,
      extra: [
        {
          name: ".symtab_shndx",
          body: companion,
          type: 18,
          link: SYMTAB,
          entrySize: 4,
        },
      ],
    }),
  );
  expect(extended.walk.units[0]?.name.value).toBe("main.c");
  const missing = await read(stringImage(RECORDS, X86_64, { symbols }));
  expect(missing.walk.units[0]?.name).toEqual(UNRESOLVED);
});

it("stops while indexing records when the caller cancels", async () => {
  const bytes = stringImage(RECORDS);
  let allowed = 0;
  await read(bytes, () => {
    allowed += 1;
    return Promise.resolve();
  });
  let calls = 0;
  await expect(
    read(bytes, () => {
      calls += 1;
      return calls === allowed
        ? Promise.reject(new Error("cancelled"))
        : Promise.resolve();
    }),
  ).rejects.toThrow("cancelled");
});

it("orders a large unsorted table in steps that the caller can cancel", async () => {
  const padding = Array.from({ length: 200_000 }, (_, index) => ({
    offset: 1_000_000 - index,
    symbol: 0,
    type: 0,
  }));
  const unsorted = [...RECORDS].reverse();
  const small = stringImage(unsorted);
  const large = stringImage([...padding, ...unsorted]);
  let pauses = 0;
  const count = () => {
    pauses += 1;
    return Promise.resolve();
  };
  await read(small, count);
  const beforeOrdering = pauses;
  pauses = 0;
  const { walk } = await read(large, count);
  expect(walk.units[0]).toMatchObject({
    name: { value: "main.c" },
    comp_dir: { value: "/src" },
    stmt_list: { value: 0x40 },
    issues: [],
  });
  const total = pauses;
  expect(total).toBeGreaterThan(beforeOrdering + 1);
  for (const stop of [beforeOrdering + 1, total]) {
    let calls = 0;
    await expect(
      read(large, () => {
        calls += 1;
        return calls === stop
          ? Promise.reject(new Error("cancelled"))
          : Promise.resolve();
      }),
    ).rejects.toThrow("cancelled");
    expect(calls).toBe(stop);
  }
});

it("does not wrap an overflowing 32-bit RELA string offset", async () => {
  const x32: Layout = { ...X86_64, bits: 32 };
  const symbols = SYMBOLS.map((symbol, index) =>
    index === 2 ? { section: STR, value: 0xffff_fffe } : symbol,
  );
  const { walk } = await read(
    stringImage([{ offset: NAME_AT, symbol: 2, addend: 8 }], x32, { symbols }),
  );
  expect(walk.units[0]).toMatchObject({
    name: UNRESOLVED,
    issues: [{ code: "unapplied_relocation" }],
  });
});
