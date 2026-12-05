import {
  inspectRokuPackageInputSchema,
  rokuPackageSchema,
} from "../../domain/roku/rokuPackage.js";
import { rokuPackageSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/rokuPackageSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

/** Static Roku developer package inspection is independent of a device and sideloading. */
export const ROKU_PACKAGE_TOOL_CONTRACTS = [
  {
    name: "inspect_roku_package",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_roku_package", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local Roku developer package ZIP without sideloading, running, or contacting a device. Returns the root manifest (title, version triple, ui_resolutions, bs_const, and every key=value line verbatim), SceneGraph components from components/**/*.xml with extends, interface fields and functions, and <script uri> includes resolved to package members, duplicate component names and extends cycles, a line index of each BrightScript file (functions and subs with lines, distinct call names, observeField registrations, roUrlTransfer/roStreamSocket/roDataGramSocket creation), Main/RunUserInterface/RunScreenSaver entry points, and a ZIP inventory with counts by kind. Encrypted, traversing, duplicate, oversized, non-UTF-8 and malformed members and nested archives are listed as unparsed with a limitation. A missing or malformed manifest succeeds with explicit limitations. A signed .pkg is not a ZIP and fails as unrecognized input. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary of identity and counts; inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectRokuPackageInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      rokuPackageSchema,
      rokuPackageSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect channel manifest and SceneGraph components",
        input: { path: "/artifacts/channel.zip" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
