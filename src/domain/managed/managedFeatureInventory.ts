import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { coverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { managedInspectionBudgetShape } from "./managedInspectionLimits.js";

/** Format identity for typed feature inventory failures. */
export const MANAGED_FEATURE_INVENTORY_FORMAT = "managed-feature-inventory";

/** Each per-call budget's schema bounds and omitted value. */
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

/** The per-call control that stopped the inventory, with the bounds the next call accepts. */
export const managedFeatureInventoryBudgetLimit = (
  parameter: ManagedFeatureInventoryBudget,
  effectiveValue: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter,
  effective_value: effectiveValue,
  unit: parameter === "max_entries" ? "count" : "bytes",
  ...MANAGED_FEATURE_INVENTORY_BUDGETS[parameter],
  applies_at: "next_call",
});

const budget = (name: ManagedFeatureInventoryBudget) => {
  const bounds = MANAGED_FEATURE_INVENTORY_BUDGETS[name];
  return z
    .int()
    .min(bounds.minimum)
    .max(bounds.maximum)
    .default(bounds.default_value);
};

export const inventoryManagedFeaturesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a managed PE assembly",
  ),
  ...managedInspectionBudgetShape,
  max_entries: budget("max_entries").describe(
    "Maximum reported rows: enum members, enum argument sites and GUID literals together; exceeding it fails without partial success",
  ),
  max_text_bytes: budget("max_text_bytes").describe(
    "Maximum reported name and literal text in bytes; exceeding it fails without partial success",
  ),
});
export type InventoryManagedFeaturesInput = z.infer<
  typeof inventoryManagedFeaturesInputSchema
>;

const count = z.int().nonnegative();
const token = z.string().regex(/^0x[0-9a-f]{8}$/u);
/** An enum constant as decimal text; 64-bit values exceed a JSON number. */
const value = z.string().regex(/^-?\d+$/u);

const site = {
  /** The method whose CIL holds the site, as `Namespace.Type.Method`. */
  method: z.string(),
  method_token: token,
  il_offset: count,
};

const enumSchema = z.strictObject({
  type: z.string(),
  token,
  /** The `value__` field's element type, such as `i4`; null when unreadable. */
  underlying_type: z.string().nullable(),
  /** The name ends in Type, Kind, Mode or Category: an enum of kinds. */
  kind_name: z.boolean(),
  members: z.array(z.strictObject({ name: z.string(), value })),
  /** Sites in `enum_arguments` that pass one of this enum's values. */
  argument_sites: count,
});

const enumArgumentSchema = z.strictObject({
  /** The parameter's enum type, as the callee's signature names it. */
  enum: z.string(),
  /** Whether the enum is defined in this assembly, so `member` can resolve. */
  defined_here: z.boolean(),
  value,
  /** The first member with this value, when the enum is defined here. */
  member: z.string().nullable(),
  /** The called method, as `Type.Method`. */
  callee: z.string(),
  /** Zero-based position among the callee's declared parameters. */
  parameter: count,
  ...site,
});

const guidLiteralSchema = z.strictObject({
  /** Lower-case, without braces. */
  value: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u),
  ...site,
});

export const managedFeatureInventorySchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: count,
  }),
  enums: z.array(enumSchema),
  enum_arguments: z.array(enumArgumentSchema),
  guid_literals: z.array(guidLiteralSchema),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    methods: count,
    /** Methods whose CIL could not be decoded completely and were not searched in full. */
    undecoded_methods: count,
  }),
  limitations: z.array(z.string().min(1)),
});
export type ManagedFeatureInventory = z.infer<
  typeof managedFeatureInventorySchema
>;
export type ManagedFeatureEnum = z.infer<typeof enumSchema>;
export type ManagedEnumArgument = z.infer<typeof enumArgumentSchema>;
