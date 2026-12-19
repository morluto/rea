import { expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../../domain/analysisView/retainedViewOperations.js";
import { PCAP_TOOL_CONTRACTS } from "./pcapToolContracts.js";

const contract = PCAP_TOOL_CONTRACTS.find(
  ({ name }) => name === "inspect_pcap_capture",
);
const description = contract?.description ?? "";

it("describes inspect_pcap_capture's budgeted delivery and withheld-summary recovery", () => {
  expect(AGENT_BUDGET_OPERATIONS).toContain("inspect_pcap_capture");
  expect(contract).toBeDefined();
  expect(description).toContain(
    "Omitted detail returns full Evidence within the agent result budget",
  );
  expect(description).toContain("resource_constraint");
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).not.toContain("else the retained summary");
});

it("keeps inspect_pcap_capture's explicit detail choices and retained view", () => {
  expect(description).toContain(
    "Other sessions return complete Evidence within the transport limit",
  );
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
  expect(description).toContain(
    "detail summary retains the complete Evidence for inspect_analysis_view kind pcap",
  );
});
