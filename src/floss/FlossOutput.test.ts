import { describe, expect, it } from "vitest";

import { parseFlossResult } from "./FlossOutput.js";

const stack = (string: string, fn: number) => ({
  function: fn,
  string,
  encoding: "ASCII",
  program_counter: fn + 0x10,
  offset: 0x40,
  frame_offset: 0x20,
});

const document = (overrides: {
  analysis?: Record<string, boolean>;
  strings?: Record<string, unknown[] | null | undefined>;
}) =>
  JSON.stringify({
    metadata: {
      version: "3.1.1",
      imagebase: 0x400000,
      min_length: 4,
      runtime: { total: 1.5, stack_strings: 0.5 },
      language: "",
    },
    analysis: {
      enable_static_strings: true,
      enable_stack_strings: true,
      enable_tight_strings: true,
      enable_decoded_strings: true,
      ...overrides.analysis,
    },
    strings: {
      static_strings: [
        { string: "This program", offset: 0x4e, encoding: "ASCII" },
      ],
      stack_strings: [stack("first", 0x1000), stack("second", 0x2000)],
      tight_strings: [stack("tight", 0x3000)],
      decoded_strings: [
        {
          address: 0x5000,
          address_type: "GLOBAL",
          string: "decoded",
          encoding: "UTF-16LE",
          decoded_at: 0x1100,
          decoding_routine: 0x1200,
        },
      ],
      ...overrides.strings,
    },
  });

