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
      "Inspect a local Squirrel.Windows Setup.exe, a full or delta .nupkg, or RELEASES file without running Setup.exe or Update.exe, applying deltas, or contacting a feed. For Setup.exe it reports where the payload sits (the DATA/131 PE resource Squirrel's stub uses, else a ZIP-led PE overlay as Velopack appends) and lists the bundle members; a Setup.exe with no payload succeeds with unknown coverage. Each package reports NuGet id and version, SHA-1, the app files under lib/net45/ (Velopack: lib/app/), an Electron app at resources/app.asar or resources/app/ for hand-off to inspect_artifact or analyze_javascript_application, and delta parts (.bsdiff, .zsdiff, .diff, .shasum) with the file each patches. RELEASES entries list SHA-1, file name, size and staging percentage, and are checked against the package files present beside the RELEASES file or in the Setup bundle. extract_artifact extracts a DATA/131 bundle and any .nupkg; it does not open an overlay payload, so copy the reported payload byte range to a .nupkg first. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary; inspect_analysis_view kind evidence-json pages the complete record.",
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
