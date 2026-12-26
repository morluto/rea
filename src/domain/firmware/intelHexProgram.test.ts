import { describe, expect, it } from "vitest";
import { expectResultValue } from "../../../tests/support/expectResultValue.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { createHexRecordDecoder } from "./hexRecords.js";
import { intelHexRecord as rec } from "./hexRecords.fixture.js";
import {
  planIntelHexProgram,
  type IntelHexSelection,
} from "./intelHexProgram.js";

const select = { variant: "armv7-m", vectorAddress: 0x08000100 } as const;
const linear = rec(4, 0, [8, 0]);
const table = (reset = 1) => rec(0, 0x100, [0, 2, 0, 32, reset, 0, 0, 24]);
const code = rec(0, 0, [0x70, 0x47]);
const upper = rec(4, 0, [24, 0]);
const eof = rec(1, 0);
const lines = [linear, table(), upper, code, eof];
const lowSelect = { variant: "armv7-m", vectorAddress: 0x80 } as const;
const lowTable = (address: number) =>
  rec(0, address, [0, 2, 0, 32, 1, 2, 0, 0]);
const lowCode = rec(0, 0x200, [0x70, 0x47]);
const lowRecords = [rec(0, 0, [0]), lowTable(0x80), lowCode];
const decode = (records: readonly string[]) => {
  const data = Buffer.from(records.join("\n") + "\n");
  const decoder = expectResultValue(
    createHexRecordDecoder("intel-hex", data.length),
  );
  expectResultValue(decoder.write(data));
  return expectResultValue(decoder.finish());
};
const plan = (
  records: readonly string[],
  selection: IntelHexSelection = select,
) => planIntelHexProgram(decode(records), selection);

