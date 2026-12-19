import { expect, it } from "vitest";
import { BROWSER_TOOL_CONTRACTS } from "./browserToolContracts.js";
import { AGENT_BUDGET_OPERATIONS } from "../domain/analysisView/retainedViewOperations.js";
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

it("describes inspect_web_page's budgeted delivery and withheld-summary recovery", () => {
  expect(AGENT_BUDGET_OPERATIONS).toContain("inspect_web_page");
  const description =
    BROWSER_TOOL_CONTRACTS.find(({ name }) => name === "inspect_web_page")
      ?.description ?? "";
  expect(description).toContain(
    "Omitted detail returns complete Evidence inline when it fits the agent result budget",
  );
  expect(description).toContain(
    "a retaining MCP session that offers inspect_analysis_view returns the retained summary when it fits and can be retained",
  );
  expect(description).toContain(
    "resource_constraint with details.reported_limits.agent_budget.next",
  );
  expect(description).toContain(
    "The CLI returns delivery facts without a summary when the summary does not fit",
  );
  expect(description).toContain(
    "Other MCP sessions return complete Evidence within the transport limit",
  );
  expect(description).toContain(
    "detail complete requests full inline Evidence within that limit",
  );
  expect(description).toContain(
    "detail summary retains complete Evidence and returns one summary",
  );
});
