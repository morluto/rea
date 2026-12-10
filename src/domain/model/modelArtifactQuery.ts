import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  modelArtifactObjectSchema,
  modelMetadataSchema,
  modelTensorSchema,
} from "./modelArtifact.js";
import {
  parameterBudgetLimitFor,
  type ParameterBudget,
} from "../parameterBudget.js";

/** Per-call admission limits of the static pickle walker. */
export const MODEL_PICKLE_BUDGETS = {
  /** Opcodes across every pickle stream of one file; each may allocate one value. */
  max_pickle_opcodes: {
    minimum: 1,
    maximum: 16_000_000,
    default_value: 4_000_000,
    unit: "count",
  },
  /** Distinct memo keys across every pickle stream of one file. */
  max_pickle_memo_entries: {
    minimum: 1,
    maximum: 16_000_000,
    default_value: 1_000_000,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;
export type ModelPickleBudget = keyof typeof MODEL_PICKLE_BUDGETS;
export const modelPickleBudgetLimit =
  parameterBudgetLimitFor<ModelPickleBudget>(MODEL_PICKLE_BUDGETS);

/** Omission stays visible in Evidence; the reader applies the default. */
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

/** Selection changes delivery; full observations remain retained. */
export const inspectModelArtifactInputSchema = z
  .strictObject({
    path: absoluteLocalPathStringSchema,
    hash: z
      .enum(["header", "full"])
      .default("header")
      .describe(
        "header reads declarations only; full streams all bytes for SHA-256",
      ),
    max_pickle_opcodes: optionalBudget(
      MODEL_PICKLE_BUDGETS.max_pickle_opcodes,
    ).describe(
      "Maximum pickle opcodes walked in a PyTorch checkpoint or pickle (default 4000000); exceeding it fails without partial success",
    ),
    max_pickle_memo_entries: optionalBudget(
      MODEL_PICKLE_BUDGETS.max_pickle_memo_entries,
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
