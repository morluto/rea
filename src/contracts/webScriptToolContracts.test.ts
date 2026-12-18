import { describe, expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../domain/analysisView/retainedViewOperations.js";
import { WEB_SCRIPT_TOOL_CONTRACTS } from "./webScriptToolContracts.js";

const description = WEB_SCRIPT_TOOL_CONTRACTS.find(
  ({ name }) => name === "trace_web_source_location",
)?.description;

describe("trace_web_source_location delivery contract", () => {
  it("describes the operation as budgeted", () => {
    expect(AGENT_BUDGET_OPERATIONS).toContain("trace_web_source_location");
  });

  it("states the agent result budget for omitted detail", () => {
    expect(description).toContain("within the agent result budget");
    expect(description).toContain("otherwise the retained summary");
    expect(description).toContain(
      "detail complete returns the full Evidence inline",
    );
    expect(description).not.toContain("Complete delivery is default");
  });

  it("keeps the retained summary handoff", () => {
    expect(description).toContain("detail summary retains Evidence");
    expect(description).toContain(
      "inspect_analysis_view reuses the retained parent",
    );
  });
});
