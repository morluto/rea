import { expect, it } from "vitest";

import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import { toolContract } from "./toolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it("advertises budgeted xrefs detail and paging fields", () => {
  const contract = toolContract("xrefs");
  const { properties, required } = advertisedInputJsonSchema(contract);
  expect(isAgentBudgetOperation(contract.name)).toBe(true);
  expect(properties).toMatchObject({
    detail: { type: "string", enum: ["complete", "summary"] },
  });
  expect(required ?? []).not.toContain("detail");
  for (const field of [
    "details.reported_limits.agent_budget.next",
    "native-observation",
    "native-context",
  ])
    expect(contract.description).toContain(field);
});
