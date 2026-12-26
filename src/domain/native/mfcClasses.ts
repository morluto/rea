import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const hexSchema = z.string().regex(/^0x[0-9a-f]+$/u);

export const MAX_INSPECT_MFC_FILE_BYTES = 536870912;
export const MAX_INSPECT_MFC_PAGE = 1024;

export const MFC_RECORD_BUDGET = {
  minimum: 1,
  maximum: 4_194_304,
  default_value: 262_144,
  unit: "count",
} as const satisfies ParameterBudget;

export const mfcRecordLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit("max_records", MFC_RECORD_BUDGET, effectiveValue);

export const MFC_CLASS_LIMITATIONS = {
  overlap:
    "Some sections of this image overlap. Records and functions in the shared address ranges were not read, so classes can be missing.",
  scope:
    "Records are found by their layout in initialized data and nothing is executed. A class is listed when its base chain reaches CObject or an imported base, or when a function in a vftable returns its record.",
  none: "No MFC runtime class record was found. The program may not use MFC, may be packed, or may use only MFC classes that live in the MFC DLL.",
  ordinal:
    "At least one base class or Serialize function is imported by ordinal only, so its name is unknown.",
  imports:
    "The import table entry of at least one imported base class or Serialize function could not be read, so its module and name are unknown.",
  chain:
    "At least one class has a base that could not be resolved to another record or an import.",
} as const;

export const inspectMfcClassesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an x86, x64 or ARM64 PE image",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_MFC_FILE_BYTES)
    .default(67108864)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, code and data sections and the import table (default 64 MiB). The one hashing pass is not counted",
    ),
  max_records: parameterBudgetSchema(MFC_RECORD_BUDGET).describe(
    "Maximum possible class records plus vftables to examine; more fails without partial success",
  ),
  kind: z
    .enum(["all", "serializable"])
    .default("all")
    .describe(
      "Return every class, or only classes with a schema number (DECLARE_SERIAL); counts always cover every class",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .max(0xffffffff)
    .default(0)
    .describe("Zero-based index into the selected classes"),
  limit: z
    .number()
    .int()
    .min(0)
    .max(MAX_INSPECT_MFC_PAGE)
    .default(32)
    .describe("Maximum classes to return in this page; 0 returns counts only"),
});
export type InspectMfcClassesInput = z.infer<
  typeof inspectMfcClassesInputSchema
>;

const importSchema = z.strictObject({
  kind: z.literal("import"),
  iat_rva: hexSchema,
  module: z.string().min(1).nullable(),
  name: z.string().min(1).nullable(),
  ordinal: z.number().int().min(0).max(0xffff).nullable(),
});
export type MfcImportTarget = z.infer<typeof importSchema>;

const baseSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("root") }),
  z.strictObject({
    kind: z.literal("record"),
    record_rva: hexSchema,
    name: z.string().min(1),
  }),
  importSchema,
  z.strictObject({ kind: z.literal("unknown"), rva: hexSchema }),
]);
export type MfcBaseClass = z.infer<typeof baseSchema>;

const serializeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("code"), rva: hexSchema }),
  importSchema,
  z.strictObject({ kind: z.literal("unknown") }),
]);
export type MfcSerializeTarget = z.infer<typeof serializeSchema>;

const vftableSchema = z.strictObject({
  rva: hexSchema,
  get_runtime_class_rva: hexSchema,
  rtti_type: z.string().min(1).nullable(),
  serialize: serializeSchema,
});
export type MfcVftable = z.infer<typeof vftableSchema>;

export const mfcClassSchema = z.strictObject({
  index: uint,
  name: z.string().min(1),
  record_rva: hexSchema,
  record_file_offset: uint,
  name_rva: hexSchema,
  object_size: uint,
  schema: z
    .strictObject({
      number: z.number().int().min(0).max(0xffff),
      versionable: z.boolean(),
    })
    .nullable(),
  create_object_rva: hexSchema.nullable(),
  base: baseSchema,
  vftable_link: z.enum(["exact", "single", "ambiguous", "other-types", "none"]),
  serialize_shared_by: uint.nullable(),
  vftables: z.array(vftableSchema),
});
export type MfcClass = z.infer<typeof mfcClassSchema>;

export const mfcClassesSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  image_base: hexSchema,
  address_space: z.literal("rva"),
  base_links: z.enum(["direct", "getter", "mixed"]).nullable(),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    total_classes: uint,
    serializable_classes: uint,
    unresolved_bases: uint,
    classes_without_vftable: uint,
    ambiguous_vftables: uint,
  }),
  page: z.strictObject({
    kind: z.enum(["all", "serializable"]),
    offset: uint,
    limit: uint,
    returned: uint,
    total: uint,
    next_offset: uint.nullable(),
  }),
  classes: z.array(mfcClassSchema),
  limitations: z.array(z.string().min(1)),
});
export type MfcClasses = z.infer<typeof mfcClassesSchema>;
