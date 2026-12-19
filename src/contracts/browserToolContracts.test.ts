import { expect, it } from "vitest";
import { BROWSER_TOOL_CONTRACTS } from "./browserToolContracts.js";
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

it("describes analyze_web_bundle's budgeted delivery and withheld-summary recovery", () => {
  const contract = BROWSER_TOOL_CONTRACTS.find(
    ({ name }) => name === "analyze_web_bundle",
  );
  const description = contract?.description ?? "";
  expect(description).toContain(
    "Omitted detail returns complete Evidence inline when it fits the agent result budget",
  );
  expect(description).toContain(
    "if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next",
  );
  expect(description).toContain(
    "Other MCP sessions return complete Evidence within the transport limit",
  );
  expect(description).toContain("delivery.next");
  expect(description).toContain("delivery.rerun");
  expect(description).toContain("--evidence_output");
});
