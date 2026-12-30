import {
  inspectSquirrelPackageInputSchema,
  squirrelPackageSchema,
} from "../../domain/squirrel/squirrelPackage.js";
import { squirrelPackageSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/squirrelPackageSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const SQUIRREL_PACKAGE_TOOL_CONTRACTS = [
  {
    name: "inspect_squirrel_package",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_squirrel_package", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local Squirrel.Windows or Velopack Setup.exe, full or delta .nupkg or RELEASES file offline. Nothing is run or applied. Locates the Setup payload (DATA/131 resource or ZIP overlay) and lists bundle members. No payload means unknown coverage. Packages list NuGet id, version, SHA-1, app files, any Electron app path and delta parts with the files they patch. RELEASES rows are checked against packages beside the file or in the bundle. extract_artifact opens .nupkg files and DATA/131 bundles. For an overlay, first copy its reported byte range to a .nupkg. Page with kind evidence-json.",
    inputSchema: inspectSquirrelPackageInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      squirrelPackageSchema,
      squirrelPackageSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Locate the app inside a Squirrel installer",
        input: { path: "/artifacts/AppSetup.exe" },
      },
      {
        title: "Check RELEASES hashes against the packages beside it",
        input: { path: "/artifacts/Releases/RELEASES" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
