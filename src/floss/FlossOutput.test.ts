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
  strings?: Record<string, unknown[] | undefined>;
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
