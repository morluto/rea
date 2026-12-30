import { z } from "zod";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { localPathStringSchema } from "../localPath.js";

export const API_CONTRACT_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const API_CONTRACT_FACT_BYTES = 32 * 1024 * 1024;
export const API_CONTRACT_OPERATION = "inspect_api_contract" as const;
export const API_CONTRACT_PROVIDER = {
  id: "rea-api-contract",
  name: "REA offline API contract inventory",
  version: "1",
} as const;

export const apiContractArtifactSchema = z.strictObject({
  path: localPathStringSchema,
  sha256: digestSchema,
  bytes: z.int().nonnegative(),
});

export const apiContractOperationSchema = z.strictObject({
  operation_id: prefixedDigestSchema("api_operation"),
  operation_key: prefixedDigestSchema("api_operation_key"),
  method: z.string(),
  path: z.string(),
  declared_id: z.string().nullable(),
  source_pointer: z.string(),
  state: z.enum(["declared", "unknown"]),
  reason: z
    .enum(["unresolved-path-item-reference", "malformed-operation"])
    .nullable(),
});
export const apiContractPathReferenceSchema = z.strictObject({
  reference_id: prefixedDigestSchema("api_path_reference"),
  path: z.string(),
  source_pointer: z.string(),
  reference: z.string().nullable(),
  credential_redacted: z.boolean(),
  state: z.enum(["unresolved", "malformed", "resolved"]),
  target_pointer: z.string().optional(),
  reason: z
    .enum([
      "external-reference",
      "invalid-fragment",
      "missing-target",
      "invalid-target",
      "cyclic-reference",
      "conflicting-fields",
    ])
    .optional(),
});
export const apiContractRequestBodyReferenceSchema = z.strictObject({
  operation_id: apiContractOperationSchema.shape.operation_id,
  path: z.string(),
  method: z.string(),
  source_pointer: z.string(),
  reference: z.string().nullable(),
  credential_redacted: z.boolean(),
  state: z.enum(["unresolved", "malformed", "resolved"]),
  target_pointer: z.string().optional(),
  reason: z
    .enum([
      "external-reference",
      "invalid-fragment",
      "missing-target",
      "invalid-target",
      "cyclic-reference",
    ])
    .optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  content_types: z.array(z.string()).optional(),
});
export const apiContractDiagnosticSchema = z.strictObject({
  diagnostic_id: prefixedDigestSchema("api_contract_diagnostic"),
  source_pointer: z.string(),
  code: z.enum([
    "invalid-info",
    "invalid-paths",
    "invalid-path-key",
    "invalid-path-item",
    "invalid-path-reference",
    "invalid-operation",
    "invalid-operation-id",
    "invalid-operation-request-body",
    "unknown-path-item-field",
    "invalid-additional-operations",
    "invalid-additional-method",
  ]),
  message: z.string(),
});

export const apiContractSchema = z.strictObject({
  contract_id: prefixedDigestSchema("api_contract"),
  format: z.enum(["openapi-json", "openapi-yaml"]),
  openapi: z.string(),
  artifact: apiContractArtifactSchema,
  info: z.strictObject({
    title: z.string().nullable(),
    version: z.string().nullable(),
  }),
  operations: z.array(apiContractOperationSchema),
  path_item_references: z.array(apiContractPathReferenceSchema),
  request_body_references: z
    .array(apiContractRequestBodyReferenceSchema)
    .optional(),
  diagnostics: z.array(apiContractDiagnosticSchema),
  summary: z.strictObject({
    operation_slots: z.int().nonnegative(),
    declared: z.int().nonnegative(),
    unknown: z.int().nonnegative(),
    unresolved_path_items: z.int().nonnegative(),
    request_body_references: z.int().nonnegative().optional(),
    diagnostics: z.int().nonnegative(),
  }),
  source_coverage: z.strictObject({
    scope: z.enum(["inline-path-operations", "path-operations"]),
    status: z.enum(["complete-within-scope", "partial"]),
    paths_state: z.enum(["object", "absent", "malformed"]),
    path_entries_examined: z.int().nonnegative(),
    reference_resolution: z.enum([
      "not-attempted",
      "same-document-path-items",
      "same-document-path-items-and-operation-request-bodies",
    ]),
    schema_validation: z.literal("not-performed"),
    duplicate_json_members: z.enum(["last-value-wins", "rejected"]),
  }),
  limitations: z.array(z.string()),
});
export type ApiContract = z.output<typeof apiContractSchema>;
export type ApiContractOperation = z.output<typeof apiContractOperationSchema>;
export type ApiContractRequestBodyReference = z.output<
  typeof apiContractRequestBodyReferenceSchema
>;
export type ApiContractDiagnostic = z.output<
  typeof apiContractDiagnosticSchema
>;
export type ApiContractArtifact = z.output<typeof apiContractArtifactSchema>;
