import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { coverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { maxStructureBytesSchema } from "./nativeStructureBudget.js";

/** Format identity for typed UniFFI library parse failures. */
export const UNIFFI_LIBRARY_FORMAT = "uniffi-library";

/** Each per-call budget's schema bounds and omitted value. */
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

/** The per-call control that stopped inspection, with the bounds the next call accepts. */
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
/** A UniFFI API checksum, read from its function's constant return, or null. */
const checksum = z.int().min(0).max(0xffff).nullable();

const callableSchema = z.strictObject({
  name: z.string(),
  /** The exported scaffolding function. */
  symbol: z.string(),
  checksum,
});

export const UNIFFI_METADATA_KINDS = ["namespace", "udl_file"] as const;

const metadataSchema = z.strictObject({
  symbol: z.string(),
  /** The metadata buffer's leading kind code, or null when it cannot be read. */
  kind_code: z.int().min(0).max(255).nullable(),
  /** The kinds this reader decodes; others keep their code only. */
  kind: z.enum(UNIFFI_METADATA_KINDS).nullable(),
  /** The kind's string fields, in buffer order, for the kinds decoded. */
  fields: z.record(z.string(), z.string()),
});

const namespaceSchema = z.strictObject({
  name: z.string(),
  /** `ffi_<namespace>_uniffi_contract_version`'s constant return, or null. */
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
  /** RustBuffer, future and other runtime helpers the bindings call. */
  runtime_symbols: count,
  /** Namespace symbols that follow none of the known shapes. */
  unclassified_symbols: z.array(z.string()),
});

export const uniffiLibrarySchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: count,
  }),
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
