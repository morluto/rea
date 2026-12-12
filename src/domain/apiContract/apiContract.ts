import { z } from "zod";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { localPathStringSchema } from "../localPath.js";

/** Resource allowances, not OpenAPI format limits. */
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

/** Identity is source-scoped; operation_key separately survives source revisions. */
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
const referenceReasons = [
  "invalid-fragment",
  "missing-target",
  "invalid-target",
  "cyclic-reference",
] as const;
const referenceFields = {
  source_pointer: z.string(),
  reference: z.string().nullable(),
  credential_redacted: z.boolean(),
  state: z.enum(["unresolved", "malformed", "resolved"]),
  target_pointer: z.string().optional(),
};
export const apiContractPathReferenceSchema = z.strictObject({
  reference_id: prefixedDigestSchema("api_path_reference"),
  path: z.string(),
  ...referenceFields,
  reason: z
    .enum(["external-reference", ...referenceReasons, "conflicting-fields"])
    .optional(),
});
export const apiContractParameterReferenceSchema = z.strictObject({
  operation_id: apiContractOperationSchema.shape.operation_id,
  path: z.string(),
  method: z.string(),
  ...referenceFields,
  reason: z.enum(["non-fragment-reference", ...referenceReasons]).optional(),
  name: z.string().optional(),
  in: z.enum(["query", "header", "path", "cookie", "querystring"]).optional(),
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
    "invalid-operation-parameters",
    "unknown-path-item-field",
    "invalid-additional-operations",
    "invalid-additional-method",
  ]),
  message: z.string(),
});

export const apiContractSchema = z.strictObject({
  contract_id: prefixedDigestSchema("api_contract"),
  format: z.literal("openapi-json"),
  openapi: z.string(),
  artifact: apiContractArtifactSchema,
  info: z.strictObject({
    title: z.string().nullable(),
    version: z.string().nullable(),
  }),
  operations: z.array(apiContractOperationSchema),
  path_item_references: z.array(apiContractPathReferenceSchema),
  parameter_references: z.array(apiContractParameterReferenceSchema).optional(),
  diagnostics: z.array(apiContractDiagnosticSchema),
  summary: z.strictObject({
    operation_slots: z.int().nonnegative(),
    declared: z.int().nonnegative(),
    unknown: z.int().nonnegative(),
    unresolved_path_items: z.int().nonnegative(),
    parameter_references: z.int().nonnegative().optional(),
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
      "same-document-path-items-and-operation-parameters",
    ]),
    schema_validation: z.literal("not-performed"),
    duplicate_json_members: z.literal("last-value-wins"),
  }),
  limitations: z.array(z.string()),
});
export type ApiContract = z.output<typeof apiContractSchema>;
export type ApiContractOperation = z.output<typeof apiContractOperationSchema>;
export type ApiContractParameterReference = z.output<
  typeof apiContractParameterReferenceSchema
>;
export type ApiContractParameterReferenceReason = NonNullable<
  ApiContractParameterReference["reason"]
>;
export type ApiContractDiagnostic = z.output<
  typeof apiContractDiagnosticSchema
>;
export type ApiContractArtifact = z.output<typeof apiContractArtifactSchema>;
