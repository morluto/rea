import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  bytePatternFields,
  validateBytePattern,
  byteSearchResultSchema,
} from "./bytePattern.js";

const patternSchema = z
  .strictObject(bytePatternFields)
  .superRefine(validateBytePattern);

it.each([
  ["outside the range", "0x20", ".text"],
  ["in another address space", "overlay:0x10", ".text"],
  ["without a coordinate", "invalid", ".text"],
  ["in another segment", "0x10", ".bss"],
])("rejects a match %s", (_label, address, segment) => {
  const page = {
    matches: [{ address, segment, file_offset: null, procedure: null }],
    searched: {
      blocks: [{ segment: ".text", start: "0x10", end: "0x1f", bytes: 16 }],
      bytes: 16,
      skipped_uninitialized: [],
      skipped_not_loaded: [],
      skipped_overlays: [],
    },
    complete: true,
    next_cursor: null,
  };
  expect(byteSearchResultSchema.safeParse(page).success).toBe(false);
});

it.each(["", "overlay:"])(
  "accepts matches at both inclusive coverage boundaries in address space %s",
  (space) => {
    const start = `${space}0x10`;
    const end = `${space}0x1f`;
    expect(
      byteSearchResultSchema.safeParse({
        matches: [start, end].map((address) => ({
          address,
          segment: ".text",
          file_offset: null,
          procedure: null,
        })),
        searched: {
          blocks: [{ segment: ".text", start, end, bytes: 16 }],
          bytes: 16,
          skipped_uninitialized: [],
          skipped_not_loaded: [],
          skipped_overlays: [],
        },
        complete: true,
        next_cursor: null,
      }).success,
    ).toBe(true);
  },
);

describe("masked byte patterns", () => {
  it("preserves whole-byte wildcards and combines explicit bit masks", () => {
    for (const input of [
      { pattern: "48 8b\t??89", mask: "ff f0 ff 0f" },
      { pattern: "Aa\u00a000" },
      { pattern: "00" },
      { pattern: "????aa", mask: "000001" },
    ])
      expect(patternSchema.parse(input)).toEqual(input);
  });

  it.each([
    ["", undefined, ["pattern"], "too_small"],
    ["4", undefined, ["pattern"], "too_small"],
    ["4?", undefined, ["pattern"], "custom"],
    ["gg", undefined, ["pattern"], "invalid_format"],
    ["?? ??", undefined, ["pattern"], "custom"],
    ["ff", "00", ["pattern"], "custom"],
    ["ffff", "ff", ["mask"], "custom"],
    ["ff", "??", ["mask"], "invalid_format"],
    ["ff", "f", ["mask"], "too_small"],
    ["aa ??", "00 ff", ["pattern"], "custom"],
    ["??", "0000", ["mask"], "custom"],
    ["aa", "00gg", ["mask"], "invalid_format"],
    ["??gg", "00gg", ["pattern", "mask"], "invalid_format"],
    ["**,", undefined, ["pattern"], "invalid_format"],
    ["aa", "**,", ["mask"], "invalid_format"],
  ] as const)(
    "rejects invalid pattern %s with typed issues",
    (pattern, mask, fields, code) => {
      const parsed = patternSchema.safeParse({ pattern, mask });
      expect(parsed.success).toBe(false);
      if (parsed.success) throw new Error("Expected a rejected pattern");
      expect(
        parsed.error.issues.map(({ path, code }) => ({ path, code })),
      ).toEqual(fields.map((field) => ({ path: [field], code })));
    },
  );

  it("accepts ECMAScript whitespace only between complete byte pairs", () => {
    const whitespace = [
      "\t",
      "\n",
      "\v",
      "\f",
      "\r",
      " ",
      "\u00a0",
      "\u1680",
      ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i)),
      "\u2028",
      "\u2029",
      "\u202f",
      "\u205f",
      "\u3000",
      "\ufeff",
    ];
    for (const separator of whitespace) {
      expect(
        patternSchema.safeParse({
          pattern: `aa${separator}??`,
          mask: `ff${separator}ff`,
        }).success,
      ).toBe(true);
      for (const pattern of [
        `${separator}aa`,
        `aa${separator}`,
        `a${separator}a`,
      ])
        expect(patternSchema.safeParse({ pattern }).success).toBe(false);
    }
    for (const separator of ["\u0085", "\u180e", "\u200b", "\u200c", "\u200d"])
      expect(
        patternSchema.safeParse({ pattern: `aa${separator}bb` }).success,
      ).toBe(false);
  });
});
