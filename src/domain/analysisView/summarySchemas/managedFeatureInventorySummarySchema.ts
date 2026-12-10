import { producerSummarySchema } from "../analysisViewBase.js";
import { managedFeatureInventorySummarySchema } from "../managedFeatureInventoryView.js";

export const managedFeatureInventorySummaryViewResultSchema =
  producerSummarySchema(
    "inventory_managed_features",
    managedFeatureInventorySummarySchema,
  );
