import { expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../../domain/analysisView/retainedViewOperations.js";
import { APKTOOL_TOOL_CONTRACTS } from "./apktoolToolContracts.js";

const description = APKTOOL_TOOL_CONTRACTS.find(
  ({ name }) => name === "decode_android_resources",
)?.description;

it("describes decode_android_resources budgeted delivery and withheld-summary recovery", () => {
  expect(AGENT_BUDGET_OPERATIONS).toContain("decode_android_resources");
  expect(description).toContain(
    "Omitted detail returns the decode inline when it fits the agent result budget",
  );
  expect(description).toContain(
    "reports resource_constraint with details.reported_limits.agent_budget.next",
  );
  expect(description).toContain(
    "sessions without retention return complete Evidence within the transport limit",
  );
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
});

it("keeps decode_android_resources summary and resource-view paging documented", () => {
  expect(description).toContain(
    "returns counts without strings or manifest text",
  );
  expect(description).toContain(
    'view {kind: "android-resources", facet: "strings"} pages strings',
  );
  expect(description).toContain("parent_evidence_id");
});
