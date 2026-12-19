import { expect, it } from "vitest";

import { toolContract } from "../toolContracts.js";

const budgetedAndroidTools = [
  "inspect_android_package",
  "inspect_android_class",
  "inspect_android_method",
  "trace_android_references",
] as const;

it.each(budgetedAndroidTools)(
  "describes %s budgeted delivery and withheld-summary recovery",
  (name) => {
    const description = toolContract(name).description;
    expect(description).toContain("agent result budget");
    expect(description).toContain("resource_constraint");
    expect(description).toContain(
      "details.reported_limits.agent_budget.next",
    );
    expect(description).not.toContain("else the retained summary");
    expect(description).not.toContain("else retains it");
  },
);
