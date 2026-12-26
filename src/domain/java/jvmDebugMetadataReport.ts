import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { jvmClassMetadataSchema } from "../formatMetadata/jvmClassMetadata.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { jarSingleClassSelectionSchema } from "./jarClassSelection.js";

export const JVM_DEBUG_METADATA_OPERATION = "inspect_jvm_debug_metadata";
export const JVM_DEBUG_METADATA_PROVIDER = {
  id: "rea-jvm-debug-metadata",
  name: "REA JVM debug metadata reader",
  version: "1",
} as const;

const count = z.int().nonnegative();
export const inspectJvmDebugMetadataInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema,
  jar_class: jarSingleClassSelectionSchema
    .exactOptional()
    .describe(
      "Select one effective member by its exact internal name and explicit Java release. Omit for a loose class file.",
    ),
  method_name: z
    .string()
    .min(1)
    .exactOptional()
    .describe("Exact JVM method name"),
  descriptor: z
    .string()
    .min(1)
    .exactOptional()
    .describe("Exact JVM method descriptor"),
  method_offset: count
    .default(0)
    .describe("Zero-based offset within matching methods"),
  method_limit: z.int().min(1).max(256).default(16),
  row_offset: count
    .default(0)
    .describe("Zero-based offset within each selected method's debug tables"),
  row_limit: z.int().min(1).max(1024).default(128),
  extension_offset: count
    .default(0)
    .describe("Byte offset within the opaque SourceDebugExtension payload"),
  extension_limit: z.int().min(1).max(65536).default(256),
});

const presence = z.enum(["absent", "present", "malformed", "unread"]);
const scope = z.enum([
  "aligned",
  "in-code",
  "misaligned",
  "out-of-range",
  "unknown",
]);
const table = <Row extends z.ZodType>(row: Row) =>
  z.strictObject({
    presence,
    declared_count: count,
    row_offset: count,
    next_row_offset: count.nullable(),
    report_budget_exhausted: z.boolean(),
    coverage: knownCoverageStatusSchema,
    rows: z.array(row),
  });
const line = z.strictObject({
  start_pc: count,
  line_number: count,
  out_of_range: z.boolean(),
});
const local = z.strictObject({
  start_pc: count,
  length: count,
  name_index: count,
  name: z.string().nullable(),
  slot: count,
  scope,
});
const method = z.strictObject({
  index: count,
  byte_offset: count,
  byte_length: count,
  access_flags: count,
  name_index: count,
  descriptor_index: count,
  name: z.string().nullable(),
  descriptor: z.string().nullable(),
  state: z.enum([
    "present",
    "partial",
    "stripped",
    "malformed",
    "not-applicable",
  ]),
  has_code: z.boolean(),
  code_byte_offset: count.nullable(),
  code_byte_length: count.nullable(),
  max_locals: count.nullable(),
  line_number_table: table(line),
  local_variable_table: table(
    local.extend({
      descriptor_index: count,
      descriptor: z.string().nullable(),
    }),
  ),
  local_variable_type_table: table(
    local.extend({
      signature_index: count,
      signature: z.string().nullable(),
    }),
  ),
  ambiguous_line_pcs: z.array(count),
  reused_slots: z.array(count),
});

export const jvmDebugMetadataReportSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: count,
  }),
  selected_entry: z
    .strictObject({
      stored_path: z.string().min(1),
      release: count,
      sha256: digestSchema,
      bytes: count,
    })
    .nullable(),
  class: jvmClassMetadataSchema,
  source_file: z.strictObject({ presence, name: z.string().nullable() }),
  source_debug_extension: z.strictObject({
    presence,
    byte_offset: count.nullable(),
    byte_length: count.nullable(),
    sha256: digestSchema.nullable(),
    range: z
      .strictObject({
        offset: count,
        bytes_hex: z.string().regex(/^(?:[a-f0-9]{2})*$/u),
        next_offset: count.nullable(),
      })
      .nullable(),
  }),
  methods: z.array(method),
  coverage: z.strictObject({
    unreadable_class_attributes: count,
    class_methods: count,
    matching_methods: count,
    unresolved_methods: count,
    method_offset: count,
    next_method_offset: count.nullable(),
  }),
  runtime_execution: z.literal("not-performed"),
  limitations: z.array(z.string()),
});
