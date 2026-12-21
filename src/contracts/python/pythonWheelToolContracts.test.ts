import { expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../../domain/analysisView/retainedViewOperations.js";
import { toolContract } from "../toolContracts.js";

const { description } = toolContract("inspect_python_wheel");

it("describes inspect_python_wheel's budgeted delivery and withheld-summary recovery", () => {
  expect(AGENT_BUDGET_OPERATIONS).toContain("inspect_python_wheel");
  expect(description).toContain(
    "Omitted detail returns complete Evidence inline when it fits the agent result budget",
  );
  expect(description).toContain("resource_constraint");
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).toContain(
    "Other sessions return complete Evidence within the transport limit",
  );
  expect(description).not.toContain("otherwise the retained summary");
});

it("keeps explicit detail choices and retained-record paging", () => {
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
  expect(description).toContain(
    "detail summary retains the complete record and returns the summary",
  );
  expect(description).toContain(
    "inspect_analysis_view kind evidence-json pages the complete record",
  );
});
