import { expect, it } from "vitest";

import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import { toolContract } from "./toolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it("advertises budgeted read_bytes delivery and withheld-summary recovery", () => {
  const contract = toolContract("read_bytes");
  const { properties, required } = advertisedInputJsonSchema(contract);
  expect(isAgentBudgetOperation(contract.name)).toBe(true);
  expect(properties).toMatchObject({
    detail: { enum: ["complete", "summary"] },
  });
  expect(required ?? []).not.toContain("detail");
  for (const field of [
    "details.reported_limits.agent_budget.next",
    "delivery.next",
    "delivery.rerun",
    "resource_constraint",
  ])
    expect(contract.description).toContain(field);
});
