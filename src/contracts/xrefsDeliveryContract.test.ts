import { expect, it } from "vitest";

import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import { OFFICIAL_TOOL_CONTRACTS } from "./officialToolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it("advertises budgeted xrefs detail and paging fields", () => {
  const contract = OFFICIAL_TOOL_CONTRACTS.find(({ name }) => name === "xrefs");
  if (!contract) throw new Error("Expected the xrefs contract");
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
