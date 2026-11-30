import { z } from "zod";
import { localPathStringSchema } from "../localPath.js";
import { digestSchema } from "../digests.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { jsonValueSchema } from "../jsonValue.js";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const decimal = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);
const modelArtifactProgressCoverageSchema = z.union([
  z.literal("not-started"),
  knownCoverageStatusSchema,
]);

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

/** A symbolic dimension is distinct from an integer or an unresolved value. */
export const modelDimensionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("value"), value: decimal }),
  z.strictObject({ kind: z.literal("symbol"), symbol: z.string() }),
  z.strictObject({ kind: z.literal("unknown") }),
]);

export const modelGraphValueSchema = z.strictObject({
  index: count,
  name: z.string(),
  type: z.string().nullable(),
  type_id: count.nullable(),
  type_kind: z.enum(["tensor", "sequence", "map", "unknown"]),
  // Null is unknown rank; an empty array is a declared scalar.
  shape: z.array(modelDimensionSchema).nullable(),
  ...location,
});

export const modelOperatorSchema = z.strictObject({
  index: count,
  name: z.string().nullable(),
  op_type: z.string().nullable(),
  domain: z.string().nullable(),
  since_version: count.nullable(),
  ...location,
});

export const modelTensorSchema = z.strictObject({
  index: count,
  name: z.string(),
  type: z.string(),
  type_id: count.nullable(),
  shape: z.array(decimal),
  data_offset: count.nullable(),
  file_offset: count.nullable(),
  external_data_offset: decimal.nullable().optional(),
  byte_length: count.nullable(),
  parameter_count: decimal,
  byte_length_state: z.enum(["derived", "declared", "unknown"]),
  storage_validation: z.enum(["consistent", "unknown"]),
  ...location,
});

export const modelArtifactObjectSchema = z.strictObject({
  artifact: modelSourceSchema,
  format: z.enum(["gguf", "safetensors", "ort"]),
  version: count.nullable(),
  ort_version: z.string().nullable().optional(),
  file_identifier: z.literal("ORTM").optional(),
  byte_order: z.enum(["little", "big"]),
  alignment: count.nullable(),
  tensor_data_offset: count.nullable(),
  metadata: z.array(modelMetadataSchema),
  tensors: z.array(modelTensorSchema),
  inputs: z.array(modelGraphValueSchema).optional(),
  outputs: z.array(modelGraphValueSchema).optional(),
  operators: z.array(modelOperatorSchema).optional(),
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
    header: knownCoverageStatusSchema,
    tensor_data: z.literal("not-interpreted"),
    array_values: knownCoverageStatusSchema,
    tensor_ranges: knownCoverageStatusSchema,
    storage_sizes: knownCoverageStatusSchema,
    inputs: knownCoverageStatusSchema.optional(),
    outputs: knownCoverageStatusSchema.optional(),
    operators: knownCoverageStatusSchema.optional(),
    initializers: knownCoverageStatusSchema.optional(),
  }),
  limitations: z.array(z.string()),
});

/** Facts proven before an interrupted model read reached final file identity checks. */
export const modelArtifactPartialTensorSchema = z.strictObject({
  index: count,
  name: z.string(),
  type: z.string(),
  type_id: count.nullable(),
  shape: z.array(decimal),
  data_offset: count.nullable(),
  file_offset: count.nullable(),
  byte_length: count.nullable(),
  parameter_count: decimal,
  byte_length_state: z.enum(["derived", "declared", "unknown"]),
  storage_validation: z.enum(["consistent", "unknown", "not-established"]),
  ...location,
});

