import { rm } from "node:fs/promises";
import { expect, onTestFinished } from "vitest";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import type { CliResult } from "./cliResult.js";

export const readTemporaryArtifactExtraction = (response: CliResult) => {
  expect(response.exitCode, response.stdout + response.stderr).toBe(0);
  const result = artifactExtractionResultSchema.parse(
    parseEvidence(response.json).normalized_result,
  );
  onTestFinished(() =>
    rm(result.output_root, { recursive: true, force: true }),
  );
  return result;
};
