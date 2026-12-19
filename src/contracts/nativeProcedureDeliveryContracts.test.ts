import { expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../domain/analysisView/retainedViewOperations.js";
import { toolContract } from "./toolContracts.js";

it("describes budgeted delivery for native procedure observation primitives", () => {
  for (const name of [
    "procedure_address",
    "procedure_callees",
    "procedure_callers",
    "resolve_containing_procedure",
  ] as const) {
    expect(AGENT_BUDGET_OPERATIONS).toContain(name);
    const description = toolContract(name).description;
    expect(description, name).toContain(
      "Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary",
    );
    expect(description, name).toContain(
      "detail complete requests the full Evidence inline",
    );
  }
});
