import { runInNewContext } from "node:vm";
import { z } from "zod";

export const stepsSchema = z.array(
  z.object({
    name: z.string().optional(),
    run: z.string().optional(),
    uses: z.string().optional(),
    if: z.string().optional(),
    "continue-on-error": z.unknown().optional(),
    env: z.record(z.string(), z.string()).optional(),
    with: z.record(z.string(), z.unknown()).optional(),
  }),
);

// Evaluate the boolean and string subset used by the checked-in CI steps.
export function conditionValue(
  condition: string | undefined,
  context: Record<string, unknown>,
  kind: "value" | "step" = "value",
) {
  if (!condition) throw new Error("Missing workflow expression");
  const expression = condition.startsWith("${{")
    ? condition.slice(3, -2)
    : condition;
  // GitHub applies success() to step conditions that have no status function.
  // Ignore quoted function spellings; environment values use raw expressions.
  const unquoted = expression.replace(/'(?:''|[^'])*'/gu, "");
  const guarded =
    kind === "step" &&
    !/(?<![\w.])(?:success|failure|cancelled|always)\s*\(/iu.test(unquoted)
      ? `success() && (${expression})`
      : expression;
  return runInNewContext(
    guarded.replaceAll("needs.test-source", 'needs["test-source"]'),
    context,
    { timeout: 1_000 },
  );
}

export function stepConditionValue(
  condition: string | undefined,
  context: Record<string, unknown>,
) {
  return conditionValue(condition, { success: () => true, ...context }, "step");
}
