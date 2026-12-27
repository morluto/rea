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
      "Inspect a local NuGet .nupkg offline without restore or execution. Lists .nuspec id, version, authors, description, license, repository and dependency ranges by framework. ZIP entries include names, sizes, encryption and folder roles inferred from paths. Roles do not predict restore selection. Missing, ambiguous or malformed .nuspec limits the inventory. Encrypted entries stay packed. Invalid ZIP fails. Summary covers identity, license, repository and dependency/content counts. Page with kind evidence-json. See detail on resource_constraint. Over-budget CLI results include delivery facts and a summary if it fits. Follow delivery.next to page a saved inventory or rerun with --evidence_output if unsaved.",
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
