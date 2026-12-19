import { expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../../domain/analysisView/retainedViewOperations.js";
import { GO_TOOL_CONTRACTS } from "./goToolContracts.js";

const contract = GO_TOOL_CONTRACTS.find(
  ({ name }) => name === "inspect_go_binary",
);
const description = contract?.description ?? "";

it("describes inspect_go_binary's budgeted delivery and withheld-summary recovery", () => {
  expect(AGENT_BUDGET_OPERATIONS).toContain("inspect_go_binary");
  expect(contract).toBeDefined();
  expect(description).toContain(
    "Omitted detail returns artifact SHA-256, source ranges and original metadata within the agent result budget.",
  );
  expect(description).toContain("resource_constraint");
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).not.toContain("else the retained summary");
});

it("keeps inspect_go_binary's explicit detail choices and retained view", () => {
  expect(description).toContain(
    "Other sessions return complete Evidence within the transport limit",
  );
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
  expect(description).toContain(
    "detail summary retains it for inspect_analysis_view kind go",
  );
});
