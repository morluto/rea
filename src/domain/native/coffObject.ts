import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { DEFAULT_STATIC_READ_BYTES } from "../artifactReadBudget.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const uint16 = z.number().int().min(0).max(0xffff);
const uint8 = z.number().int().min(0).max(0xff);

export const COFF_OBJECT_FILE_CEILING_BYTES = 0xffffffff;
export const MAX_INSPECT_COFF_OBJECT_READ_BYTES = 536870912;
export const MAX_INSPECT_COFF_OBJECT_PAGE = 4096;

export const COFF_NAME_TEXT_BUDGET = {
  minimum: 1,
  maximum: 268_435_456,
  default_value: 16_777_216,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const coffNameTextLimit = (
  effectiveValue: number,
  requiredValue?: number | bigint,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_text_bytes",
    COFF_NAME_TEXT_BUDGET,
    effectiveValue,
    requiredValue,
  );

export const COFF_OBJECT_LIMITATIONS = {
  notRead:
    "Line-number tables, section raw data, debug records and the optional header are located but not decoded.",
  noSymbols: "The object has no symbol table, so it names no symbols.",
  noStrings:
    "The object has no string table, so long section and symbol names are not resolved.",
} as const;

export const inspectCoffObjectInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a Windows COFF object file (.obj)",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_COFF_OBJECT_READ_BYTES)
    .default(DEFAULT_STATIC_READ_BYTES)
    .describe(
      "Maximum bytes this reader reads: headers, the symbol table and the relocations it decodes (default 64 MiB). A file may be larger; its one hashing pass is not counted",
    ),
  max_text_bytes: parameterBudgetSchema(COFF_NAME_TEXT_BUDGET).describe(
    "Maximum section and symbol name bytes decoded for one returned page (default 16 MiB)",
  ),
  view: z
    .enum(["sections", "symbols", "relocations"])
    .default("sections")
    .describe(
      "List the sections, the symbols or the relocations of every section; counts always cover all three",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .max(0xffffffff)
    .default(0)
    .describe("Zero-based index into the selected list"),
  limit: z
    .number()
    .int()
    .min(0)
    .max(MAX_INSPECT_COFF_OBJECT_PAGE)
    .default(64)
    .describe("Maximum rows to return in this page; 0 returns counts only"),
});
export type InspectCoffObjectInput = z.infer<
  typeof inspectCoffObjectInputSchema
>;

const storedNameSchema = z.union([
  z.strictObject({ text: z.string() }),
  z.strictObject({
    text: z.null(),
    bytes_hex: z.string().regex(/^(?:[0-9a-f]{2})+$/u),
  }),
]);
export type CoffStoredName = z.infer<typeof storedNameSchema>;

const comdatSchema = z.strictObject({
  selection: uint8,
  selection_name: z.string().nullable(),
  associated_section: uint16.nullable(),
  checksum: uint,
});

const sectionSchema = z.strictObject({
  index: z.number().int().min(1).max(0xffff),
  name: storedNameSchema,
  size_of_raw_data: uint,
  raw_data_offset: uint,
  relocation_offset: uint,
  relocation_count: uint,
  line_number_offset: uint,
  line_number_count: uint16,
  characteristics: uint,
  flags: z.array(z.string()),
  alignment: z.number().int().min(1).max(8192).nullable(),
  comdat: comdatSchema.nullable(),
});
export type CoffSection = z.infer<typeof sectionSchema>;

const auxSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("section_definition"),
    length: uint,
    relocation_count: uint16,
    line_number_count: uint16,
    checksum: uint,
    number: uint16,
    selection: uint8,
    selection_name: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal("function_definition"),
    tag_index: uint,
    total_size: uint,
    line_number_offset: uint,
    next_function_index: uint,
  }),
  z.strictObject({
    kind: z.literal("weak_external"),
    tag_index: uint,
    characteristics: uint,
    characteristics_name: z.string().nullable(),
  }),
  z.strictObject({ kind: z.literal("file"), name: storedNameSchema }),
  z.strictObject({
    kind: z.literal("raw"),
    bytes_hex: z.string().regex(/^(?:[0-9a-f]{2})+$/u),
  }),
]);
export type CoffAux = z.infer<typeof auxSchema>;

const symbolSchema = z.strictObject({
  index: uint,
  name: storedNameSchema,
  value: uint,
  section_number: z.number().int().min(-2).max(0xffff),
  storage_class: uint8,
  storage_class_name: z.string().nullable(),
  base_type: uint8,
  derived_type: uint8,
  is_function: z.boolean(),
  aux_count: uint8,
  aux: z.array(auxSchema),
});
export type CoffSymbol = z.infer<typeof symbolSchema>;

const relocationSchema = z.strictObject({
  section_index: z.number().int().min(1).max(0xffff),
  ordinal: uint,
  address: uint,
  symbol_index: uint,
  type: uint16,
  type_name: z.string().nullable(),
});
export type CoffRelocation = z.infer<typeof relocationSchema>;

export const coffObjectSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.literal("coff-object"),
  header: z.strictObject({
    machine: z.strictObject({
      value: uint16,
      name: z.string().nullable(),
    }),
    section_count: uint16,
    timestamp: uint,
    symbol_table_offset: uint,
    symbol_count: uint,
    optional_header_bytes: uint16,
    characteristics: uint16,
    characteristic_flags: z.array(z.string()),
    string_table_bytes: uint.nullable(),
  }),
  coverage: z.strictObject({
    sections: z.strictObject({
      status: knownCoverageStatusSchema,
      total: uint,
    }),
    symbols: z.strictObject({
      status: knownCoverageStatusSchema,
      total: uint,
      slots: uint,
    }),
    relocations: z.strictObject({
      status: knownCoverageStatusSchema,
      total: uint,
    }),
  }),
  page: z.strictObject({
    view: z.enum(["sections", "symbols", "relocations"]),
    offset: uint,
    limit: uint,
    returned: uint,
    total: uint,
    next_offset: uint.nullable(),
  }),
  sections: z.array(sectionSchema),
  symbols: z.array(symbolSchema),
  relocations: z.array(relocationSchema),
  limitations: z.array(z.string().min(1)),
});
export type CoffObject = z.infer<typeof coffObjectSchema>;
