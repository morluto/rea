import { expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../../domain/analysisView/retainedViewOperations.js";
import { toolContract } from "../toolContracts.js";

const contract = toolContract("inspect_managed_members");
const { description } = contract;

it("describes inspect_managed_members's budgeted delivery and withheld-summary recovery", () => {
  expect(AGENT_BUDGET_OPERATIONS).toContain("inspect_managed_members");
  expect(description).toContain(
    "Omitted detail returns collections when they fit the agent result budget",
  );
  expect(description).toContain("resource_constraint");
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).not.toContain("and the retained summary otherwise");
});

it("keeps inspect_managed_members's explicit detail choices and retained view", () => {
  expect(description).toContain(
    "Other MCP sessions return complete Evidence within the transport limit",
  );
  expect(description).toContain(
    "detail complete requests inline Evidence within that limit",
  );
  expect(description).toContain(
    "detail summary retains complete Evidence and returns its summary for inspect_analysis_view kind managed-members using parent_evidence_id",
  );
});