export const modelArtifactPartialSchema = z
  .strictObject({
    kind: z.literal("model-artifact-partial"),
    artifact: z.strictObject({
      path: localPathStringSchema,
      observed_file_size: count,
      header_sha256: z.null(),
      sha256: z.null(),
      file_identity: z.literal("unverified"),
    }),
    format: z.enum(["gguf", "safetensors", "ort"]),
    version: count.nullable(),
    ort_version: z.string().nullable().optional(),
    file_identifier: z.literal("ORTM").optional(),
    byte_order: z.enum(["little", "big"]).nullable(),
    alignment: count.nullable(),
    declared_metadata_count: count.nullable(),
    declared_tensor_count: count.nullable(),
    metadata: z.array(modelMetadataSchema),
    tensor_declarations: z.array(modelArtifactPartialTensorSchema),
    tensors: z.array(modelTensorSchema),
    inputs: z.array(modelGraphValueSchema).optional(),
    outputs: z.array(modelGraphValueSchema).optional(),
    operators: z.array(modelOperatorSchema).optional(),
    coverage: z.strictObject({
      header: knownCoverageStatusSchema,
      metadata: modelArtifactProgressCoverageSchema,
      tensors: modelArtifactProgressCoverageSchema,
      inputs: modelArtifactProgressCoverageSchema.optional(),
      outputs: modelArtifactProgressCoverageSchema.optional(),
      operators: modelArtifactProgressCoverageSchema.optional(),
    }),
    limitations: z.array(z.string()),
  })
  .superRefine((report, context) => {
    const graphFields = ["inputs", "outputs", "operators"] as const;
    if (report.format === "ort") {
      for (const field of [
        "ort_version",
        "file_identifier",
        ...graphFields,
      ] as const)
        if (report[field] === undefined)
          context.addIssue({
            code: "custom",
            path: [field],
            message: `ORT partial observations must record ${field}`,
          });
      for (const field of graphFields)
        if (report.coverage[field] === undefined)
          context.addIssue({
            code: "custom",
            path: ["coverage", field],
            message: `ORT partial observations must record ${field} coverage`,
          });
      if (
        report.version !== null ||
        report.byte_order !== "little" ||
        report.alignment !== null
      )
        context.addIssue({
          code: "custom",
          path: ["format"],
          message:
            "ORT partial observations require null generic version/alignment and little-endian byte order",
        });
      if (report.declared_metadata_count !== null)
        context.addIssue({
          code: "custom",
          path: ["declared_metadata_count"],
          message: "ORT metadata declarations are not interpreted",
        });
      if (report.metadata.length !== 0)
        context.addIssue({
          code: "custom",
          path: ["metadata"],
          message: "ORT metadata observations are not interpreted",
        });
      if (report.coverage.metadata !== "partial")
        context.addIssue({
          code: "custom",
          path: ["coverage", "metadata"],
          message: "ORT metadata coverage must remain partial",
        });
      if (report.tensor_declarations.length !== 0)
        context.addIssue({
          code: "custom",
          path: ["tensor_declarations"],
          message: "ORT initializers are retained only as validated tensors",
        });
      for (const [index, tensor] of report.tensors.entries()) {
        if (tensor.data_offset !== null)
          context.addIssue({
            code: "custom",
            path: ["tensors", index, "data_offset"],
            message: "ORT tensors do not have a shared tensor-data offset",
          });
        if (tensor.external_data_offset === undefined)
          context.addIssue({
            code: "custom",
            path: ["tensors", index, "external_data_offset"],
            message: "ORT tensors must record external storage explicitly",
          });
      }
      return;
    }

    for (const field of [
      "ort_version",
      "file_identifier",
      ...graphFields,
    ] as const)
      if (report[field] !== undefined)
        context.addIssue({
          code: "custom",
          path: [field],
          message: `${field} is only valid for ORT observations`,
        });
    for (const field of graphFields)
      if (report.coverage[field] !== undefined)
        context.addIssue({
          code: "custom",
          path: ["coverage", field],
          message: `${field} coverage is only valid for ORT observations`,
        });
    for (const [index, tensor] of report.tensor_declarations.entries())
      if (tensor.data_offset === null)
        context.addIssue({
          code: "custom",
          path: ["tensor_declarations", index, "data_offset"],
          message: "GGUF tensor declarations require a data offset",
        });
    for (const [index, tensor] of report.tensors.entries()) {
      if (tensor.data_offset === null)
        context.addIssue({
          code: "custom",
          path: ["tensors", index, "data_offset"],
          message: "GGUF and safetensors tensors require a data offset",
        });
      if (tensor.file_offset === null)
        context.addIssue({
          code: "custom",
          path: ["tensors", index, "file_offset"],
          message: "GGUF and safetensors tensors require a file offset",
        });
      if (tensor.external_data_offset !== undefined)
        context.addIssue({
          code: "custom",
          path: ["tensors", index, "external_data_offset"],
          message: "External tensor storage is only valid for ORT models",
        });
    }
  });

