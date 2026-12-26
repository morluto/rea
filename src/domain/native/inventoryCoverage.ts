import { z } from "zod";
import { isRecord } from "../../kernel/isRecord.js";

export const inventoryDiscoveryCoverageSchema = z.literal("unknown");

export const overviewInventoryCoverageSchema = z.strictObject({
  scope: z.literal("provider_inventory"),
  discovery_coverage: inventoryDiscoveryCoverageSchema,
});

export const withOverviewInventoryCoverage = <Value>(overview: Value): Value =>
  isRecord(overview)
    ? {
        ...overview,
        inventory_coverage: {
          scope: "provider_inventory",
          discovery_coverage: "unknown",
        } satisfies z.output<typeof overviewInventoryCoverageSchema>,
      }
    : overview;
