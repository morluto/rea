import { describe, expect, it } from "vitest";
import {
  nativeDataTypeReferencesInputSchema,
  nativeDataTypeReferencesSchema,
} from "./nativeDataTypeReferences.js";
import { sessionMaskReferences } from "./nativeDataTypeReferences.fixture.js";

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

  it("admits only a numeric continuation cursor and bounded budgets", () => {
    const type = "/rea_caller_defined/session";
    expect(
      nativeDataTypeReferencesInputSchema.safeParse({ type, cursor: "100" })
        .success,
    ).toBe(true);
    for (const input of [
      { type, cursor: "next" },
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
