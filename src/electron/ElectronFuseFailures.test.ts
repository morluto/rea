import { expect, it } from "vitest";

import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { electronFuseFailure } from "./ElectronFuseFailures.js";

it("reports a missing Electron target without schema repair", () => {
  const cause = Object.assign(new Error("ENOENT: no such file"), {
    code: "ENOENT",
  });
  const projected = projectAnalysisError(
    electronFuseFailure(cause, "/missing/Electron Framework"),
  );

  expect(projected.message).toContain("/missing/Electron Framework");
  expect(projected.remediation.action).toContain("was not found");
  expect(projected.recovery).toBeUndefined();
  expect(projected.remediation.action).not.toContain("declared input schema");
});
