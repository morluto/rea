import {
  inspectLabviewArtifactInputSchema,
  labviewArtifactSchema,
} from "../../domain/labview/labviewArtifact.js";
import { labviewArtifactSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/labviewArtifactSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";

export const LABVIEW_TOOL_CONTRACTS = [
  {
    name: "inspect_labview_artifact",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_labview_artifact", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect local LabVIEW RSRC (.vi, .ctl, .llb or a VI tree in a PE resource) without starting a process. Lists identity, header, vers block version, blocks and section coding and decoded byte counts. Inflates zlib only to count bytes. No payloads or reconstruction. Reports missing diagram (BDH*) and panel (FPH*) heaps. Invalid or oversized containers fail. Page with kind labview-artifact (blocks or sections filtered by block) or evidence-json.",
    inputSchema: inspectLabviewArtifactInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      labviewArtifactSchema,
      labviewArtifactSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inventory a LabVIEW VI container",
        input: { path: "/artifacts/example.vi" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
