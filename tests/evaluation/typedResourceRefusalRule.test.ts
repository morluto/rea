import { expect, it } from "vitest";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createRuleTester } from "../support/createRuleTester.js";
import { createRule } from "../../scripts/lint/rules/typed-resource-refusal.mjs";

const fixture = "src/lint-fixture.ts";
const rule = createRule({ [fixture]: 1 });
const baselinedFile = fileURLToPath(
  new URL(`../../${fixture}`, import.meta.url),
);

const construct = (options: string) =>
  `new AnalysisResourceConstraintError("op", "memory", "reason", null${options});`;

createRuleTester().run("typed-resource-refusal", rule, {
  valid: [
    {
      code: construct(""),
      filename: baselinedFile,
    },
    construct(', fixedAllowanceOptions("The allowance", "count")'),
    construct(
      ', { cause, ...fixedAllowanceOptions("The allowance", "count") }',
    ),
    construct(", { limit: analysisSettingLimit(setting, value, source) }"),
    construct(', { remediationAction: "Raise the setting." }'),
    construct(", { retryable: true, measuredExhaustion: true }"),
    construct(", { cause, hostCapacity }"),
    construct(", recovery"),
    'new AnalysisInputError("op", { cause });',
  ],
  invalid: [
    {
      code: construct("") + construct(""),
      filename: baselinedFile,
      errors: [{ messageId: "untyped" }, { messageId: "untyped" }],
    },
    {
      code: "const value = 1;",
      filename: baselinedFile,
      errors: [{ messageId: "stale", data: { allowed: "1", actual: "0" } }],
    },
    { code: construct(""), errors: [{ messageId: "untyped" }] },
    { code: construct(", { cause }"), errors: [{ messageId: "untyped" }] },
    {
      code: construct(", { retryable: false, diagnostics: {} }"),
      errors: [{ messageId: "untyped" }],
    },
  ],
});

it("keeps the untyped-refusal baseline to existing source files", async () => {
  const baseline = JSON.parse(
    await readFile(
      "scripts/lint/rules/typed-resource-refusal-baseline.json",
      "utf8",
    ),
  ) as Record<string, number>;
  for (const [file, count] of Object.entries(baseline)) {
    expect(file).toMatch(/^src\/.+\.ts$/u);
    expect(count).toBeGreaterThan(0);
    expect((await stat(file)).isFile(), file).toBe(true);
  }
});
