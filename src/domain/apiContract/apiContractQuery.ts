import { analysisViewPageFields } from "../analysisView/analysisViewPageFields.js";
import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  type ParameterBudget,
} from "../parameterBudget.js";
import { graphqlContractViewRequestSchema } from "./graphqlContractQuery.js";
import { API_CONTRACT_FACT_BYTES_BUDGET } from "./contractFactAllowance.js";
import {
  API_CONTRACT_MAX_FILE_BYTES,
  apiContractDiagnosticSchema,
  apiContractOperationSchema,
  apiContractPathReferenceSchema,
  apiContractResponseReferenceSchema,
} from "./apiContract.js";
import { presentRootDiscriminator } from "../schemaAnnotations.js";

const page = analysisViewPageFields("api-contract");
export const apiContractViewRequestSchema = z.discriminatedUnion("collection", [
  z.strictObject({
    ...page,
    collection: z.literal("operations"),
    operation_ids: z
      .array(apiContractOperationSchema.shape.operation_id)
      .optional(),
    operation_keys: z
      .array(apiContractOperationSchema.shape.operation_key)
      .optional(),
    methods: z.array(z.string()).optional(),
    paths: z.array(z.string()).optional(),
    declared_ids: z.array(z.string()).optional(),
    states: z.array(apiContractOperationSchema.shape.state).optional(),
    fields: z.array(apiContractOperationSchema.keyof()).optional(),
  }),
  z.strictObject({
    ...page,
    collection: z.literal("path-item-references"),
    reference_ids: z
      .array(apiContractPathReferenceSchema.shape.reference_id)
      .optional(),
    states: z.array(apiContractPathReferenceSchema.shape.state).optional(),
    fields: z.array(apiContractPathReferenceSchema.keyof()).optional(),
  }),
  z.strictObject({
    ...page,
    collection: z.literal("response-references"),
    operation_ids: z
      .array(apiContractResponseReferenceSchema.shape.operation_id)
      .optional(),
    statuses: z.array(z.string()).optional(),
    states: z.array(apiContractResponseReferenceSchema.shape.state).optional(),
    fields: z.array(apiContractResponseReferenceSchema.keyof()).optional(),
  }),
  z.strictObject({
    ...page,
    collection: z.literal("diagnostics"),
    codes: z.array(apiContractDiagnosticSchema.shape.code).optional(),
    fields: z.array(apiContractDiagnosticSchema.keyof()).optional(),
  }),
]);

export const API_CONTRACT_FILE_BYTES_BUDGET: ParameterBudget = {
  minimum: 1,
  maximum: API_CONTRACT_MAX_FILE_BYTES,
  default_value: API_CONTRACT_MAX_FILE_BYTES,
  unit: "bytes",
};

export const API_CONTRACT_ALIAS_EXPANSIONS_BUDGET: ParameterBudget = {
  minimum: 1,
  maximum: 1_000_000,
  default_value: 100,
  unit: "count",
};

export const apiContractFileBytesLimit = (
  effectiveValue: number,
  requiredValue?: number,
): AnalysisParameterLimit => ({
  ...parameterBudgetLimit(
    "max_file_bytes",
    API_CONTRACT_FILE_BYTES_BUDGET,
    effectiveValue,
  ),
  ...(requiredValue === undefined ? {} : { required_value: requiredValue }),
});

export const apiContractAliasExpansionsLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_alias_expansions",
    API_CONTRACT_ALIAS_EXPANSIONS_BUDGET,
    effectiveValue,
  );

const apiContractFileBytesSchema = z
  .int()
  .positive()
  .max(API_CONTRACT_FILE_BYTES_BUDGET.maximum)
  .default(API_CONTRACT_FILE_BYTES_BUDGET.default_value)
  .describe(
    "Maximum bytes per input document (up to 32 MiB); reply paging does not increase parser allowances",
  );

const apiContractAliasExpansionsSchema = z
  .int()
  .positive()
  .max(API_CONTRACT_ALIAS_EXPANSIONS_BUDGET.maximum)
  .default(API_CONTRACT_ALIAS_EXPANSIONS_BUDGET.default_value)
  .describe(
    "Maximum YAML alias expansions for an OpenAPI YAML document; a document sharing an anchor across more nodes is refused as a resource limit",
  );
const commonInput = {
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to a local API contract document",
  ),
  max_file_bytes: apiContractFileBytesSchema,
  max_fact_bytes: z
    .int()
    .min(API_CONTRACT_FACT_BYTES_BUDGET.minimum)
    .max(API_CONTRACT_FACT_BYTES_BUDGET.maximum)
    .optional()
    .describe(
      "Maximum estimated bytes retained for API contract facts per call (default 32 MiB, up to 128 MiB); reply paging does not raise this allowance",
    ),
  detail: z.enum(["summary", "complete"]).default("summary"),
};
const selectionDescription =
  "Return this selected page immediately; complete Evidence is retained and view takes precedence over detail";
export const inspectApiContractInputSchema = presentRootDiscriminator(
  z.union([
    z.strictObject({
      ...commonInput,
      format: z.enum(["openapi-json", "openapi-yaml"]).default("openapi-json"),
      max_alias_expansions: apiContractAliasExpansionsSchema,
      view: apiContractViewRequestSchema
        .optional()
        .describe(selectionDescription),
    }),
    z.strictObject({
      ...commonInput,
      format: z.literal("graphql-sdl"),
      operations_path: absoluteLocalPathStringSchema
        .optional()
        .describe(
          "Optional absolute path to one local GraphQL operation/fragment document; parsed without execution",
        ),
      view: graphqlContractViewRequestSchema
        .optional()
        .describe(selectionDescription),
    }),
  ]),
  "format",
);
export type InspectApiContractInput = z.output<
  typeof inspectApiContractInputSchema
>;
