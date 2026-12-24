import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  INSTRUCTION_SEARCH_BUDGET_SETTING,
  instructionQueryFields,
  instructionSearchResultSchema,
  parseInstructionScalar,
  validateInstructionSearch,
} from "./nativeInstructionSearch.js";
import { nativeSearchFields } from "./nativeSearch.js";

const querySchema = z
  .strictObject({
    ...instructionQueryFields,
    procedure: z.string().min(1).optional(),
    start: z.string().min(1).optional(),
    end: z.string().min(1).optional(),
  })
  .superRefine(validateInstructionSearch);

const page = () => ({
  matches: [
    {
      address: "0x1000",
      procedure: { address: "0x1000", name: "main" },
      mnemonic: "MOV",
      operands: ["EAX", "0x5a827999"],
      bytes: "b899798250",
      matched_operand: 1,
      matched_scalar: {
        unsigned: "0x5a827999",
        signed: "1518500249",
        bit_width: 32,
      },
    },
  ],
  searched: {
    scope: "program" as const,
    ranges: [{ start: "0x1000", end: "0x10ff" }],
    skipped: [{ segment: ".bss", reason: "uninitialized" as const }],
    instructions: 12,
    first: "0x1000" as string | null,
    last: "0x1030" as string | null,
  },
  budget: { setting: INSTRUCTION_SEARCH_BUDGET_SETTING, max_instructions: 12 },
  truncated: false,
  complete: true,
  next_cursor: null as string | null,
});

describe("instruction scalar parsing", () => {
  it.each([
    ["0x5A827999", 0x5a827999n],
    ["1518500249", 1518500249n],
    ["-1", -1n],
    ["0xffffffffffffffff", 2n ** 64n - 1n],
    ["-9223372036854775808", -(2n ** 63n)],
  ])("admits %s", (text, value) => {
    expect(parseInstructionScalar(text)).toBe(value);
  });

  it.each([
    "",
    "0x",
    "1e3",
    "+5",
    " 5",
    "0x10000000000000000",
    "-9223372036854775809",
    "٣",
  ])("refuses %j", (text) => {
    expect(parseInstructionScalar(text)).toBeUndefined();
  });
});

describe("instruction query admission", () => {
  it("defaults literal, case-insensitive matching", () => {
    expect(querySchema.parse({ mnemonic: "cpuid" })).toEqual({
      mnemonic: "cpuid",
      mode: "literal",
      case_sensitive: false,
    });
  });

  it("overrides the shared multi-provider case_sensitive description", () => {
    expect(instructionQueryFields.case_sensitive.description).not.toBe(
      nativeSearchFields.case_sensitive.description,
    );
  });

  it("refuses an empty query as a typed argument issue", () => {
    const parsed = querySchema.safeParse({ procedure: "main" });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual([
      expect.objectContaining({
        path: [],
        message: "Supply at least one of mnemonic, operand, or scalar",
      }),
    ]);
  });

  it.each([
    [{ scalar: "0xzz" }, ["scalar"]],
    [{ mnemonic: "mov", scalar_mask: "0xff" }, ["scalar_mask"]],
    [{ scalar: "1", scalar_mask: "0x0" }, ["scalar_mask"]],
    [{ scalar: "1", scalar_mask: "255" }, ["scalar_mask"]],
    [{ mnemonic: "mov", procedure: "main", start: "0x1000" }, ["procedure"]],
  ])("attributes %o to its field", (input, path) => {
    const parsed = querySchema.safeParse(input);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path)).toContainEqual(
      path,
    );
  });

  it("admits masked scalars with scope bounds", () => {
    expect(
      querySchema.safeParse({
        scalar: "-0x80",
        scalar_mask: "0xff",
        start: "0x1000",
        end: "0x2000",
      }).success,
    ).toBe(true);
  });
});

describe("instruction search page contract", () => {
  it("admits a complete page", () => {
    expect(instructionSearchResultSchema.safeParse(page()).success).toBe(true);
  });

  it("admits a budget-truncated partial page with a continuation", () => {
    const value = {
      ...page(),
      truncated: true,
      complete: false,
      next_cursor: "binding:0x1034",
    };
    expect(instructionSearchResultSchema.safeParse(value).success).toBe(true);
  });

  it("admits examined rows beyond the match limit", () => {
    const value = {
      ...page(),
      budget: {
        setting: INSTRUCTION_SEARCH_BUDGET_SETTING,
        max_instructions: 1,
      },
    };
    expect(instructionSearchResultSchema.safeParse(value).success).toBe(true);
  });

  it("refuses returned matches beyond the match limit", () => {
    const value = page();
    value.matches = [
      ...value.matches,
      { ...value.matches[0]!, address: "0x1034" },
    ];
    expect(
      instructionSearchResultSchema.safeParse({
        ...value,
        budget: {
          setting: INSTRUCTION_SEARCH_BUDGET_SETTING,
          max_instructions: 1,
        },
      }).success,
    ).toBe(false);
  });

  it.each([
    ["truncated yet complete", { truncated: true }],
    ["complete with a cursor", { next_cursor: "binding:0x1034" }],
    ["incomplete without a cursor", { complete: false }],
  ])("refuses a page %s", (_label, change) => {
    expect(
      instructionSearchResultSchema.safeParse({ ...page(), ...change }).success,
    ).toBe(false);
  });

  it("requires examined coverage to agree with its first instruction", () => {
    const value = page();
    value.matches = [];
    value.searched.instructions = 0;
    expect(instructionSearchResultSchema.safeParse(value).success).toBe(false);
    value.searched.first = null;
    value.searched.last = null;
    expect(instructionSearchResultSchema.safeParse(value).success).toBe(true);
  });

  it("requires the budget to name its governing setting", () => {
    expect(
      instructionSearchResultSchema.safeParse({
        ...page(),
        budget: { setting: "", max_instructions: 12 },
      }).success,
    ).toBe(false);
    expect(
      instructionSearchResultSchema.safeParse({
        ...page(),
        budget: {
          setting: "ghidra.instruction_search_max_instructions",
          max_instructions: 12,
        },
      }).success,
    ).toBe(true);
  });
});
