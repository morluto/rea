import { expect, it } from "vitest";
import { normalizeScenarioValue } from "./browserScenarioNormalization.js";
import type { BrowserScenarioNormalizationRule } from "./browserScenarioDiffValues.js";

it("applies only matching rules in order across a large nested artifact", () => {
  const rules: BrowserScenarioNormalizationRule[] = Array.from(
    { length: 256 },
    (_, i) => ({
      rule_id: "other" + i,
      artifacts: ["url"],
      match: "old",
      replacement: "wrong",
    }),
  );
  rules.push(
    { rule_id: "step1", artifacts: ["dom"], match: "old", replacement: "mid" },
    { rule_id: "step2", artifacts: ["dom"], match: "mid", replacement: "new" },
  );
  const rows = Array.from({ length: 4096 }, () => ({
    text: "old-old",
    children: ["mid", null],
  }));
  const normalized = normalizeScenarioValue(rows, "dom", rules);
  expect(normalized).toEqual(
    rows.map(() => ({ text: "new-new", children: ["new", null] })),
  );
  expect(rows[0]?.text).toBe("old-old");
  expect(normalizeScenarioValue(rows, "screenshot", rules)).toBe(rows);
});
