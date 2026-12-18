import { describe, expect, it } from "vitest";

import { AGENT_BUDGET_OPERATIONS } from "../domain/analysisView/retainedViewOperations.js";
import { toolContract } from "./toolContracts.js";

describe("trace_web_source_location delivery contract", () => {
  it("describes the operation as budgeted", () => {
    expect(AGENT_BUDGET_OPERATIONS).toContain("trace_web_source_location");
  });

  it("states the agent result budget for omitted detail", () => {
    const { description } = toolContract("trace_web_source_location");

    expect(description).toContain("within the agent result budget");
    expect(description).toContain("otherwise the retained summary");
    expect(description).toContain(
      "detail complete returns the full Evidence inline",
    );
    expect(description).not.toContain("Complete delivery is default");
  });

  it("keeps the retained summary handoff", () => {
    const { description } = toolContract("trace_web_source_location");

    expect(description).toContain("detail summary retains Evidence");
    expect(description).toContain(
      "inspect_analysis_view reuses the retained parent",
    );
  });
});
