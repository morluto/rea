import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  modelArtifactObjectSchema,
  modelMetadataSchema,
  modelTensorSchema,
} from "./modelArtifact.js";
import {
  parameterBudgetDefaultsFor,
  parameterBudgetLimitFor,
  type ParameterBudget,
} from "../parameterBudget.js";

export const MODEL_ARTIFACT_BUDGETS = {
  max_report_bytes: {
    minimum: 1,
    maximum: 512 * 1024 * 1024,
    default_value: 32 * 1024 * 1024,
    unit: "bytes",
  },
  max_pickle_opcodes: {
    minimum: 1,
    maximum: 16_000_000,
    default_value: 4_000_000,
    unit: "count",
  },
  max_pickle_memo_entries: {
    minimum: 1,
    maximum: 16_000_000,
    default_value: 1_000_000,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;
export type ModelArtifactBudget = keyof typeof MODEL_ARTIFACT_BUDGETS;
export const isModelArtifactBudget = (
  name: string,
): name is ModelArtifactBudget => Object.hasOwn(MODEL_ARTIFACT_BUDGETS, name);
export const modelArtifactBudgetLimit =
  parameterBudgetLimitFor<ModelArtifactBudget>(MODEL_ARTIFACT_BUDGETS);
export const modelArtifactBudgets = parameterBudgetDefaultsFor(
  MODEL_ARTIFACT_BUDGETS,
);

const optionalBudget = (budget: ParameterBudget) =>
  z.number().int().min(budget.minimum).max(budget.maximum).optional();

export const modelTypeRowSchema =
  modelArtifactObjectSchema.shape.totals.shape.by_type.element.extend({
    index: z.number().int().nonnegative(),
  });

const page = {
  indices: z.array(z.number().int().nonnegative()).optional(),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().default(32),
};
const tensorSelectionSchema = z.strictObject({
  ...page,
  collection: z.literal("tensors"),
  names: z.array(z.string()).optional(),
  storage_validation: z
    .array(modelTensorSchema.shape.storage_validation)
    .optional(),
  types: z.array(z.string()).optional(),
  fields: z.array(modelTensorSchema.keyof()).optional(),
});
const typeSelectionSchema = z.strictObject({
  ...page,
  collection: z.literal("types"),
  types: z.array(z.string()).optional(),
  fields: z.array(modelTypeRowSchema.keyof()).optional(),
});
const metadataSelectionSchema = z.strictObject({
  ...page,
  collection: z.literal("metadata"),
  keys: z.array(z.string()).optional(),
  fields: z.array(modelMetadataSchema.keyof()).optional(),
});

export const modelArtifactSelectionSchema = z.discriminatedUnion("collection", [
  tensorSelectionSchema,
  typeSelectionSchema,
  metadataSelectionSchema,
]);

export const modelArtifactViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    tensorSelectionSchema.extend({ kind: z.literal("model-artifact") }),
    typeSelectionSchema.extend({ kind: z.literal("model-artifact") }),
    metadataSelectionSchema.extend({ kind: z.literal("model-artifact") }),
  ],
);

export const inspectModelArtifactInputSchema = z
  .strictObject({
    path: absoluteLocalPathStringSchema,
    hash: z
      .enum(["header", "full"])
      .default("header")
      .describe(
        "header reads declarations only; full streams all bytes for SHA-256 and checks GGUF padding",
      ),
    max_report_bytes: optionalBudget(
      MODEL_ARTIFACT_BUDGETS.max_report_bytes,
    ).describe(
      "Memory estimate and report size allowed for decoded declarations (default 33554432); raise it for large shard indexes or tensor directories",
    ),
    max_pickle_opcodes: optionalBudget(
      MODEL_ARTIFACT_BUDGETS.max_pickle_opcodes,
    ).describe(
      "Maximum pickle opcodes walked in a PyTorch checkpoint or pickle (default 4000000); exceeding it fails without partial success",
    ),
    max_pickle_memo_entries: optionalBudget(
      MODEL_ARTIFACT_BUDGETS.max_pickle_memo_entries,
    ).describe(
      "Maximum distinct pickle memo entries (default 1000000); exceeding it fails without partial success",
    ),
    detail: z.enum(["summary", "complete"]).default("summary"),
    view: modelArtifactSelectionSchema
      .optional()
      .describe(
        "Return this selected page with compact model context, retaining complete Evidence; requires summary detail",
      ),
  })
  .superRefine((value, context) => {
    if (value.view !== undefined && value.detail === "complete")
      context.addIssue({
        code: "custom",
        path: ["view"],
        message:
          "view selects summary delivery; omit view to request complete Evidence",
      });
  });
