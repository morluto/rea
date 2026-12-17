import { z } from "zod";
import { peHeaderAnomaliesSchema } from "./peHeaderAnomalies.js";
import { peImageBaseSchema, peVaSchema } from "./peAddressSpace.js";
import { knownCoverageStatusSchema } from "../coverage.js";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const range = z.strictObject({ offset: uint, bytes: uint });
const md5Schema = z.string().regex(/^[a-f0-9]{32}$/u);

export const MAX_INSPECT_PE_IMPORT_FILE_BYTES = 536870912;
export const MAX_INSPECT_PE_IMPORT_DLLS = 4096;
export const MAX_INSPECT_PE_IMPORT_FUNCTIONS = 262144;

export const PE_IMPORT_BUDGETS = {
  max_dlls: {
    minimum: 1,
    maximum: MAX_INSPECT_PE_IMPORT_DLLS,
    default_value: 256,
    unit: "count",
  },
  max_functions: {
    minimum: 1,
    maximum: MAX_INSPECT_PE_IMPORT_FUNCTIONS,
    default_value: 8192,
    unit: "count",
  },
  max_text_bytes: {
    minimum: 1,
    maximum: 256 * 1024 * 1024,
    default_value: 16 * 1024 * 1024,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;
export type PeImportBudget = keyof typeof PE_IMPORT_BUDGETS;

export const peImportBudgetLimit = parameterBudgetLimitFor(PE_IMPORT_BUDGETS);

export const inspectPeImportsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE image",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_PE_IMPORT_FILE_BYTES)
    .default(67108864)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, directories and the ranges they reference (default 64 MiB). The file may be larger; its one hashing pass is not counted",
    ),
  max_dlls: parameterBudgetSchema(PE_IMPORT_BUDGETS.max_dlls).describe(
    "Maximum import and delay-load descriptors to examine; exceeding the budget fails without partial success",
  ),
  max_functions: parameterBudgetSchema(
    PE_IMPORT_BUDGETS.max_functions,
  ).describe(
    "Maximum imported functions to examine across every table; exceeding the budget fails without partial success",
  ),
  max_text_bytes: parameterBudgetSchema(
    PE_IMPORT_BUDGETS.max_text_bytes,
  ).describe(
    "Maximum decoded DLL and function name text retained in one report (default 16 MiB)",
  ),
});
export type InspectPeImportsInput = z.infer<typeof inspectPeImportsInputSchema>;

const peImportFunctionSchema = z.strictObject({
  hint: uint.nullable(),
  name: z.string().min(1).nullable(),
  ordinal: z.number().int().min(0).max(0xffff).nullable(),
  ilt_rva: uint.nullable(),
  iat_rva: uint,
  iat_va: peVaSchema.optional(),
  thunk_hex: z.string().regex(/^[0-9a-f]+$/u),
});

const peImportDllSchema = z.strictObject({
  index: uint,
  name: z.string().min(1).nullable(),
  name_rva: uint,
  original_first_thunk_rva: uint,
  first_thunk_rva: uint,
  time_date_stamp: uint,
  forwarder_chain: uint,
  location: range,
  functions: z.array(peImportFunctionSchema),
});

const peDelayImportDllSchema = z.strictObject({
  index: uint,
  name: z.string().min(1).nullable(),
  name_rva: uint.nullable(),
  attributes: uint,
  import_address_table_rva: uint.nullable(),
  import_name_table_rva: uint.nullable(),
  bound_import_rva: uint.nullable(),
  unload_information_table_rva: uint.nullable(),
  module_handle_rva: uint.nullable(),
  time_date_stamp: uint,
  location: range,
  functions: z.array(peImportFunctionSchema),
});

const directorySchema = z
  .strictObject({
    rva: uint,
    size: uint,
    locations: z.array(range),
  })
  .nullable();

const peImportIssueSchema = z.strictObject({
  code: z.enum([
    "malformed_entry",
    "descriptor_unreadable",
    "name_unreadable",
    "thunk_unreadable",
    "unsupported_form",
  ]),
  location: z.string().min(1).nullable(),
  message: z.string().min(1),
});

const coverageSchema = z.strictObject({
  status: knownCoverageStatusSchema,
  reason: z.string().min(1).nullable(),
  examined_dlls: uint,
  imports: uint,
  delay_imports: uint,
});

const imphashSchema = z.strictObject({
  algorithm: z.literal("pefile"),
  md5: md5Schema.nullable(),
  reason: z.string().min(1).nullable(),
});

export const peImportsSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  bits: z.union([z.literal(32), z.literal(64)]),
  architecture: z.string().min(1),
  image_base: peImageBaseSchema,
  import_directory: directorySchema,
  delay_import_directory: directorySchema,
  imports: z.array(peImportDllSchema),
  delay_imports: z.array(peDelayImportDllSchema),
  imphash: imphashSchema,
  coverage: coverageSchema,
  issues: z.array(peImportIssueSchema),
  header_anomalies: peHeaderAnomaliesSchema.optional(),
  limitations: z.array(z.string().min(1)),
});
export type PeImports = z.infer<typeof peImportsSchema>;
export type PeImportDll = z.infer<typeof peImportDllSchema>;
export type PeDelayImportDll = z.infer<typeof peDelayImportDllSchema>;
export type PeImportFunction = z.infer<typeof peImportFunctionSchema>;
export type PeImportIssue = z.infer<typeof peImportIssueSchema>;
