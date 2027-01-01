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
import { mfcClassesSchema, peImportTargetSchema } from "./mfcClasses.js";

const uint = z.number().int().min(0).max(0xffffffff);
const int = z.number().int().min(-0x80000000).max(0x7fffffff);
const hexSchema = z.string().regex(/^0x[0-9a-f]+$/u);

export const MAX_INSPECT_CPP_FILE_BYTES = 536870912;
export const MAX_INSPECT_CPP_PAGE = 1024;

export const CPP_RECORD_BUDGET = {
  minimum: 1,
  maximum: 4_194_304,
  default_value: 262_144,
  unit: "count",
} as const satisfies ParameterBudget;

export const cppRecordLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit("max_records", CPP_RECORD_BUDGET, effectiveValue);

export const CPP_CLASS_LIMITATIONS = {
  scope:
    "Classes are found from MSVC RTTI in initialized data and nothing is executed. A class without virtual functions, or compiled without RTTI, is listed only when another record names it.",
  elf_scope:
    "Classes are found from Itanium C++ ABI type information in the mapped file data and nothing is executed. A class compiled without RTTI, or that is never thrown or used through RTTI and has no virtual functions, is not listed.",
  elf_none:
    "No C++ type information was found. The program may not use C++, may be built without RTTI, or may be packed.",
  elf_slots:
    "A vftable has no stored length. Its slots end at the first value that is not a function, so a function pointer placed directly after it can add a slot, and empty slots at its end are not counted. Tables used only during construction are listed like any other.",
  elf_possible_slots:
    "At least one vftable is followed by empty slots and then more functions. They can belong to it, because an abstract class has empty slots, or to other data after it. possible_slots lists them.",
  elf_relocations:
    "Some relocations of this file could not be read, so classes, bases or slots can be missing.",
  none: "No MSVC RTTI class was found. The program may be built without RTTI or with another compiler, or may be packed. For an MFC program, try kind mfc.",
  slots:
    "A vftable has no stored length. Its slots end at the first value that is not a code address, so a function pointer placed directly after it, such as an MFC message map, can add a slot.",
  fixed:
    "This image has no usable base relocations to tell addresses from other data, so text or numbers after a vftable can be read as extra slots.",
  names:
    "At least one name could not be decoded, such as a class local to a function. Its name is the encoded type_name.",
  encoding:
    "At least one class name is not UTF-8. Each of its bytes is shown as one Latin-1 character, so the text can look wrong.",
  hierarchy:
    "At least one class hierarchy record could not be read, so the bases of its class are unknown.",
  overlap:
    "Some sections of this image overlap. Records in the shared address ranges were not read, so classes can be missing.",
  imports:
    "The import table entry of at least one virtual function could not be read, so its module and name are unknown.",
} as const;

export const inspectCppClassesInputSchema = z
  .strictObject({
    path: absoluteLocalPathStringSchema.describe(
      "Absolute filesystem path to a Windows PE (x86, x64, ARM64) or ELF program or library, such as an Android .so",
    ),
    max_file_bytes: z
      .number()
      .int()
      .min(64)
      .max(MAX_INSPECT_CPP_FILE_BYTES)
      .default(67108864)
      .describe(
        "Maximum bytes read from headers, code, data and imports (default 64 MiB); the hashing pass is not counted",
      ),
    max_records: parameterBudgetSchema(CPP_RECORD_BUDGET).describe(
      "Maximum class, base, vftable, slot and imported pointer records to examine; more fails without partial success",
    ),
    kind: z
      .enum(["rtti", "mfc", "mfc-serializable"])
      .default("rtti")
      .describe(
        "rtti: classes with RTTI. mfc (PE): MFC CRuntimeClass records, present without RTTI. mfc-serializable: only those with a schema number",
      ),
    name: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe("Return only classes whose name contains this text"),
    function_address: z
      .string()
      .regex(/^0[xX][0-9a-fA-F]{1,16}$/u)
      .optional()
      .describe(
        "rtti: return only classes whose vftables reach the function at this RVA, or virtual address in ELF",
      ),
    slots: z
      .boolean()
      .default(false)
      .describe("rtti: list the function address of every vftable slot"),
    offset: uint
      .default(0)
      .describe("Zero-based index into the selected classes"),
    limit: z
      .number()
      .int()
      .min(0)
      .max(MAX_INSPECT_CPP_PAGE)
      .default(32)
      .describe("Maximum classes in this page; 0 returns counts only"),
  })
  .superRefine(({ kind, function_address: address, slots }, context) => {
    if (kind === "rtti") return;
    for (const [field, given] of [
      ["function_address", address !== undefined],
      ["slots", slots],
    ] as const)
      if (given)
        context.addIssue({
          code: "custom",
          path: [field],
          message: `${field} needs kind rtti; MFC records list the Serialize function only`,
        });
  });
