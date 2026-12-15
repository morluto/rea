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

/** A static feature-surface inventory, independent of .NET. */
export const MANAGED_FEATURE_INVENTORY_TOOL_CONTRACTS = [
  {
    name: "inventory_managed_features",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inventory_managed_features", evidenceEffects),
    kind: "artifact-provider",
    description:
      "List a managed assembly's feature surface from its metadata and CIL, without loading or running it: the enums it defines with their member values, marking names that end in Type, Kind, Mode or Category (enums of kinds often name every feature of a subsystem); each constant passed directly to an enum-typed parameter, such as a localization key or command kind, with its callee, the member it names when the enum is defined in the same assembly, and its method token and IL offset; and string literals in GUID form, such as default-item or COM identifiers, with their sites. This is an inventory for orientation; it identifies and lists, and offers no way to modify, patch or enable anything. Values computed at run time, merged across branches or loaded from fields are not attributed. Exhausted budgets fail without partial success. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary; inspect_analysis_view kind evidence-json pages the complete record.",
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
