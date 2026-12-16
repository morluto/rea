import { expect, it } from "vitest";

import { amigaLoadFile, amigaObjectFile } from "./amigaHunk.fixture.js";
import { AMIGA_HUNK_SYMBOL_LIMIT, parseAmigaHunk } from "./amigaHunk.js";

const words = (...values: number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4));
  return bytes;
};
const debug = words(0x3f1, 1, 0x44424721);
const symbols = words(0x3f0, 1, 0x64626700, 368, 0);
const end = words(0x3f2);
const tail = Buffer.concat([debug, symbols, end]);
const bss = {
  type: "bss" as const,
  longwords: 10,
  symbols: [{ name: "bss", offset: 0 }],
};
const load = (trailing: Buffer = Buffer.alloc(0)) =>
  amigaLoadFile({ hunks: [bss], trailing });

it("accepts a GCC trailing debug group without assigning its symbols to BSS", () => {
  expect(parseAmigaHunk(load()).limitations).toEqual([]);
  const file = parseAmigaHunk(load(tail));
  expect(file.limitations).toEqual([]);
  expect(file.hunks).toHaveLength(1);
  expect(file.hunks[0]).toMatchObject({
    type: "bss",
    declaredLongwords: 10,
    symbols: [{ name: "bss", offset: 0 }],
    debug: false,
    debugLongwords: 0,
  });
  expect(file.entries).toEqual([]);
});

const completed = load();
const unit = amigaObjectFile([{ name: "f", hunks: [bss] }]);
const insert = (plain: Buffer, at: number, block: Buffer) =>
  Buffer.concat([plain.subarray(0, at), block, plain.subarray(at)]);

it.each([
  ["unowned symbols", completed, load(symbols), "missing-body"],
  ["stray end", completed, load(end), "missing-end"],
  [
    "extra group end",
    completed,
    load(Buffer.concat([tail, end])),
    "missing-end",
  ],
  ["load SYMBOL", completed, insert(completed, 24, symbols), "missing-body"],
  ["load END", completed, insert(completed, 24, end), "missing-end"],
  ["object SYMBOL", unit, insert(unit, 12, symbols), "missing-body"],
  ["object END", unit, insert(unit, 12, end), "missing-end"],
] as const)(
  "rejects %s beside a valid completed hunk",
  (_name, positive, input, kind) => {
    expect(parseAmigaHunk(positive).limitations).toEqual([]);
    expect(parseAmigaHunk(input).limitations.map((item) => item.kind)).toEqual([
      kind,
    ]);
  },
);

it.each([
  { name: "name", bytes: 10 },
  { name: "value", bytes: 12 },
])("keeps parsed hunks when a debug symbol $name is truncated", ({ bytes }) => {
  const limits = { maxSymbolBytes: 4 };
  expect(parseAmigaHunk(load(), limits).limitations).toEqual([]);
  const file = parseAmigaHunk(
    load(Buffer.concat([debug, symbols.subarray(0, bytes)])),
    limits,
  );
  expect(file.hunks[0]?.symbols).toEqual([{ name: "bss", offset: 0 }]);
  expect(file.limitations).toEqual([
    expect.objectContaining({ kind: "truncated" }),
  ]);
});

it("charges unowned debug symbol names to the existing shared name allowance", () => {
  expect(parseAmigaHunk(load(), { maxSymbolBytes: 4 }).limitations).toEqual([]);
  expect(() => parseAmigaHunk(load(tail), { maxSymbolBytes: 4 })).toThrowError(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "limit",
        limit: { name: AMIGA_HUNK_SYMBOL_LIMIT, maximum: 4 },
      }),
    }),
  );
});

it("ends file-level debug ownership when the next real hunk begins", () => {
  const plain = load();
  // One size-table entry places the BSS body after the 24-byte header.
  const file = parseAmigaHunk(
    Buffer.concat([plain.subarray(0, 24), debug, plain.subarray(24)]),
  );
  expect(file.limitations).toEqual([]);
  expect(file.hunks[0]?.symbols).toEqual([{ name: "bss", offset: 0 }]);
  expect(file.hunks[0]?.debug).toBe(false);
});

it("keeps unowned object-file symbols invalid after a debug record", () => {
  const plain = amigaObjectFile([{ name: "fixture.o", hunks: [bss] }]);
  expect(parseAmigaHunk(plain).limitations).toEqual([]);
  const file = parseAmigaHunk(Buffer.concat([plain, tail]));
  expect(file.limitations.map((item) => item.kind)).toEqual(["missing-body"]);
});
