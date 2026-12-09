import { z } from "zod";
import { localPathStringSchema } from "../localPath.js";
import { digestSchema } from "../digests.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { jsonValueSchema } from "../jsonValue.js";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const decimal = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);
/**
 * Model reads report known coverage: header, metadata and tensor progress and
 * the range and storage checks are derived from what was read, so they never
 * report `unknown`.
 */

export const modelSourceSchema = z.strictObject({
  path: localPathStringSchema,
  file_size: count,
  header_sha256: digestSchema,
  header_length: count,
  sha256: digestSchema.nullable(),
  bytes_read: count,
  read_scope: z.enum(["header", "full-file"]),
});

const location = {
  source_offset: count,
  source_length: count,
  json_pointer: z.string().nullable(),
};

/** Arrays retain declared types/counts and bounded observations, never an implicit full vocabulary. */
export const modelMetadataSchema = z.strictObject({
  index: count,
  key: z.string(),
  type: z.string(),
  value: jsonValueSchema,
  element_type: z.string().nullable(),
  element_count: count.nullable(),
  preview_complete: z.boolean(),
  ...location,
});

export const modelTensorSchema = z.strictObject({
  index: count,
  name: z.string(),
  type: z.string(),
  type_id: count.nullable(),
  shape: z.array(decimal),
  /** Null only for PyTorch tensors whose element size is unknown. */
  data_offset: count.nullable(),
  /** Null where storage bytes have no plain file position, such as ZIP records. */
  file_offset: count.nullable(),
  byte_length: count.nullable(),
  parameter_count: decimal,
  byte_length_state: z.enum(["derived", "declared", "unknown"]),
  storage_validation: z.enum(["consistent", "unknown"]),
  ...location,
});

export const modelFormatSchema = z.enum([
  "gguf",
  "safetensors",
  "pytorch-zip",
  "pytorch-legacy",
  "pickle",
]);

const pickleStreamSchema = z.strictObject({
  index: count,
  role: z.enum(["data", "magic", "protocol", "sys-info", "storage-keys"]),
  /** Archive record holding the stream; null when it is read from the file itself. */
  member: z.string().nullable(),
  /** File offset of the stream's first byte; null inside an archive record. */
  file_offset: count.nullable(),
  length: count,
  protocol: count.nullable(),
  opcode_count: count,
  persistent_ids: count,
  /** Values left on the stack after STOP, which an unpickler ignores. */
  trailing_values: count,
});

/** Every import or call the stream states; nothing was imported or called. */
export const pickleReferenceSchema = z.strictObject({
  index: count,
  stream: count,
  /** File offset, or the offset inside the stream's archive record. */
  offset: count,
  opcode: z.string(),
  /** `module.name`; null when the stream does not state it. */
  name: z.string().nullable(),
  /**
   * The copyreg extension code that states the callable instead of a name, on
   * an EXT opcode and on calls and BUILD that use its result. Absent otherwise,
   * including in Evidence recorded before extension codes were reported.
   */
  extension_code: count.exactOptional(),
  allow_listed: z.boolean(),
});

export const pickleSchema = z.strictObject({
  streams: z.array(pickleStreamSchema),
  opcodes: z.array(z.strictObject({ opcode: z.string(), code: count, count })),
  references: z.array(pickleReferenceSchema),
  callables: z.array(
    z.strictObject({
      name: z.string().nullable(),
      /** Set when the references state their callable by this extension code. */
      extension_code: count.exactOptional(),
      allow_listed: z.boolean(),
      references: count,
      first_stream: count,
      first_offset: count,
    }),
  ),
});

export const pytorchStorageSchema = z.strictObject({
  index: count,
  key: z.string(),
  storage_type: z.string().nullable(),
  dtype: z.string().nullable(),
  location: z.string().nullable(),
  element_count: decimal.nullable(),
  byte_length: count.nullable(),
  /** ZIP record that holds the storage bytes. */
  record: z.string().nullable(),
  record_bytes: count.nullable(),
  /** File offset of legacy storage bytes after their element-count field. */
  file_offset: count.nullable(),
  validation: z.enum(["consistent", "unknown"]),
});

export const pytorchSchema = z.strictObject({
  layout: z.enum(["zip", "legacy"]),
  archive_prefix: z.string().nullable(),
  records: z.array(
    z.strictObject({
      name: z.string(),
      role: z.enum([
        "data-pickle",
        "version",
        "byteorder",
        "serialization-id",
        "format-version",
        "storage-alignment",
        "storage",
        "other",
      ]),
      bytes: count.nullable(),
      value: z.string().nullable(),
    }),
  ),
  storages: z.array(pytorchStorageSchema),
});

