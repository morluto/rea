import {
  inspectDebPackageInputSchema,
  debPackageSchema,
} from "../../domain/deb/debPackage.js";
import { debPackageSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/debPackageSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const DEB_PACKAGE_TOOL_CONTRACTS = [
  {
    name: "inspect_deb_package",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_deb_package", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local Debian .deb offline without installing or running scripts. Lists ar magic/members, debian-binary version, Package, Version (epoch/revision), Architecture, Maintainer, dependency alternatives/operators/arch qualifiers, conffiles and md5sums presence/counts, script interpreters and lengths. Checks md5sums paths against a bounded data.tar inventory. Reads raw, gzip, zstd and xz in-process. No bzip2 or lzma. Signatures stay unchecked. Missing fields stay null. Invalid or cut ar/tar returns a typed refusal with parsed members. Summary covers package identity, ar members, coverage and relationship/script/data-entry counts. Page with kind evidence-json.",
    inputSchema: inspectDebPackageInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      debPackageSchema,
      debPackageSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect package identity, dependencies, and file inventory",
        input: { path: "/artifacts/hello_2.03-1_all.deb" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