/** Lookup indexes are safe only after positional identities and uniqueness are proven. */
export const modelArtifactSchema = modelArtifactObjectSchema
  .superRefine((report, context) => {
    const graphFields = ["inputs", "outputs", "operators"] as const;
    const ortCoverageFields = [...graphFields, "initializers"] as const;
    if (report.format === "ort") {
      for (const field of [
        "ort_version",
        "file_identifier",
        ...graphFields,
      ] as const)
        if (report[field] === undefined)
          context.addIssue({
            code: "custom",
            path: [field],
            message: `ORT model reports must record ${field}`,
          });
      for (const field of ortCoverageFields)
        if (report.coverage[field] === undefined)
          context.addIssue({
            code: "custom",
            path: ["coverage", field],
            message: `ORT model reports must record ${field} coverage`,
          });
      if (
        report.version !== null ||
        report.byte_order !== "little" ||
        report.alignment !== null ||
        report.tensor_data_offset !== null ||
        report.artifact.read_scope !== "full-file"
      )
        context.addIssue({
          code: "custom",
          path: ["format"],
          message:
            "ORT reports require null generic version/alignment/tensor-data offset, little-endian byte order, and full-file read scope",
        });
      if (
        report.artifact.header_length !== report.artifact.file_size ||
        report.artifact.bytes_read !== report.artifact.file_size
      )
        context.addIssue({
          code: "custom",
          path: ["artifact"],
          message:
            "ORT header commitments must cover every byte in the bounded container",
        });
      if (report.metadata.length !== 0)
        context.addIssue({
          code: "custom",
          path: ["metadata"],
          message: "ORT metadata observations are not interpreted",
        });
      if (report.coverage.array_values !== "partial")
        context.addIssue({
          code: "custom",
          path: ["coverage", "array_values"],
          message: "ORT metadata array coverage must remain partial",
        });
      for (const [index, tensor] of report.tensors.entries()) {
        if (tensor.data_offset !== null)
          context.addIssue({
            code: "custom",
            path: ["tensors", index, "data_offset"],
            message: "ORT tensors do not have a shared tensor-data offset",
          });
        if (tensor.external_data_offset === undefined)
          context.addIssue({
            code: "custom",
            path: ["tensors", index, "external_data_offset"],
            message: "ORT tensors must record external storage explicitly",
          });
      }
      return;
    }

    for (const field of [
      "ort_version",
      "file_identifier",
      ...graphFields,
    ] as const)
      if (report[field] !== undefined)
        context.addIssue({
          code: "custom",
          path: [field],
          message: `${field} is only valid for ORT reports`,
        });
    for (const field of ortCoverageFields)
      if (report.coverage[field] !== undefined)
        context.addIssue({
          code: "custom",
          path: ["coverage", field],
          message: `${field} coverage is only valid for ORT reports`,
        });
    if (report.tensor_data_offset === null)
      context.addIssue({
        code: "custom",
        path: ["tensor_data_offset"],
        message: "GGUF and safetensors reports require a tensor-data offset",
      });
    if (report.coverage.header !== "complete")
      context.addIssue({
        code: "custom",
        path: ["coverage", "header"],
        message:
          "GGUF and safetensors reports require complete header coverage",
      });
    for (const [index, tensor] of report.tensors.entries()) {
      if (tensor.data_offset === null)
        context.addIssue({
          code: "custom",
          path: ["tensors", index, "data_offset"],
          message: "GGUF and safetensors tensors require a data offset",
        });
      if (tensor.file_offset === null)
        context.addIssue({
          code: "custom",
          path: ["tensors", index, "file_offset"],
          message: "GGUF and safetensors tensors require a file offset",
        });
      if (tensor.external_data_offset !== undefined)
        context.addIssue({
          code: "custom",
          path: ["tensors", index, "external_data_offset"],
          message: "External tensor storage is only valid for ORT models",
        });
    }
  })
  .superRefine((report, context) => {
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
    // Operators can legitimately repeat names or identities; their positions
    // identify the retained observations. Graph I/O names must remain unique.
    for (const name of ["inputs", "outputs", "operators"] as const) {
      const rows = report[name] ?? [];
      const names = new Set<string>();
      for (const [index, row] of rows.entries()) {
        if (row.index !== index) {
          context.addIssue({
            code: "custom",
            path: [name, index, "index"],
            message: "Model row index must equal its source position",
          });
          return;
        }
        if (name !== "operators" && row.name !== null) {
          if (names.has(row.name)) {
            context.addIssue({
              code: "custom",
              path: [name, index, "name"],
              message: "Model collection identities must be unique",
            });
            return;
          }
          names.add(row.name);
        }
      }
    }
  });

export type ModelArtifact = z.infer<typeof modelArtifactSchema>;
export type ModelTensor = z.infer<typeof modelTensorSchema>;
export type ModelMetadata = z.infer<typeof modelMetadataSchema>;
export type ModelDimension = z.infer<typeof modelDimensionSchema>;
export type ModelGraphValue = z.infer<typeof modelGraphValueSchema>;
export type ModelOperator = z.infer<typeof modelOperatorSchema>;
export type ModelArtifactPartial = z.infer<typeof modelArtifactPartialSchema>;
export type ModelArtifactPartialTensor = z.infer<
  typeof modelArtifactPartialTensorSchema
>;
export interface ModelArtifactInput {
  readonly path: string;
  readonly hash: "header" | "full";
}
