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
      "Inspect a local npm package tarball (.tgz) before installing it: which commands it asks to run at install time, which dependencies come from outside the npm registry, its name and version, and its files. Nothing is installed or run, and no registry is contacted. install_scripts lists preinstall, install and postinstall commands of the package and of packages bundled in node_modules, and the node-gyp build npm starts when binding.gyp is present without an install or preinstall script. Each dependencies, optionalDependencies and peerDependencies row keeps the declared text and says where it points: registry, alias, git, url, path or other. When several entries install to the same path, the last one is used, as npm does. contents lists stored names, installed paths and sizes. A missing or unreadable package.json succeeds with the file list, a null manifest and an explicit limitation. Registry metadata, which can differ from the tarball, is not read. Omitted detail returns complete Evidence inline when it fits the agent result budget. In a retaining MCP session that offers inspect_analysis_view, a larger result returns the retained summary of identity, install scripts, dependencies from outside the registry and coverage when it fits and can be retained; if that summary is withheld, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the complete record. Other sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains the complete record and returns the summary. inspect_analysis_view kind evidence-json pages the complete record.",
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
