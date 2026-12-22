import { z } from "zod";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { peVaSchema } from "./peAddressSpace.js";

const uint = z.number().int().min(0).max(0xffffffff);
const kindSchema = z.enum(["all", "serializable"]);

const MFC_RUNTIME_CLASS_BUDGETS = {
  max_file_bytes: {
    minimum: 64,
    maximum: 536_870_912,
    default_value: 67_108_864,
    unit: "bytes",
  },
  max_records: {
    minimum: 1,
    maximum: 1_048_576,
    default_value: 65_536,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;

export const mfcRuntimeClassBudgetLimit = parameterBudgetLimitFor(
  MFC_RUNTIME_CLASS_BUDGETS,
);

export const MFC_RUNTIME_CLASS_LIMITATIONS = {
  scope:
    "Records are recognized by the CRuntimeClass layout and their base links, not by symbols. A packed image can hide them, a class name that is not an ASCII identifier is not recognized, and no vftable or Serialize function is linked.",
  unresolved:
    "Unresolved records look like CRuntimeClass, but no decoded base link proves them. They are counted, not listed: they can be other data, or real classes, for example in an unoptimized build.",
} as const;

export const inspectMfcRuntimeClassesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an x86 or x64 PE image",
  ),
  max_file_bytes: parameterBudgetSchema(
    MFC_RUNTIME_CLASS_BUDGETS.max_file_bytes,
  ).describe(
    "Maximum image size, and maximum section bytes scanned, in bytes (default 64 MiB); a larger image fails without partial success",
  ),
  max_records: parameterBudgetSchema(
    MFC_RUNTIME_CLASS_BUDGETS.max_records,
  ).describe(
    "Maximum records that look like CRuntimeClass (default 65536); more fail without partial success",
  ),
  kind: kindSchema
    .default("all")
    .describe(
      "Return every class or only serializable ones; counts always cover every class",
    ),
  offset: uint
    .default(0)
    .describe("Zero-based index into the selected classes, in address order"),
  limit: z
    .number()
    .int()
    .min(0)
    .max(4096)
    .default(64)
    .describe("Maximum classes to return in this page; 0 returns counts only"),
});
export type InspectMfcRuntimeClassesInput = z.infer<
  typeof inspectMfcRuntimeClassesInputSchema
>;

const mfcRuntimeClassSchema = z.strictObject({
  address: peVaSchema,
  file_offset: uint,
  name: z.string().min(1),
  name_address: peVaSchema,
  object_size: uint,
  schema: z
    .strictObject({
      number: z.number().int().min(0).max(0xffff),
      versionable: z.boolean(),
    })
    .nullable(),
  create_object: peVaSchema.nullable(),
  base: z
    .discriminatedUnion("link", [
      z.strictObject({
        link: z.enum(["direct", "getter"]),
        name: z.string().min(1),
        address: peVaSchema,
      }),
      z.strictObject({
        link: z.literal("import"),
        name: z.string().min(1).nullable(),
        dll: z.string().min(1),
        symbol: z.string().min(1).nullable(),
        ordinal: uint.nullable(),
      }),
    ])
    .nullable(),
});
export type MfcRuntimeClass = z.infer<typeof mfcRuntimeClassSchema>;

export const mfcRuntimeClassesSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  image_base: peVaSchema,
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    classes: uint,
    serializable_classes: uint,
    unresolved_records: uint,
  }),
  page: z.strictObject({
    kind: kindSchema,
    offset: uint,
    limit: uint,
    returned: uint,
    total: uint,
    next_offset: uint.nullable(),
  }),
  classes: z.array(mfcRuntimeClassSchema),
  limitations: z.array(z.string().min(1)),
});
export type MfcRuntimeClasses = z.infer<typeof mfcRuntimeClassesSchema>;
