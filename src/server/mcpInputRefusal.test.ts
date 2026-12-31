import { describe, expect, it } from "vitest";
import { browserCaptureComparisonRequestSchema } from "../domain/browserCaptureComparison.js";
import { mcpInputRefusal } from "./mcpInputRefusal.js";

describe("mcpInputRefusal", () => {
  it("reports conflicting compare_web_captures input groups without blaming valid fields as unknown", () => {
    const retainedRef = {
      kind: "retained-evidence",
      evidence_id: `ev_${"0".repeat(64)}`,
    };
    const cases: readonly Record<string, unknown>[] = [
      {
        before: { inspection: retainedRef },
        after: { inspection: retainedRef },
        before_scenario: retainedRef,
        after_scenario: retainedRef,
      },
      {
        before: {},
        after: {},
        before_scenario: {},
        after_scenario: {},
      },
    ];

    for (const input of cases) {
      const parsed = browserCaptureComparisonRequestSchema.safeParse(input);
      expect(parsed.success).toBe(false);
      if (parsed.success) continue;
      const refusal = mcpInputRefusal({
        tool: "compare_web_captures",
        validation: {
          issues: parsed.error.issues,
          input,
          schema: browserCaptureComparisonRequestSchema,
        },
        budget: 32_768,
        admission: undefined,
      });
      expect(refusal.userMessage).toBe(
        "The arguments for MCP tool compare_web_captures do not match its input contract.",
      );
      expect(refusal.issues).toEqual([
        {
          path: [],
          reason: "invalid_value",
          expected: [
            ["before", "after"],
            ["before_scenario", "after_scenario"],
          ],
          message:
            "Provide only one of these argument sets: before and after, or before_scenario and after_scenario.",
        },
      ]);
    }
  });
});
