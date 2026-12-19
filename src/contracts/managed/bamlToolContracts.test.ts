import { expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../../domain/analysisView/retainedViewOperations.js";
import { toolContract } from "../toolContracts.js";
import { advertisedInputJsonSchema } from "../toolSchemaMetadata.js";

const contract = toolContract("inspect_baml");
const { description } = contract;

it("describes inspect_baml's budgeted delivery and withheld-summary recovery", () => {
  expect(AGENT_BUDGET_OPERATIONS).toContain("inspect_baml");
  expect(description).toContain(
    "Omitted detail returns complete Evidence within the agent result budget",
  );
  expect(description).toContain("resource_constraint");
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).not.toContain("otherwise the retained summary");
});

it("keeps inspect_baml's explicit detail choices and complete-record paging", () => {
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
  expect(description).toContain(
    "detail summary retains the complete record and returns the summary",
  );
  expect(description).toContain("inspect_analysis_view kind evidence-json");
});

it("advertises withheld-summary recovery on the detail field", () => {
  const schema = advertisedInputJsonSchema(contract);
  const properties = schema.properties as
    | Record<string, { description?: string }>
    | undefined;
  expect(properties?.detail?.description).toContain(
    "details.reported_limits.agent_budget.next",
  );
  expect(properties?.detail?.description).toContain(
    "Other sessions return complete Evidence within the transport limit",
  );
});
