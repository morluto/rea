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
      "Inspect a local npm package tarball (.tgz) offline before installing it, without installing or running anything. install_scripts lists the preinstall, install and postinstall commands of the package and of packages bundled in node_modules, plus the node-gyp build npm starts when binding.gyp is present without an install or preinstall script. Lists name, version, and dependencies, optionalDependencies and peerDependencies with declared text and source: registry, alias, git, url, path or other. contents lists stored names, installed paths and sizes. When entries share an installed path, the last one is used, as npm does. A missing or unreadable package.json returns the file list, a null manifest and a limitation. Registry metadata, which can differ from the tarball, is not read. Summary covers identity, install scripts, dependencies from outside the registry and coverage. Page with kind evidence-json. See detail on resource_constraint.",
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
