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
import { maxStructureBytesSchema } from "./nativeStructureBudget.js";

export const UNIFFI_LIBRARY_FORMAT = "uniffi-library";

export const UNIFFI_LIBRARY_BUDGETS = {
  max_file_bytes: {
    minimum: 64,
    maximum: 1024 * 1024 * 1024,
    default_value: 256 * 1024 * 1024,
  },
  max_entries: { minimum: 1, maximum: 1_048_576, default_value: 262_144 },
  max_text_bytes: {
    minimum: 1,
    maximum: 256 * 1024 * 1024,
    default_value: 16 * 1024 * 1024,
  },
} as const;
export type UniffiLibraryBudget = keyof typeof UNIFFI_LIBRARY_BUDGETS;

const uniffiBudget = (parameter: UniffiLibraryBudget): ParameterBudget => ({
  ...UNIFFI_LIBRARY_BUDGETS[parameter],
  unit: parameter === "max_entries" ? "count" : "bytes",
});

export const uniffiLibraryBudgetLimit = (
  parameter: UniffiLibraryBudget,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(parameter, uniffiBudget(parameter), effectiveValue);

const budget = (name: UniffiLibraryBudget) =>
  parameterBudgetSchema(uniffiBudget(name));

export const uniffiLibraryLimitsSchema = z.strictObject({
  max_structure_bytes: maxStructureBytesSchema,
  max_file_bytes: budget("max_file_bytes").describe(
    "Maximum selected file size in bytes; exceeding the budget fails without partial success",
  ),
  max_entries: budget("max_entries").describe(
    "Maximum export rows to decode; exceeding the budget fails without partial success",
  ),
  max_text_bytes: budget("max_text_bytes").describe(
    "Maximum export name text and reported text in bytes; exceeding the budget fails without partial success",
  ),
});
export type UniffiLibraryLimits = z.infer<typeof uniffiLibraryLimitsSchema>;

export const inspectUniffiLibraryInputSchema = uniffiLibraryLimitsSchema.extend(
  {
    path: absoluteLocalPathStringSchema.describe(
      "Absolute filesystem path to a PE or ELF library built with UniFFI",
    ),
  },
);
export type InspectUniffiLibraryInput = z.infer<
  typeof inspectUniffiLibraryInputSchema
>;

const count = z.int().nonnegative();
const checksum = z.int().min(0).max(0xffff).nullable();

const callableSchema = z.strictObject({
  name: z.string(),
  symbol: z.string(),
  checksum,
});

export const UNIFFI_METADATA_KINDS = ["namespace", "udl_file"] as const;

const metadataSchema = z.strictObject({
  symbol: z.string(),
  kind_code: z.int().min(0).max(255).nullable(),
  kind: z.enum(UNIFFI_METADATA_KINDS).nullable(),
  fields: z.record(z.string(), z.string()),
});

const namespaceSchema = z.strictObject({
  name: z.string(),
  contract_version: z.int().nonnegative().nullable(),
  metadata: z.array(metadataSchema),
  objects: z.array(
    z.strictObject({
      name: z.string(),
      constructors: z.array(callableSchema),
      methods: z.array(callableSchema),
      free: z.boolean(),
      clone: z.boolean(),
    }),
  ),
  functions: z.array(callableSchema),
  callback_interfaces: z.array(
    z.strictObject({ name: z.string(), symbol: z.string() }),
  ),
  runtime_symbols: count,
  unclassified_symbols: z.array(z.string()),
});

export const uniffiLibrarySchema = z.strictObject({
  artifact: artifactReportSourceSchema(count),
  format: z.enum(["pe", "elf"]),
  architecture: z.string(),
  namespaces: z.array(namespaceSchema),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    exports: count,
    uniffi_exports: count,
  }),
  limitations: z.array(z.string().min(1)),
});
export type UniffiLibrary = z.infer<typeof uniffiLibrarySchema>;
export type UniffiNamespace = z.infer<typeof namespaceSchema>;
