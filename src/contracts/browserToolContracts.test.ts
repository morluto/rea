import { expect, it } from "vitest";
import { BROWSER_TOOL_CONTRACTS } from "./browserToolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";
import { isAgentBudgetOperation } from "../domain/analysisView/retainedViewOperations.js";
import {
  browserCaptureComparisonInputSchema,
  compareBrowserCaptures,
} from "../domain/browserCaptureComparison.js";

it("preserves attached event uncertainty in the advertised scenario comparison example", () => {
  const contract = BROWSER_TOOL_CONTRACTS.find(
    ({ name }) => name === "compare_web_captures",
  );
  const input = browserCaptureComparisonInputSchema.parse(
    contract?.examples[0]?.input,
  );
  if (!("before_scenario" in input))
    throw new Error("Expected a scenario example");
  expect(input.before_scenario.browser).toMatchObject({
    mode: "connect",
    process_ownership: "external",
  });
  expect(input.before_scenario.completeness).toMatchObject({
    status: "incomplete",
    equality_eligible: false,
    missing_sections: ["events"],
  });
  expect(compareBrowserCaptures(input)).toMatchObject({
    overall_status: "unknown",
  });
});

it("advertises budgeted web bundle detail and recovery fields", () => {
  const contract = BROWSER_TOOL_CONTRACTS.find(
    ({ name }) => name === "analyze_web_bundle",
  );
  if (!contract) throw new Error("Expected the analyze_web_bundle contract");
  const { properties, required } = advertisedInputJsonSchema(contract);
  expect(isAgentBudgetOperation(contract.name)).toBe(true);
  expect(properties).toMatchObject({
    detail: {
      anyOf: expect.arrayContaining([
        { type: "string", const: "complete" },
        { type: "string", const: "summary" },
      ]),
    },
  });
  expect(required).not.toContain("detail");
  for (const field of [
    "details.reported_limits.agent_budget.next",
    "delivery.next",
    "delivery.rerun",
    "--evidence_output",
  ])
    expect(contract.description).toContain(field);
});
