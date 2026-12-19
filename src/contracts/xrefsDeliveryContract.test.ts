import { expect, it } from "vitest";

import { toolContract } from "./toolContracts.js";

it("describes xrefs's budgeted delivery and withheld-summary recovery", () => {
  const description = toolContract("xrefs").description;
  expect(description).toContain(
    "Omitted detail returns complete Evidence inline when it fits the agent result budget",
  );
  expect(description).toContain(
    "a retaining MCP session that offers inspect_analysis_view returns the retained summary",
  );
  expect(description).toContain(
    "if the summary exceeds the budget or cannot be retained",
  );
  expect(description).toContain(
    "resource_constraint with details.reported_limits.agent_budget.next",
  );
  expect(description).toContain(
    "Other MCP sessions return complete Evidence within the transport limit",
  );
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
  expect(description).toContain("native-observation");
  expect(description).toContain("native-context");
});
