import {
  inventoryManagedFeaturesInputSchema,
  managedFeatureInventorySchema,
} from "../../domain/managed/managedFeatureInventory.js";
import { managedFeatureInventorySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/managedFeatureInventorySummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const MANAGED_FEATURE_INVENTORY_TOOL_CONTRACTS = [
  {
    name: "inventory_managed_features",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inventory_managed_features", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inventory a managed assembly's metadata and CIL without loading or running it. Lists enum members and values, marks names ending in Type, Kind, Mode or Category, and locates GUID strings. Shows constants passed directly to enum parameters with callee, method token, IL offset and same-assembly member name when known. Excludes values computed at runtime, merged across branches or read from fields. Read-only. Exceeding an analysis limit fails the inventory. Page retained Evidence with inspect_analysis_view kind evidence-json.",
    inputSchema: inventoryManagedFeaturesInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      managedFeatureInventorySchema,
      managedFeatureInventorySummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inventory an application assembly's enums and feature keys",
        input: { path: "/artifacts/App.exe" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
