import { expect } from "vitest";
import type { ArtifactInspectionResult } from "../../src/domain/artifactInspection.js";
import type { AnalysisViewRequest } from "../../src/domain/analysisView/analysisViewRequest.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { artifactInventorySummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import type { SharedMcpCall } from "../support/cli/cliFixture.js";
import { evidenceResult } from "../support/mcp/toolResult.js";

export async function inspectInventorySummary(call: SharedMcpCall) {
  const result = await call("inspect_artifact", { detail: "summary" });
  return evidenceResult(result, artifactInventorySummaryViewResultSchema);
}

export async function inspectRegionInventorySummary(
  call: SharedMcpCall,
  cli: ArtifactInspectionResult,
) {
  const view = await inspectInventorySummary(call);
  const branches = view.summary.inspection?.unexplored_branches;
  expect(branches?.map((branch) => branch.next_probe)).toEqual(cli.next_probes);
  expect(cli.next_probes).toMatchObject([
    {
      operation: "extract_artifact",
      authority: "artifact-bytes",
      rationale: expect.stringMatching(
        /inspect_firmware_architecture_candidates.*architecture_variant.*base_address/u,
      ),
    },
  ]);
  return view;
}

export async function inspectRetainedOccurrences(
  call: SharedMcpCall,
  evidenceId: string,
  selection: Pick<
    Extract<
      AnalysisViewRequest,
      { kind: "inventory"; collection: "occurrences" }
    >,
    "fields" | "logical_paths"
  >,
) {
  const result = await call("inspect_analysis_view", {
    source: { kind: "retained-evidence", evidence_id: evidenceId },
    view: { kind: "inventory", collection: "occurrences", ...selection },
  });
  return evidenceResult(result, analysisViewResultSchema);
}
