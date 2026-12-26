import {
  inspectVsixPackageInputSchema,
  vsixPackageSchema,
} from "../../domain/vsix/vsixPackage.js";
import { vsixPackageSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/vsixPackageSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const VSIX_PACKAGE_TOOL_CONTRACTS = [
  {
    name: "inspect_vsix_package",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_vsix_package", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local VS Code .vsix offline without installation or execution. Compares extension.vsixmanifest and extension/package.json identity. Lists engine range, platform, entry points and resolution, eager (* or onStartupFinished) and other activation events, contributes, dependencies, packs, untrusted/virtual workspace capabilities, API proposals, assets and ZIP counts by kind. Hashes native addons, wasm, executables, shell scripts and nested archives. Lists signature files without verification. Missing or invalid manifests limit the inventory. Encrypted entries stay packed. Invalid ZIP fails. Summary covers identity, entry points and inventory counts. Page with kind evidence-json.",
    inputSchema: inspectVsixPackageInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      vsixPackageSchema,
      vsixPackageSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect extension identity and activation events",
        input: { path: "/artifacts/demo.hello-1.2.3.vsix" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
