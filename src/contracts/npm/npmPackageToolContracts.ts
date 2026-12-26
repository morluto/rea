import {
  inspectNpmPackageInputSchema,
  npmPackageSchema,
} from "../../domain/npm/npmPackage.js";
import { npmPackageSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/npmPackageSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const NPM_PACKAGE_TOOL_CONTRACTS = [
  {
    name: "inspect_npm_package",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_npm_package", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local npm package tarball (.tgz) offline without installing or running it. install_scripts lists the preinstall, install and postinstall commands of the package and packages bundled in node_modules, plus the node-gyp build npm starts for binding.gyp. Also lists name, version, files and where each dependency points (registry, alias, git, url, path). Unreadable package.json returns the file list, a null manifest and a limitation. Does not read registry metadata, which can differ. Page with kind evidence-json. See detail on resource_constraint.",
    inputSchema: inspectNpmPackageInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      npmPackageSchema,
      npmPackageSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "List what an npm package runs at install time",
        input: { path: "/artifacts/demo-pkg-1.2.3.tgz" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
