import { expect, it } from "vitest";

import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import { OFFICIAL_TOOL_CONTRACTS } from "./officialToolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it("advertises budgeted read_bytes delivery and withheld-summary recovery", () => {
  const contract = OFFICIAL_TOOL_CONTRACTS.find(
    ({ name }) => name === "read_bytes",
  );
  if (contract === undefined) throw new Error("Missing read_bytes");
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
