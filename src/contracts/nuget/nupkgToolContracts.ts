import {
  inspectNugetNupkgInputSchema,
  nugetNupkgSchema,
} from "../../domain/nuget/nupkg.js";
import { nugetNupkgSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/nugetNupkgSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const NUGET_NUPKG_TOOL_CONTRACTS = [
  {
    name: "inspect_nuget_nupkg",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_nuget_nupkg", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local NuGet .nupkg ZIP without restoring, executing, or contacting a feed. Returns package identity (id, version, authors, description), license and repository fields as present in the .nuspec, dependency groups with target frameworks and version ranges, and a ZIP contents inventory (entry names, sizes, encrypted flag, path-derived folder roles). Missing, ambiguous, or malformed .nuspec members succeed with inventory and explicit limitations. Encrypted members are listed and not extracted. Invalid ZIP input fails without partial success. Member roles are folder conventions, not restore-time asset selection. Omitted detail returns complete Evidence within the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary of identity, license, repository and dependency/content counts; if the summary also exceeds the budget or cannot be retained, the call returns resource_constraint and details.reported_limits.agent_budget.next pages the retained record. CLI output above the budget includes delivery facts and a summary only when it fits; follow delivery.next to page a saved inventory, or rerun with --evidence_output when no copy was saved. detail complete requests full inline delivery. detail summary retains the complete record and returns the summary. inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectNugetNupkgInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      nugetNupkgSchema,
      nugetNupkgSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect package identity and dependency groups",
        input: { path: "/artifacts/Demo.Package.1.2.3.nupkg" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