describe("one addressed Intel HEX program", () => {
  it("accepts a complete first instruction across adjacent records but refuses truncation or a gap", () => {
    const prefix = [linear, table(), upper, rec(0, 0, [0x00, 0xf0])];
    const suffix = [0x5c, 0xff];
    expect(plan([...prefix, rec(0, 2, suffix), eof])).toMatchObject({
      ok: true,
      value: { resetAddress: 0x18000000 },
    });
    for (const records of [[], [rec(0, 2, [0x5c])], [rec(0, 3, suffix)]])
      expect(plan([...prefix, ...records, eof])).toMatchObject({
        ok: false,
        error: { kind: "missing-reset", resetWord: 0x18000001 },
      });
  });
  it("says where content after the end record begins", () => {
    expect(plan(lines)).not.toHaveProperty("value.trailingLine");
    expect(plan([...lines, "", ...lines])).toMatchObject({
      ok: true,
      value: { resetAddress: 0x18000000, trailingLine: 7 },
    });
  });
  it("does not let a four-byte instruction consume the start of the vector table", () => {
    const before = [
      linear,
      rec(0, 0xfe, [0x00, 0xf0]),
      rec(0, 0x100, [0, 2, 0, 32, 0xff, 0, 0, 8]),
      eof,
    ];
    expect(plan(before)).toMatchObject({
      ok: false,
      error: { kind: "reset-in-table" },
    });
  });
  it("does not use an erased Reset word to select the top of the address space", () => {
    const high = [
      linear,
      rec(0, 0x100, [0, 2, 0, 32, 255, 255, 255, 255]),
      rec(4, 0, [255, 255]),
      rec(0, 0xfffe, [0x70, 0x47]),
      eof,
    ];
    expect(plan(high)).toMatchObject({
      ok: false,
      error: { kind: "erased-reset" },
    });
  });
  it("preserves the caller's displaced table, contributing records and distant Reset without padding", () => {
    const image = decode([
      upper,
      code,
      linear,
      rec(0, 0, [0]),
      table(),
      table(),
      eof,
    ]);
    const program = expectResultValue(planIntelHexProgram(image, select));
    expect(program).toEqual({
      selection: select,
      declaredStart: null,
      initialStackPointer: 0x20000200,
      resetWord: 0x18000001,
      resetAddress: 0x18000000,
      decodedBytes: 11,
      regions: [
        {
          ordinal: 0,
          start: 0x08000000,
          length: 1,
          sha256: sha256Hex(Buffer.of(0)),
          firstLine: 4,
          lastLine: 4,
          recordCount: 1,
        },
        {
          ordinal: 1,
          start: 0x08000100,
          length: 8,
          sha256: sha256Hex(Buffer.from("0002002001000018", "hex")),
          firstLine: 5,
          lastLine: 6,
          recordCount: 2,
        },
        {
          ordinal: 2,
          start: 0x18000000,
          length: 2,
          sha256: sha256Hex(Buffer.from("7047", "hex")),
          firstLine: 2,
          lastLine: 2,
          recordCount: 1,
        },
      ],
    });
    image.regions[0]?.bytes.fill(1);
    expect(program.regions[0]?.sha256).toBe(sha256Hex(Buffer.of(0)));
  });

  it.each([0, 1])(
    "keeps the original agreeing start declaration with low bit %i",
    (bit) => {
      const p = expectResultValue(
        plan([...lines.slice(0, -1), rec(5, 0, [24, 0, 0, bit]), eof]),
      );
      expect(p.declaredStart).toBe(0x18000000 + bit);
      expect(p.resetAddress).toBe(0x18000000);
    },
  );

  it("accepts exactly the Reset addresses and the selected table as a declared start", () => {
    const accepted: number[] = [];
    for (const [high, last] of [
      [8, 0x200],
      [24, 0x10],
    ] as const)
      for (let low = 0; low < last; low += 1) {
        const result = plan([
          ...lines.slice(0, -1),
          rec(5, 0, [high, 0, low >> 8, low & 0xff]),
          eof,
        ]);
        const declared = high * 0x0100_0000 + low;
        if (!result.ok) {
          expect(result.error).toEqual({
            kind: "conflicting-start",
            declaredStart: declared,
            resetAddress: 0x18000000,
          });
          continue;
        }
        expect(result.value).toMatchObject({
          declaredStart: declared,
          resetAddress: 0x18000000,
        });
        accepted.push(declared);
      }
    expect(accepted).toEqual([0x08000100, 0x18000000, 0x18000001]);
  });

  it("keeps the caller's program separate from a contradictory start record", () => {
    expect(
      plan([...lines.slice(0, -1), rec(5, 0, [24, 0, 0, 4]), eof]),
    ).toEqual({
      ok: false,
      error: {
        kind: "conflicting-start",
        declaredStart: 0x18000004,
        resetAddress: 0x18000000,
      },
    });
  });

  it("admits unextended data using the caller's displaced table", () => {
    const image = decode([...lowRecords, eof]);
    expect(image.metadata.variant).toBe("I8HEX");
    const program = expectResultValue(planIntelHexProgram(image, lowSelect));
    expect(program).toMatchObject({
      selection: lowSelect,
      declaredStart: null,
      resetAddress: 0x200,
      decodedBytes: 11,
    });
    expect(program.regions.map(({ start }) => start)).toEqual([0, 0x80, 0x200]);
  });

  it("checks a type 05 start without treating it as a linear data base", () => {
    const image = decode([...lowRecords, rec(5, 0, [0, 0, 2, 1]), eof]);
    expect(image.metadata).toMatchObject({
      variant: "I32HEX",
      start_address: 0x201,
      start_address_record: "05",
    });
    expect(image.intel?.dataAddressing).toBe("unextended");
    const program = expectResultValue(planIntelHexProgram(image, lowSelect));
    expect(program).toMatchObject({
      declaredStart: 0x201,
      resetAddress: 0x200,
    });
    expect(
      plan([...lowRecords, rec(5, 0, [0, 0, 2, 4]), eof], lowSelect),
    ).toEqual({
      ok: false,
      error: {
        kind: "conflicting-start",
        declaredStart: 0x204,
        resetAddress: 0x200,
      },
    });
  });

  it("does not silently pick the lowest record or an unaligned table", () => {
    for (const [vectorAddress, kind] of [
      [0x08000000, "missing-table"],
      [0x08000104, "invalid-table"],
      [0x108000100, "invalid-table"],
      [-128, "invalid-table"],
    ] as const)
      expect(plan(lines, { ...select, vectorAddress })).toMatchObject({
        ok: false,
        error: { kind },
      });
  });

  it("uses the 128-byte load selection alignment while Armv6-M VTOR stays unknown", () => {
    const selection = { ...lowSelect, variant: "armv6-m" } as const;
    const program = expectResultValue(plan([...lowRecords, eof], selection));
    expect(program).toMatchObject({
      selection,
      vtorAlignment: "unknown",
      resetAddress: 0x200,
    });
    expect(
      plan([lowTable(0x84), lowCode, eof], {
        ...selection,
        vectorAddress: 0x84,
      }),
    ).toEqual({
      ok: false,
      error: { kind: "invalid-table", alignment: 128, address: 0x84 },
    });
  });

  it("refuses incomplete files", () => {
    expect(plan(lines.slice(0, -1))).toMatchObject({
      ok: false,
      error: { kind: "incomplete" },
    });
  });

  it("refuses segmented data bases even when the affected addresses are low", () => {
    const segment = rec(2, 0, [0, 0]);
    for (const [bases, dataAddressing] of [
      [[segment], "segmented"],
      [[segment, rec(4, 0, [0, 0])], "mixed"],
    ] as const)
      expect(plan([...bases, ...lowRecords, eof], lowSelect)).toEqual({
        ok: false,
        error: { kind: "unsupported-addressing", dataAddressing },
      });
  });

  it("retains type 03 CS:IP as provenance without interpreting it as Reset", () => {
    const image = decode([...lowRecords, rec(3, 0, [0, 0x20, 0, 0]), eof]);
    expect(image.metadata).toMatchObject({
      variant: "I16HEX",
      start_segment_cs: 0x20,
      start_segment_ip: 0,
    });
    expect(image.intel?.dataAddressing).toBe("unextended");
    expect(
      expectResultValue(planIntelHexProgram(image, lowSelect)),
    ).toMatchObject({
      resetAddress: 0x200,
      declaredStart: null,
      declaredStartSegment: { cs: 0x20, ip: 0, line: 4 },
    });
    expect(
      plan([...lowRecords, rec(3, 0, [0, 0x8, 0, 0]), eof], lowSelect),
    ).toMatchObject({
      ok: true,
      value: {
        resetAddress: 0x200,
        declaredStartSegment: { cs: 0x8, ip: 0, line: 4 },
      },
    });
    expect(
      plan([...lowRecords, rec(3, 0, [0, 0x20, 0, 4]), eof], lowSelect),
    ).toEqual({
      ok: false,
      error: {
        kind: "conflicting-start-segment",
        cs: 0x20,
        ip: 4,
        line: 4,
        resetAddress: 0x200,
      },
    });
  });

  it("admits the low Thumb entry declaration emitted by LLVM 19 only with a backed vector", () => {
    const llvm = [
      ":080000000010002001010000C6",
      ":04010000072070471D",
      ":0400000300000101F7",
      eof,
    ];
    const selection = { ...lowSelect, vectorAddress: 0 };
    expect(expectResultValue(plan(llvm, selection))).toMatchObject({
      declaredStartSegment: { cs: 0, ip: 0x101, line: 3 },
      resetWord: 0x101,
      resetAddress: 0x100,
      decodedBytes: 12,
    });
    expect(plan(llvm.slice(1), selection)).toMatchObject({
      ok: false,
      error: { kind: "missing-table" },
    });
  });

  it("requires eight initialized bytes in the same run and two at the handler", () => {
    const gap = [
      linear,
      rec(0, 0x100, [0, 2, 0, 32]),
      rec(0, 0x105, [0, 0, 24]),
      upper,
      code,
      eof,
    ];
    expect(plan(gap)).toEqual({
      ok: false,
      error: { kind: "missing-table", address: select.vectorAddress },
    });
    expect(
      plan([linear, table(), upper, rec(0, 0, [0x70]), rec(0, 2, [0x47]), eof]),
    ).toEqual({
      ok: false,
      error: {
        kind: "missing-reset",
        initialStackPointer: 0x20000200,
        resetWord: 0x18000001,
      },
    });
    expect(plan([linear, table(0), upper, code, eof])).toMatchObject({
      ok: false,
      error: { kind: "even-reset", resetWord: 0x18000000 },
    });
    expect(
      plan([linear, rec(0, 0x100, [0, 2, 0, 32, 5, 1, 0, 8]), eof]),
    ).toMatchObject({
      ok: false,
      error: { kind: "reset-in-table", resetWord: 0x08000105 },
    });
  });
});

