import { expect, it } from "vitest";

import { CUTTER_TOOL_CONTRACTS } from "./cutterToolContracts.js";

it("names list_cutter_sessions as the cutter_command session source", () => {
  const command = CUTTER_TOOL_CONTRACTS.find(
    (entry) => entry.name === "cutter_command",
  );
  expect(command, "cutter_command contract").toBeDefined();
  expect(command!.description).toContain("list_cutter_sessions");
  expect(command!.description).not.toMatch(/from discovery\b/u);
  expect(command!.description).toMatch(
    /document_generation into expected_generation/u,
  );
});