describe("parseFlossResult", () => {
  it("lists the requested classes with their producing locations", () => {
    const parsed = parseFlossResult(document({}), ["stack", "decoded"], 100);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.strings).toEqual([
      {
        type: "stack",
        string: "first",
        encoding: "ASCII",
        offset: 0x20,
        function: 0x1000,
        program_counter: 0x1010,
        address: null,
        address_type: null,
        decoded_at: null,
        decoding_routine: null,
      },
      expect.objectContaining({ type: "stack", string: "second" }),
      {
        type: "decoded",
        string: "decoded",
        encoding: "UTF-16LE",
        offset: null,
        function: null,
        program_counter: null,
        address: 0x5000,
        address_type: "GLOBAL",
        decoded_at: 0x1100,
        decoding_routine: 0x1200,
      },
    ]);
    expect(parsed.value.totalStrings).toBe(3);
    // FLOSS ran static and tight strings too, but REA did not count them, so
    // they are not reported as examined with zero strings.
    expect(parsed.value.classes.map((entry) => entry.type)).toEqual([
      "stack",
      "decoded",
    ]);
    expect(parsed.value.classes[0]).toEqual({
      type: "stack",
      examined: true,
      count: 2,
      listed: 2,
      runtime_seconds: 0.5,
    });
  });

  it("bounds listed strings across classes and counts the rest", () => {
    const parsed = parseFlossResult(
      document({}),
      ["static", "stack", "tight", "decoded"],
      2,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.strings.map((entry) => entry.string)).toEqual([
      "This program",
      "first",
    ]);
    expect(parsed.value.totalStrings).toBe(5);
    expect(
      parsed.value.classes.map((entry) => [entry.type, entry.listed]),
    ).toEqual([
      ["static", 1],
      ["stack", 1],
      ["tight", 0],
      ["decoded", 0],
    ]);
  });

  it("counts later classes in canonical order after exhausting maxStrings mid-class", () => {
    const parsed = parseFlossResult(
      document({
        strings: {
          static_strings: Array.from({ length: 3 }, (_, index) => ({
            string: `static-${String(index)}`,
            encoding: "ASCII",
            offset: index,
          })),
          stack_strings: Array.from({ length: 1_500 }, (_, index) =>
            stack(`stack-${String(index)}`, 0x1000 + index),
          ),
          tight_strings: Array.from({ length: 1_200 }, (_, index) =>
            stack(`tight-${String(index)}`, 0x3000 + index),
          ),
          decoded_strings: Array.from({ length: 1_000 }, (_, index) => ({
            string: `decoded-${String(index)}`,
            encoding: "UTF-16LE",
            address: 0x5000 + index,
            address_type: "GLOBAL",
            decoded_at: 0x1100 + index,
            decoding_routine: 0x1200,
          })),
        },
      }),
      ["decoded", "tight", "stack", "static"],
      5,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(
      parsed.value.strings.map((entry) => [entry.type, entry.string]),
    ).toEqual([
      ["static", "static-0"],
      ["static", "static-1"],
      ["static", "static-2"],
      ["stack", "stack-0"],
      ["stack", "stack-1"],
    ]);
    expect(parsed.value.totalStrings).toBe(3_703);
    expect(
      parsed.value.classes.map((entry) => ({
        type: entry.type,
        examined: entry.examined,
        count: entry.count,
        listed: entry.listed,
      })),
    ).toEqual([
      { type: "static", examined: true, count: 3, listed: 3 },
      { type: "stack", examined: true, count: 1_500, listed: 2 },
      { type: "tight", examined: true, count: 1_200, listed: 0 },
      { type: "decoded", examined: true, count: 1_000, listed: 0 },
    ]);
  });

  it("counts large subsequent classes when the first class exhausts maxStrings", () => {
    const perClass = 10_000;
    const parsed = parseFlossResult(
      document({
        strings: {
          static_strings: Array.from({ length: perClass }, (_, index) => ({
            string: `static-${String(index)}`,
            offset: index,
          })),
          stack_strings: Array.from({ length: perClass }, (_, index) =>
            stack(`stack-${String(index)}`, index),
          ),
          tight_strings: Array.from({ length: perClass }, (_, index) =>
            stack(`tight-${String(index)}`, index),
          ),
          decoded_strings: Array.from({ length: perClass }, (_, index) => ({
            string: `decoded-${String(index)}`,
            address: index,
          })),
        },
      }),
      ["static", "stack", "tight", "decoded"],
      2,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(
      parsed.value.strings.map((entry) => [entry.type, entry.string]),
    ).toEqual([
      ["static", "static-0"],
      ["static", "static-1"],
    ]);
    expect(parsed.value.totalStrings).toBe(perClass * 4);
    expect(
      parsed.value.classes.map((entry) => [
        entry.type,
        entry.count,
        entry.listed,
      ]),
    ).toEqual([
      ["static", perClass, 2],
      ["stack", perClass, 0],
      ["tight", perClass, 0],
      ["decoded", perClass, 0],
    ]);
  });

  it("still validates later classes after maxStrings is already exhausted", () => {
    expect(
      parseFlossResult(
        document({
          strings: {
            static_strings: [
              { string: "one", offset: 1 },
              { string: "two", offset: 2 },
            ],
            decoded_strings: undefined,
          },
        }),
        ["static", "decoded"],
        1,
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "enables decoded strings but has no strings.decoded_strings array",
      ),
    });

    expect(
      parseFlossResult(
        document({
          strings: {
            static_strings: [
              { string: "one", offset: 1 },
              { string: "two", offset: 2 },
            ],
            tight_strings: null,
          },
        }),
        ["static", "tight"],
        1,
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "enables tight strings but has no strings.tight_strings array",
      ),
    });

    expect(
      parseFlossResult(
        document({
          strings: {
            static_strings: [
              { string: "one", offset: 1 },
              { string: "two", offset: 2 },
            ],
            decoded_strings: [{ string: "bad", address: -1 }],
          },
        }),
        ["static", "decoded"],
        1,
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("not a FLOSS result document"),
    });
  });

  it("preserves unexamined and empty classes when budget is exhausted", () => {
    const parsed = parseFlossResult(
      document({
        analysis: { enable_stack_strings: false },
        strings: {
          static_strings: [
            { string: "s0", offset: 0 },
            { string: "s1", offset: 1 },
          ],
          stack_strings: undefined,
          tight_strings: [],
          decoded_strings: [
            { string: "d0", address: 0x10 },
            { string: "d1", address: 0x20 },
            { string: "d2", address: 0x30 },
          ],
        },
      }),
      ["static", "stack", "tight", "decoded"],
      2,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.strings.map((entry) => entry.string)).toEqual([
      "s0",
      "s1",
    ]);
    expect(parsed.value.totalStrings).toBe(5);
    expect(
      parsed.value.classes.map((entry) => ({
        type: entry.type,
        examined: entry.examined,
        count: entry.count,
        listed: entry.listed,
      })),
    ).toEqual([
      { type: "static", examined: true, count: 2, listed: 2 },
      { type: "stack", examined: false, count: 0, listed: 0 },
      { type: "tight", examined: true, count: 0, listed: 0 },
      { type: "decoded", examined: true, count: 3, listed: 0 },
    ]);
  });

  it("counts all requested classes without listing rows when maxStrings is zero", () => {
    const parsed = parseFlossResult(
      document({}),
      ["static", "stack", "tight", "decoded"],
      0,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.strings).toEqual([]);
    expect(parsed.value.totalStrings).toBe(5);
    expect(
      parsed.value.classes.map((entry) => [
        entry.type,
        entry.count,
        entry.listed,
      ]),
    ).toEqual([
      ["static", 1, 0],
      ["stack", 2, 0],
      ["tight", 1, 0],
      ["decoded", 1, 0],
    ]);
  });

  it("reports a class FLOSS did not enable as not examined", () => {
    const parsed = parseFlossResult(
      document({ analysis: { enable_decoded_strings: false } }),
      ["decoded"],
      100,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.strings).toEqual([]);
    expect(
      parsed.value.classes.find((entry) => entry.type === "decoded"),
    ).toMatchObject({ examined: false, count: 0 });
  });

  it("lists a class larger than the engine's argument limit", () => {
    const count = 200_000;
    const parsed = parseFlossResult(
      document({
        strings: {
          static_strings: Array.from({ length: count }, (_, index) => ({
            string: `s${String(index)}`,
            offset: index,
          })),
        },
      }),
      ["static"],
      count,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.strings).toHaveLength(count);
    expect(parsed.value.strings.at(-1)?.string).toBe(`s${String(count - 1)}`);
  });

  it("refuses an enabled class without a result array", () => {
    expect(
      parseFlossResult(
        document({ strings: { stack_strings: undefined } }),
        ["stack"],
        100,
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "enables stack strings but has no strings.stack_strings array",
      ),
    });
  });

  it("reports FLOSS's own run facts", () => {
    const parsed = parseFlossResult(document({}), ["stack"], 100);
    expect(parsed.ok && parsed.value.run).toEqual({
      version: "3.1.1",
      imagebase: 0x400000,
      min_length: 4,
      language: null,
      runtime_seconds: 1.5,
    });
  });

  it("refuses text that is not a FLOSS result document", () => {
    expect(parseFlossResult("not json", ["stack"], 16)).toMatchObject({
      ok: false,
      error: expect.stringContaining("not a JSON document"),
    });
    expect(
      parseFlossResult(JSON.stringify({ strings: {} }), ["stack"], 16),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("not a FLOSS result document"),
    });
  });
});
