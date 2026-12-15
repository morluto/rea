import { expect } from "vitest";

import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import type { CliResult } from "./cliResult.js";

/** Read the inspection and first inventory substep from an Evidence payload. */
export const readArtifactInspectionEvidence = (evidence: unknown) => {
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(evidence).normalized_result,
  );
  const graph = artifactInventoryResultSchema.parse(
    inspection.substeps[0]?.evidence.normalized_result,
  );
  return { inspection, graph };
};

/** Read the inspection and first inventory substep from a successful CLI response. */
export const readArtifactInspection = (response: CliResult) => {
  expect(response.exitCode, response.stdout + response.stderr).toBe(0);
  return readArtifactInspectionEvidence(response.json);
};
