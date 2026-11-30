import { expect, it } from "vitest";

import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { decompileInputError } from "./inputError.js";

it("keeps a decompile directory refusal off the input schema", () => {
  const message =
    "Output directory already exists. Pass resume to continue an export that matches this target and analysis profile.";
  const projected = projectAnalysisError(
    decompileInputError("output_directory", message),
  );

  expect(projected.message).toBe(message);
  expect(projected.remediation.action).toBe(message);
  expect(projected.recovery).toBeUndefined();
  expect(projected.remediation.action).not.toContain("declared input schema");
  expect(projected.details).toMatchObject({
    issues: [{ path: ["output_directory"], message }],
  });
});
