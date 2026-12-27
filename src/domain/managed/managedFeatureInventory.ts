import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { coverageStatusSchema } from "../coverage.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { managedInspectionBudgetShape } from "./managedInspectionLimits.js";

export const MANAGED_FEATURE_INVENTORY_FORMAT = "managed-feature-inventory";

export const MANAGED_FEATURE_INVENTORY_BUDGETS = {
  max_entries: { minimum: 1, maximum: 1_048_576, default_value: 65_536 },
  max_text_bytes: {
    minimum: 1,
    maximum: 256 * 1024 * 1024,
    default_value: 16 * 1024 * 1024,
  },
} as const;
export type ManagedFeatureInventoryBudget =
  keyof typeof MANAGED_FEATURE_INVENTORY_BUDGETS;

const budget = (name: ManagedFeatureInventoryBudget): ParameterBudget => ({
  ...MANAGED_FEATURE_INVENTORY_BUDGETS[name],
  unit: name === "max_entries" ? "count" : "bytes",
});

export const managedFeatureInventoryBudgetLimit = (
  parameter: ManagedFeatureInventoryBudget,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(parameter, budget(parameter), effectiveValue);

export const inventoryManagedFeaturesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a managed PE assembly",
  ),
  ...managedInspectionBudgetShape,
  max_entries: parameterBudgetSchema(budget("max_entries")).describe(
    "Maximum reported rows: enum members, enum argument sites and GUID literals together; exceeding it fails without partial success",
  ),
  max_text_bytes: parameterBudgetSchema(budget("max_text_bytes")).describe(
    "Maximum reported name and literal text in bytes; exceeding it fails without partial success",
  ),
});
export type InventoryManagedFeaturesInput = z.infer<
  typeof inventoryManagedFeaturesInputSchema
>;

const count = z.int().nonnegative();
const token = z.string().regex(/^0x[0-9a-f]{8}$/u);
const value = z.string().regex(/^-?\d+$/u);

const site = {
  method: z.string(),
  method_token: token,
  il_offset: count,
};

const enumSchema = z.strictObject({
  type: z.string(),
  token,
  underlying_type: z.string().nullable(),
  kind_name: z.boolean(),
  members: z.array(z.strictObject({ name: z.string(), value })),
  argument_sites: count,
});

const enumArgumentSchema = z.strictObject({
  enum: z.string(),
  defined_here: z.boolean(),
  value,
  member: z.string().nullable(),
  callee: z.string(),
  parameter: count,
  ...site,
});

const guidLiteralSchema = z.strictObject({
  value: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u),
  ...site,
});

export const managedFeatureInventorySchema = z.strictObject({
  artifact: artifactReportSourceSchema(count),
  enums: z.array(enumSchema),
  enum_arguments: z.array(enumArgumentSchema),
  guid_literals: z.array(guidLiteralSchema),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    methods: count,
    undecoded_methods: count,
  }),
  limitations: z.array(z.string().min(1)),
});
export type ManagedFeatureInventory = z.infer<
  typeof managedFeatureInventorySchema
>;
export type ManagedFeatureEnum = z.infer<typeof enumSchema>;
export type ManagedEnumArgument = z.infer<typeof enumArgumentSchema>;
