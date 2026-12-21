import { describe, expect, it, vi } from "vitest";

vi.mock("../contracts/sessionToolContracts.js", () => {
  throw new Error("session tool contracts loaded for process commands");
});

vi.mock("../contracts/toolOutputSchemaGroups.js", () => {
  throw new Error("tool output schemas loaded for process commands");
});

describe("process command imports", () => {
  it("imports without loading the session tool catalog", async () => {
    const { registerProcessCommands } = await import("./processCommands.js");
    expect(registerProcessCommands).toBeTypeOf("function");
  });
});
