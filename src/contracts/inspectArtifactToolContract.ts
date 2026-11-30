import { z } from "zod";

import { artifactInventorySummaryViewResultSchema } from "../domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import { artifactInspectionResultSchema } from "../domain/artifactInspection.js";
import { absoluteLocalPathStringSchema } from "../domain/localPath.js";
import { analysisDetailSchema } from "./analysisDetail.js";
import { artifactInventoryInputSchema } from "./artifactInventoryInputSchema.js";
import type { ToolContract } from "./toolContractTypes.js";
import {
  artifactInspectionEffects,
  toolContractMetadata,
} from "./toolEffects.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";

/** Delivery selection belongs to the adapter, not the inventory producer. */
const artifactInspectionInputSchema = artifactInventoryInputSchema.extend({
  path: absoluteLocalPathStringSchema
    .exactOptional()
    .describe(
      "Absolute path of the file or directory to inspect, independently of the open target. A directory is inventoried as a tree whose subject is its content-addressed root digest. Omit to inspect the target open_binary opened.",
    ),
  detail: analysisDetailSchema
    .unwrap()
    .optional()
    .describe(
      "Omitted or complete returns the complete inspection Evidence. summary retains that complete Evidence in this session and returns its inspect_analysis_view summary; use normalized_result.parent_evidence_id for inventory views.",
    ),
});

/** Canonical contract for the MCP catalog and the one-shot CLI registrar. */
export const INSPECT_ARTIFACT_TOOL_CONTRACT = {
  name: "inspect_artifact",
  ...toolContractMetadata("inspect_artifact", artifactInspectionEffects),
  description:
    "Inventory an archive, app package, directory, firmware container or supported packaged executable without running it: the path given, else the open target. A directory's subject is its content-addressed root digest; a walk a limit stops is partial and has none. Returns nested content-addressed inventory Evidence with integrity observations, unexplored branches and next probes. Default complete returns the full graph; detail summary retains it for inspect_analysis_view kind inventory using parent_evidence_id, exact paths/IDs, path globs, size order, fields and paging. Summary changes delivery, not inventory coverage. Bun/Node SEA/Deno carriers expose stored modules/assets and recorded metadata; opaque bytecode and npm snapshots are not decoded. Local Evidence can include environment-file values and certificate bytes. iNES and NES 2.0 add file-region/reconstruction facts, not mapper execution. Integrity mismatches fail unless record-and-continue explicitly retains untrusted contradictions. Supported macOS DMGs are mounted read-only. Use extract_artifact to materialize regular contents; DMGs instead need a caller-managed read-only mount.",
  kind: "artifact-provider",
  cli: true,
  requiresActiveTarget: false,
  retainedSummary: { evidenceParameters: "preserve-detail" },
  inputSchema: artifactInspectionInputSchema,
  outputSchema: evidenceResultOf(
    z.union([
      artifactInspectionResultSchema,
      artifactInventorySummaryViewResultSchema,
    ]),
  ),
  examples: [
    {
      title: "Example inspect artifact request",
      input: { detail: "summary" } satisfies z.input<
        typeof artifactInspectionInputSchema
      >,
    },
  ],
} as const satisfies ToolContract;
