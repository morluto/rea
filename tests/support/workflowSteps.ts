import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { z } from "zod";

let ciWorkflow: { source: string; value: unknown } | undefined;

export async function readWorkflow(filename = "ci.yml"): Promise<unknown> {
  const source = await readFile(
    new URL(`../../.github/workflows/${filename}`, import.meta.url),
    "utf8",
  );
  if (filename !== "ci.yml") return parse(source);
  if (ciWorkflow?.source !== source)
    ciWorkflow = { source, value: parse(source) };
  return structuredClone(ciWorkflow.value);
}

export const packageVerificationCommand =
  "node --run build:cached && node scripts/verify-package.mjs";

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

export function* packageScriptNames(command: string) {
  for (const [, name] of command.matchAll(
    /\b(?:npm run (?:--silent\s+)?|node --run )(?!--)([\w:.-]+)/gu,
  ))
    if (name) yield name;
}

export function workflowTestPaths(steps: z.infer<typeof stepsSchema>) {
  const paths = steps.flatMap(
    (step) => step.run?.match(/\b(?:src|tests)\/[\w./-]+\.test\.ts\b/gu) ?? [],
  );
  return [...new Set(paths)];
}

export function conditionValue(
  condition: string | undefined,
  context: Record<string, unknown>,
  kind: "value" | "step" = "value",
) {
  if (!condition) throw new Error("Missing workflow expression");
  const expression = condition.startsWith("${{")
    ? condition.slice(3, -2)
    : condition;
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

export const workflowCheckoutRules = (
  rules: string,
  context: Record<string, unknown>,
) =>
  rules
    .trim()
    .split("\n")
    .map((line) =>
      line.startsWith("${{") ? conditionValue(line, context) : line,
    )
    .filter(Boolean)
    .join("\n");

export function stepConditionValue(
  condition: string | undefined,
  context: Record<string, unknown>,
) {
  return conditionValue(condition, { success: () => true, ...context }, "step");
}
