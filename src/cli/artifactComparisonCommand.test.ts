import { describe, expect, it, vi } from "vitest";

vi.mock("../contracts/sessionToolContracts.js", () => {
  throw new Error("session tool contracts loaded for compare-artifacts");
});

vi.mock("../contracts/toolOutputSchemaGroups.js", () => {
  throw new Error("tool output schemas loaded for compare-artifacts");
});

describe("artifact comparison command imports", () => {
  it("imports without loading the session tool catalog", async () => {
    const { registerArtifactComparisonCommand } =
      await import("./artifactComparisonCommand.js");
    expect(registerArtifactComparisonCommand).toBeTypeOf("function");
  });
});
