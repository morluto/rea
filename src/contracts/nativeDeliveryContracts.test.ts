import { expect, it } from "vitest";

import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import { OFFICIAL_TOOL_CONTRACTS } from "./officialToolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it.each([
  ["read_bytes", ["delivery.next", "delivery.rerun"]],
  ["procedure_pseudo_code", ["inspect_analysis_view"]],
  ["xrefs", ["native-observation", "native-context"]],
] as const)(
  "advertises budgeted delivery and recovery for %s",
  (name, paging) => {
    const contract = OFFICIAL_TOOL_CONTRACTS.find((tool) => tool.name === name);
    if (!contract) throw new Error(`Missing ${name}`);
    const { properties, required } = advertisedInputJsonSchema(contract);
    expect(isAgentBudgetOperation(name)).toBe(true);
    expect(properties).toMatchObject({
      detail: { type: "string", enum: ["complete", "summary"] },
    });
    expect(required ?? []).not.toContain("detail");
    expect(JSON.stringify(properties)).toContain(
      "details.reported_limits.agent_budget.next",
    );
    for (const field of paging) expect(contract.description).toContain(field);
  },
);
