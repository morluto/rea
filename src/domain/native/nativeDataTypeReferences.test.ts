import { describe, expect, it } from "vitest";
import {
  nativeDataTypeReferencesInputSchema,
  nativeDataTypeReferencesSchema,
  nativeTypeReferencesPartialSchema,
} from "./nativeDataTypeReferences.js";
import {
  sessionMaskReferences,
  interruptedSessionMaskReferences,
  TYPE_REFERENCE_CURSOR,
} from "./nativeDataTypeReferences.fixture.js";

describe("native data type reference coverage", () => {
  it("accepts a reply whose coverage accounts for every candidate", () => {
    expect(
      nativeDataTypeReferencesSchema.safeParse(sessionMaskReferences()).success,
    ).toBe(true);
  });

  it("refuses coverage that claims completeness with skipped functions", () => {
    const reply = sessionMaskReferences();
    const parsed = nativeDataTypeReferencesSchema.safeParse({
      ...reply,
      coverage: {
        ...reply.coverage,
        candidate_functions: 3,
        functions_skipped_budget: 1,
      },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([
      ["coverage", "complete"],
    ]);
  });

  it("refuses candidates that examined, skipped and failed counts do not cover", () => {
    const reply = sessionMaskReferences();
    const parsed = nativeDataTypeReferencesSchema.safeParse({
      ...reply,
      coverage: { ...reply.coverage, candidate_functions: 5 },
    });
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([
      ["coverage", "candidate_functions"],
    ]);
  });

  it("names each failed candidate with its reason up to the bound", () => {
    const reply = sessionMaskReferences();
    const failure = (index: number) => ({
      procedure: {
        name: `f${String(index)}`,
        address: `0x40${String(index).padStart(4, "0")}`,
      },
      code: "decompile_timed_out",
      reason: "Ghidra decompilation exceeded the 30-second configured limit",
    });
    const failed = (count: number, named: number) => ({
      ...reply,
      coverage: {
        ...reply.coverage,
        candidate_functions: reply.coverage.functions_examined + count,
        functions_failed: count,
        failed_functions: Array.from({ length: named }, (_, index) =>
          failure(index),
        ),
        complete: false,
      },
    });
    expect(nativeDataTypeReferencesSchema.safeParse(failed(1, 1)).success).toBe(
      true,
    );
    // Every failure is counted; only the first 16 are named.
    expect(
      nativeDataTypeReferencesSchema.safeParse(failed(20, 16)).success,
    ).toBe(true);
    for (const [count, named] of [
      [1, 0],
      [20, 15],
    ] as const)
      expect(
        nativeDataTypeReferencesSchema
          .safeParse(failed(count, named))
          .error?.issues.map((issue) => issue.path),
      ).toEqual([["coverage", "failed_functions"]]);
  });

  it("labels a selected procedure apart from discovered functions", () => {
    const reply = sessionMaskReferences();
    const [first] = reply.references;
    const selected = {
      ...reply,
      references: [{ ...first, source: "requested-procedure" }],
      total_references: 1,
    };
    expect(nativeDataTypeReferencesSchema.safeParse(selected).success).toBe(
      true,
    );
    const parsed = nativeDataTypeReferencesSchema.safeParse({
      ...selected,
      references: [{ ...first, source: "decompiler-discovered" }],
    });
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([
      ["references", 0, "source"],
    ]);
  });

  it("refuses a page larger than its total", () => {
    const parsed = nativeDataTypeReferencesSchema.safeParse({
      ...sessionMaskReferences(),
      total_references: 1,
    });
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([
      ["total_references"],
    ]);
  });

  it("admits only a bound continuation cursor and bounded budgets", () => {
    const type = "/rea_caller_defined/session";
    expect(
      nativeDataTypeReferencesInputSchema.safeParse({
        type,
        cursor: TYPE_REFERENCE_CURSOR,
      }).success,
    ).toBe(true);
    for (const input of [
      { type, cursor: "next" },
      { type, cursor: "100" },
      { type, cursor: TYPE_REFERENCE_CURSOR.replace("tr1:", "tr2:") },
      { type, max_functions: 0 },
      { type, max_functions: 1025 },
      { type, limit: 1001 },
      { type: "" },
      { type, field: "" },
    ])
      expect(nativeDataTypeReferencesInputSchema.safeParse(input).success).toBe(
        false,
      );
  });
});

it("keeps interrupted coverage separate from successful result accounting", () => {
  const partial = interruptedSessionMaskReferences();
  expect(nativeTypeReferencesPartialSchema.safeParse(partial).success).toBe(
    true,
  );
  expect(nativeDataTypeReferencesSchema.safeParse(partial).success).toBe(false);
  expect(
    nativeTypeReferencesPartialSchema.safeParse({
      ...partial,
      observed_references: 2,
    }).success,
  ).toBe(false);
  expect(
    nativeTypeReferencesPartialSchema.safeParse({
      ...partial,
      coverage: { ...partial.coverage, functions_unexamined: 0 },
    }).success,
  ).toBe(false);
  expect(
    nativeTypeReferencesPartialSchema.safeParse({
      ...partial,
      references: [],
      observed_references: 0,
      coverage: {
        ...partial.coverage,
        stage: "listing",
        listing_searched: false,
        signature_functions: null,
        candidate_functions: null,
        functions_examined: 0,
        functions_unexamined: null,
      },
    }).success,
  ).toBe(true);
});
