import {
  inspectTizenPackageInputSchema,
  inspectWebosPackageInputSchema,
  tizenPackageSchema,
  webosPackageSchema,
} from "../../domain/tvPackage/tvPackage.js";
import {
  tizenPackageSummaryViewResultSchema,
  webosPackageSummaryViewResultSchema,
} from "../../domain/analysisView/summarySchemas/tvPackageSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

/** Static Samsung Tizen (.wgt) and LG webOS (.ipk) app package inspection. */
export const TV_PACKAGE_TOOL_CONTRACTS = [
  {
    name: "inspect_tizen_package",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_tizen_package", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local Samsung Tizen .wgt widget ZIP without installing, running, or contacting a TV or store. Returns widget identity and Tizen metadata from config.xml (widget id/version, name, content src and whether it resolves to a member, tizen:application, privileges, features, access origins, metadata, app-controls), signature XML presence and referenced URIs (unverified), a bounded ZIP inventory, and hashed interesting members (JavaScript, HTML, native .so, WASM, executables, shell scripts, nested archives). Missing or malformed config.xml succeeds with partial coverage and explicit limitations.",
    inputSchema: inspectTizenPackageInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      tizenPackageSchema,
      tizenPackageSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect Tizen .wgt widget manifest, privileges, and contents",
        input: { path: "/artifacts/sample-app.wgt" },
      },
    ],
  },
  {
    name: "inspect_webos_package",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_webos_package", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local LG webOS .ipk ar package without installing or launching on a TV or emulator. Reuses ar/control parsing for package metadata, extracts webOS identity from appinfo.json (id, version, vendor, type, main and whether it resolves to a member, title, requiredPermissions, services), and returns a bounded data inventory with hashed interesting members (JavaScript, HTML, QML, native .so, WASM, executables, shell scripts, nested archives). Missing or malformed appinfo.json succeeds with partial coverage and explicit limitations.",
    inputSchema: inspectWebosPackageInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      webosPackageSchema,
      webosPackageSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect webOS .ipk identity, permissions, and contents",
        input: { path: "/artifacts/com.example.app_1.0.0_all.ipk" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
