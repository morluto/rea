import { expect, it } from "vitest";

import { NUGET_NUPKG_TOOL_CONTRACTS } from "./nupkgToolContracts.js";

const description = NUGET_NUPKG_TOOL_CONTRACTS.find(
  ({ name }) => name === "inspect_nuget_nupkg",
)?.description;

it("describes inspect_nuget_nupkg's budgeted delivery and withheld summary recovery", () => {
  expect(description).toContain(
    "Omitted detail returns complete Evidence within the agent result budget",
  );
  expect(description).toContain("resource_constraint");
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).not.toContain("otherwise the retained summary");
});

it("keeps inspect_nuget_nupkg's explicit detail choices and CLI paging", () => {
  expect(description).toContain(
    "detail complete requests full inline delivery",
  );
  expect(description).toContain(
    "detail summary retains the complete record and returns the summary",
  );
  expect(description).toContain("follow delivery.next");
  expect(description).toContain("--evidence_output");
});
