import { describe, expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../domain/analysisView/retainedViewOperations.js";
import { BROWSER_SCENARIO_TOOL_CONTRACTS } from "./browserScenarioToolContracts.js";

describe("capture_browser_scenario delivery contract", () => {
  const description = BROWSER_SCENARIO_TOOL_CONTRACTS.find(
    ({ name }) => name === "capture_browser_scenario",
  )?.description;

  it("describes the operation as budgeted", () => {
    expect(AGENT_BUDGET_OPERATIONS).toContain("capture_browser_scenario");
  });

  it("describes retained summary delivery and withheld-summary recovery", () => {
    expect(description).toContain(
      "when the session retains Evidence and offers inspect_analysis_view",
    );
    expect(description).toContain(
      "return a retained summary when it fits and can be retained, or paging instructions",
    );
    expect(description).toContain(
      "Sessions without retention or paging return complete Evidence within the transport limit",
    );
    expect(description).toContain(
      "Do not rerun the scenario to retrieve a withheld summary",
    );
  });
});
