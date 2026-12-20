import { z } from "zod";
import { analysisErrorProjectionSchema } from "../analysisErrorProjectionSchema.js";
import { pseudocodeAbsenceSchema } from "./pseudocodeAbsence.js";

export const batchProcedureIdentitySchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("resolved"),
    address: z.string().min(1).describe("Observed canonical procedure entry."),
    name: z
      .string()
      .nullable()
      .describe("Provider's entry label, or null when unavailable."),
    name_error: analysisErrorProjectionSchema.exactOptional(),
  }),
  z.object({
    status: z.literal("unknown"),
    error: analysisErrorProjectionSchema,
  }),
]);

const batchSelectorSchema = z
  .string()
  .describe("Original caller-selected symbol or address.");

export const batchItemLimitationsSchema = z
  .array(z.string())
  .exactOptional()
  .describe(
    "Caveats of this item's own provider observation, including any reason the provider reported when it supplied no pseudocode.",
  );

export const batchDecompileItemSchema = z.discriminatedUnion("status", [
  z.object({
    address: batchSelectorSchema,
    procedure: batchProcedureIdentitySchema,
    status: z.literal("ok"),
    pseudocode: z.string().min(1),
    limitations: batchItemLimitationsSchema,
  }),
  z.object({
    address: batchSelectorSchema,
    procedure: batchProcedureIdentitySchema,
    status: z.literal("unavailable"),
    reason: z.literal("no_pseudocode"),
    pseudocode_absence: pseudocodeAbsenceSchema
      .exactOptional()
      .describe("The provider's reported reason for null pseudocode."),
    limitations: batchItemLimitationsSchema,
  }),
  z.object({
    address: batchSelectorSchema,
    procedure: batchProcedureIdentitySchema,
    status: z.literal("error"),
    error: analysisErrorProjectionSchema,
    limitations: batchItemLimitationsSchema,
  }),
]);

export const batchDecompileResultSchema = z
  .object({
    items: z.array(batchDecompileItemSchema),
    total: z
      .int()
      .min(0)
      .describe(
        "Requested addresses, including any without a retained item result.",
      ),
    succeeded: z.int().min(0),
    failed: z
      .int()
      .min(0)
      .describe("Attempted items without pseudocode, including unavailable."),
    remaining: z
      .int()
      .min(0)
      .nullable()
      .default(null)
      .describe(
        "Requested addresses without a retained item result because the batch stopped, including any interrupted attempt; zero for a complete batch, or null when older Evidence did not record the remainder.",
      ),
  })
  .superRefine(({ items, total, succeeded, failed, remaining }, context) => {
    if (succeeded + failed !== items.length)
      context.addIssue({
        code: "custom",
        path: ["succeeded"],
        message: "Succeeded and failed must count every item.",
      });
    if (items.length + (remaining ?? 0) !== total)
      context.addIssue({
        code: "custom",
        path: ["remaining"],
        message: "Items and remaining must count every requested address.",
      });
  });

export type BatchProcedureIdentity = z.output<
  typeof batchProcedureIdentitySchema
>;
export type BatchDecompileItem = z.output<typeof batchDecompileItemSchema>;
export type BatchDecompileResult = z.output<typeof batchDecompileResultSchema>;
