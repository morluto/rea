import { expect, it } from "vitest";

import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import { OFFICIAL_TOOL_CONTRACTS } from "./officialToolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it("describes procedure_pseudo_code's budgeted delivery and withheld-summary recovery", () => {
  const contract = OFFICIAL_TOOL_CONTRACTS.find(
    ({ name }) => name === "procedure_pseudo_code",
  );
  if (contract === undefined) throw new Error("Missing procedure_pseudo_code");
  expect(isAgentBudgetOperation(contract.name)).toBe(true);
  const { properties, required } = advertisedInputJsonSchema(contract);
  expect(properties).toMatchObject({
    detail: { enum: ["complete", "summary"] },
  });
  expect(required ?? []).not.toContain("detail");
  for (const field of [
    "details.reported_limits.agent_budget.next",
    "resource_constraint",
    "inspect_analysis_view",
  ])
    expect(contract.description).toContain(field);
});
