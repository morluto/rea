import { expect, it } from "vitest";
import { createRuleTester } from "../support/createRuleTester.js";
import rule from "../../scripts/lint/rules/no-locale-compare.mjs";
import { lintRepositoryProject } from "../fixtures/oxlintConfiguration.js";

createRuleTester().run("no-locale-compare", rule, {
  valid: [
    'const example = "a.localeCompare(b)";',
    "// a.localeCompare(b)\nconst x = a < b;",
    "compareUnicodeCodePoints(a, b)",
  ],
  invalid: [
    { code: "a.localeCompare(b)", errors: [{ messageId: "locale" }] },
    { code: "a.localeCompare (b)", errors: [{ messageId: "locale" }] },
    { code: 'a["localeCompare"](b)', errors: [{ messageId: "locale" }] },
    { code: "a[`localeCompare`](b)", errors: [{ messageId: "locale" }] },
    { code: "a?.localeCompare(b)", errors: [{ messageId: "locale" }] },
  ],
});

it("applies the ordering rule to domain production files and excludes tests", async () => {
  const source =
    "export const compare = (a: string, b: string) => a.localeCompare(b);\n";
  const result = await lintRepositoryProject("rea-ordering-lint-", [
    ["src/domain/ordering.ts", source],
    ["src/domain/ordering.test.ts", source],
    ["src/domain/ordering.spec.ts", source],
  ]);
  expect(result.status, result.stderr).toBe(1);
  const report = JSON.parse(result.stdout) as {
    diagnostics: Array<{ filename: string; code: string }>;
  };
  expect(
    report.diagnostics
      .filter(({ code }) => code.includes("no-locale-compare"))
      .map(({ filename }) => filename.replaceAll("\\", "/")),
  ).toEqual(["src/domain/ordering.ts"]);
});