it.each([
  { word: 0, expected: { status: "null_entry" } },
  { word: 0xffff_ffff, expected: { status: "erased_entry" } },
  { word: 0x200, expected: { status: "invalid_even_thumb_address" } },
  {
    word: 0x81,
    expected: { status: "active", address: 0x80, coverage: "overlaps-table" },
  },
  {
    word: 0x201,
    expected: {
      status: "active",
      address: 0x200,
      coverage: "backed",
      instructionBytes: 4,
    },
  },
  {
    word: 0x301,
    expected: { status: "active", address: 0x300, coverage: "incomplete" },
  },
  {
    word: 0x401,
    expected: { status: "active", address: 0x400, coverage: "incomplete" },
  },
])(
  "qualifies the possible IRQ 0 word $word without changing Reset",
  ({ word, expected }) => {
    const slot = Buffer.alloc(4);
    slot.writeUInt32LE(word);
    const program = expectResultValue(
      plan(
        [
          lowTable(0x80),
          rec(0, 0xc0, [...slot]),
          rec(0, 0x200, [0, 0xf0, 0x5c, 0xff]),
          rec(0, 0x300, [0, 0xf0]),
          eof,
        ],
        lowSelect,
      ),
    );
    expect(program.resetAddress).toBe(0x200);
    expect(program.irq0).toEqual({ word, ...expected });
  },
);

it.each([0xbe, 0xc0, 0xc2])(
  "does not interpret bytes shared with Reset at %i as IRQ 0",
  (address) => {
    const program = expectResultValue(
      plan(
        [
          rec(0, 0x80, [0, 2, 0, 32, address + 1, 0, 0, 0]),
          rec(0, 0xbe, [0, 0xf0, 1, 2, 0, 0]),
          eof,
        ],
        lowSelect,
      ),
    );
    expect(program.resetAddress).toBe(address);
    expect(program.irq0).toEqual({ status: "reset-overlap" });
  },
);

it("does not join an IRQ word across an unwritten byte", () => {
  const low = rec(0, 0xc0, [1, 2]);
  const high = rec(0, 0xc3, [0]);
  const program = expectResultValue(
    plan([lowTable(0x80), low, high, lowCode, eof], lowSelect),
  );
  expect(program.irq0).toBeUndefined();
});