export const modelArtifactObjectSchema = z.strictObject({
  artifact: modelSourceSchema,
  format: modelFormatSchema,
  version: count.nullable(),
  /** Null when the file does not declare its storage byte order. */
  byte_order: z.enum(["little", "big"]).nullable(),
  alignment: count.nullable(),
  /** Null where tensor bytes have no single file position. */
  tensor_data_offset: count.nullable(),
  metadata: z.array(modelMetadataSchema),
  tensors: z.array(modelTensorSchema),
  totals: z.strictObject({
    confidence: z.literal("derived"),
    parameter_count: decimal,
    tensor_bytes: count.nullable(),
    by_type: z.array(
      z.strictObject({
        type: z.string(),
        tensors: count,
        parameter_count: decimal,
        bytes: count.nullable(),
      }),
    ),
  }),
  coverage: z.strictObject({
    header: z.literal("complete"),
    tensor_data: z.literal("not-interpreted"),
    array_values: knownCoverageStatusSchema,
    tensor_ranges: knownCoverageStatusSchema,
    storage_sizes: knownCoverageStatusSchema,
  }),
  pickle: pickleSchema.optional(),
  pytorch: pytorchSchema.optional(),
  limitations: z.array(z.string()),
});

/** Facts proven before an interrupted model read reached final file identity checks. */
export const modelArtifactPartialTensorSchema = modelTensorSchema.extend({
  // Partial tensors are GGUF directory rows, which always declare a data offset.
  data_offset: modelTensorSchema.shape.data_offset.unwrap(),
  file_offset: modelTensorSchema.shape.file_offset.nullable(),
  storage_validation: z.enum([
    ...modelTensorSchema.shape.storage_validation.options,
    "not-established",
  ]),
});

export const modelArtifactPartialSchema = z.strictObject({
  kind: z.literal("model-artifact-partial"),
  artifact: z.strictObject({
    path: localPathStringSchema,
    observed_file_size: count,
    header_sha256: z.null(),
    sha256: z.null(),
    file_identity: z.literal("unverified"),
  }),
  format: modelFormatSchema,
  version: count.nullable(),
  byte_order: z.enum(["little", "big"]).nullable(),
  alignment: count.nullable(),
  declared_metadata_count: count.nullable(),
  declared_tensor_count: count.nullable(),
  metadata: z.array(modelMetadataSchema),
  tensor_declarations: z.array(modelArtifactPartialTensorSchema),
  tensors: z.array(modelTensorSchema),
  pickle: pickleSchema.optional(),
  pytorch: pytorchSchema.optional(),
  coverage: z.strictObject({
    header: knownCoverageStatusSchema,
    metadata: z.enum(["not-started", ...knownCoverageStatusSchema.options]),
    tensors: z.enum(["not-started", ...knownCoverageStatusSchema.options]),
  }),
  limitations: z.array(z.string()),
});

/** Lookup indexes are safe only after positional identities and uniqueness are proven. */
export const modelArtifactSchema = modelArtifactObjectSchema.superRefine(
  (report, context) => {
    const collections = [
      { name: "metadata", rows: report.metadata, identity: "key" },
      { name: "tensors", rows: report.tensors, identity: "name" },
      { name: "totals.by_type", rows: report.totals.by_type, identity: "type" },
    ] as const;
    for (const { name, rows, identity } of collections) {
      const seen = new Set<string>();
      const prefix = name.split(".");
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        if ("index" in row && row.index !== index) {
          context.addIssue({
            code: "custom",
            path: [...prefix, index, "index"],
            message: "Model row index must equal its source position",
          });
          return;
        }
        const value =
          identity === "key" && "key" in row
            ? row.key
            : identity === "name" && "name" in row
              ? row.name
              : row.type;
        if (seen.has(value)) {
          context.addIssue({
            code: "custom",
            path: [...prefix, index, identity],
            message: "Model collection identities must be unique",
          });
          return;
        }
        seen.add(value);
      }
    }
  },
);

export type ModelArtifact = z.infer<typeof modelArtifactSchema>;
export type ModelTensor = z.infer<typeof modelTensorSchema>;
/** GGUF and safetensors rows always state both offsets. */
export type LocatedModelTensor = ModelTensor & {
  data_offset: number;
  file_offset: number;
};
export type ModelMetadata = z.infer<typeof modelMetadataSchema>;
export type ModelArtifactPartial = z.infer<typeof modelArtifactPartialSchema>;
export type PickleFacts = z.infer<typeof pickleSchema>;
export type PytorchFacts = z.infer<typeof pytorchSchema>;
export type ModelArtifactPartialTensor = z.infer<
  typeof modelArtifactPartialTensorSchema
>;
export interface ModelArtifactInput {
  readonly path: string;
  readonly hash: "header" | "full";
  readonly max_pickle_opcodes?: number | undefined;
  readonly max_pickle_memo_entries?: number | undefined;
}