export type InspectCppClassesInput = z.infer<
  typeof inspectCppClassesInputSchema
>;

const baseSchema = z.strictObject({
  index: uint,
  name: z.string().min(1),
  depth: z.number().int().min(1),
  offset: int,
  virtual: z
    .strictObject({ vbtable_pointer_offset: int, vbtable_offset: int })
    .nullable(),
  accessible: z.boolean(),
});

const vftableSchema = z.strictObject({
  rva: hexSchema,
  locator_rva: hexSchema,
  object_offset: uint,
  constructor_displacement: uint,
  slot_count: uint.min(1),
  slots: z.array(hexSchema).optional(),
  imported_slots: z
    .array(peImportTargetSchema.extend({ slot: uint }))
    .optional(),
});
export type CppVftable = z.infer<typeof vftableSchema>;

const cppClassSchema = z.strictObject({
  index: uint,
  tag: z.enum(["class", "struct", "union"]),
  name: z.string().min(1),
  type_name: z.string().min(1),
  type_descriptor_rva: hexSchema,
  hierarchy: z.enum(["read", "not-found", "unreadable"]),
  bases: z.array(baseSchema),
  vftables: z.array(vftableSchema),
});
export type CppClass = z.infer<typeof cppClassSchema>;

const rttiCoverageSchema = z.strictObject({
  status: knownCoverageStatusSchema,
  total_classes: uint,
  classes_with_vftable: uint,
  unknown_hierarchies: uint,
  vftables: uint,
});
const rttiPageSchema = z.strictObject({
  kind: z.literal("rtti"),
  offset: uint,
  limit: uint,
  returned: uint,
  total: uint,
  next_offset: uint.nullable(),
});

const rttiClassesSchema = z.strictObject({
  source: z.literal("msvc-rtti"),
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  image_base: hexSchema,
  address_space: z.literal("rva"),
  coverage: rttiCoverageSchema,
  page: rttiPageSchema,
  classes: z.array(cppClassSchema),
  limitations: z.array(z.string().min(1)),
});
export type RttiClasses = z.infer<typeof rttiClassesSchema>;

const itaniumClassSchema = z.strictObject({
  index: uint,
  name: z.string().min(1),
  type_name: z.string().min(1),
  type_info_address: hexSchema,
  hierarchy: z.enum(["read", "unreadable"]),
  bases: z.array(
    z.strictObject({
      index: uint.nullable(),
      name: z.string().min(1),
      offset: z.number().int().nullable(),
      virtual: z.strictObject({ vftable_offset: z.number().int() }).nullable(),
      accessible: z.boolean(),
    }),
  ),
  vftables: z.array(
    z.strictObject({
      address: hexSchema,
      object_offset: uint,
      slot_count: uint.min(1),
      slots: z.array(hexSchema.nullable()).optional(),
      possible_slots: z
        .strictObject({
          first: uint,
          count: uint.min(1),
          slots: z.array(hexSchema.nullable()).optional(),
        })
        .optional(),
      imported_slots: z
        .array(z.strictObject({ slot: uint, symbol: z.string().min(1) }))
        .optional(),
    }),
  ),
});
export type ItaniumClass = z.infer<typeof itaniumClassSchema>;

const itaniumClassesSchema = z.strictObject({
  source: z.literal("itanium-rtti"),
  artifact: artifactReportSourceSchema(uint),
  format: z.literal("elf"),
  bits: z.union([z.literal(32), z.literal(64)]),
  byte_order: z.enum(["little", "big"]),
  machine: uint,
  address_space: z.literal("virtual"),
  coverage: rttiCoverageSchema,
  page: rttiPageSchema,
  classes: z.array(itaniumClassSchema),
  limitations: z.array(z.string().min(1)),
});
export type ItaniumClasses = z.infer<typeof itaniumClassesSchema>;

export const cppClassesSchema = z.discriminatedUnion("source", [
  rttiClassesSchema,
  itaniumClassesSchema,
  mfcClassesSchema,
]);
export type CppClasses = z.infer<typeof cppClassesSchema>;
