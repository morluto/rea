import { expect, it } from "vitest";

import { toolContract } from "./toolContracts.js";

it("names list_cutter_sessions as the cutter_command session source", () => {
  const { description } = toolContract("cutter_command");
  expect(description).toContain("list_cutter_sessions");
  expect(description).not.toMatch(/from discovery\b/u);
});
