import { z } from "zod";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { knownCoverageStatusSchema } from "../coverage.js";

const uint = z.number().int().min(0).max(0xffffffff);
const hexSchema = z.string().regex(/^0x[0-9a-f]+$/u);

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

export const peImportTargetSchema = z.strictObject({
  kind: z.literal("import"),
  iat_rva: hexSchema,
  module: z.string().min(1).nullable(),
  name: z.string().min(1).nullable(),
  ordinal: z.number().int().min(0).max(0xffff).nullable(),
});
export type PeImportTarget = z.infer<typeof peImportTargetSchema>;

const baseSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("root") }),
  z.strictObject({
    kind: z.literal("record"),
    record_rva: hexSchema,
    name: z.string().min(1),
  }),
  peImportTargetSchema,
  z.strictObject({ kind: z.literal("unknown"), rva: hexSchema }),
]);
export type MfcBaseClass = z.infer<typeof baseSchema>;

const serializeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("code"), rva: hexSchema }),
  peImportTargetSchema,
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
  source: z.literal("mfc"),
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
    kind: z.enum(["mfc", "mfc-serializable"]),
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
