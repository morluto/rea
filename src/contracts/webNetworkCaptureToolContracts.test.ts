import { expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../domain/analysisView/retainedViewOperations.js";
import { WEB_NETWORK_CAPTURE_TOOL_CONTRACTS } from "./webNetworkCaptureToolContracts.js";

it("describes budgeted delivery and withheld-summary recovery for web network capture", () => {
  expect(AGENT_BUDGET_OPERATIONS).toContain("inspect_web_network_capture");
  const description = WEB_NETWORK_CAPTURE_TOOL_CONTRACTS.find(
    ({ name }) => name === "inspect_web_network_capture",
  )?.description;
  expect(description).toContain(
    "Omitted detail is complete inline within the agent result budget, else the retained summary",
  );
  expect(description).toContain(
    "reports resource_constraint with details.reported_limits.agent_budget.next",
  );
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
});
