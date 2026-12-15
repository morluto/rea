import { rm } from "node:fs/promises";
import { expect, onTestFinished } from "vitest";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import type { CliResult } from "./cliResult.js";

/** Read the validated extraction from a successful CLI response. */
export const readArtifactExtraction = (response: CliResult) => {
  expect(response.exitCode, response.stdout + response.stderr).toBe(0);
  return artifactExtractionResultSchema.parse(
    parseEvidence(response.json).normalized_result,
  );
};

export const readTemporaryArtifactExtraction = (response: CliResult) => {
  const result = readArtifactExtraction(response);
  onTestFinished(() =>
    rm(result.output_root, { recursive: true, force: true }),
  );
  return result;
};
