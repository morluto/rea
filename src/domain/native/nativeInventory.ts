import { NATIVE_INVENTORY_OPERATIONS } from "./nativeOperations.js";
import { z } from "zod";
import { nativeSymbolMetadataSchema } from "./nativeSymbol.js";
import {
  analysisStringSchema,
  nativeStringLayoutSchema,
} from "./nativeString.js";
import { ok } from "../result.js";
import { AnalysisOutputError } from "../analysisErrorCore.js";
import { invalidNativeOutput } from "./nativeProviderOutput.js";

export const addressedValueSchema = z.object({
  address: z.string(),
  value: z.string(),
  symbol: nativeSymbolMetadataSchema.exactOptional(),
  objc_class_label: z.literal("hopper_legacy_class_object").exactOptional(),
  procedure: z
    .object({
      external: z.boolean(),
      thunk: z.boolean(),
      thunk_target: z.string().nullable(),
    })
    .exactOptional(),
  string: z
    .object({
      encoding: z.string(),
      encoding_status: z.enum(["observed", "inferred"]).exactOptional(),
      termination: z.enum(["missing", "present_or_not_required"]),
      byte_length: z.number().int().min(0),
      layout: nativeStringLayoutSchema.exactOptional(),
    })
    .exactOptional(),
  matched_aliases: z
    .array(z.string())
    .min(1)
    .exactOptional()
    .describe(
      "Procedure search only: the procedure's secondary names that matched. value stays its primary name.",
    ),
});

export const nativeInventoryRowsSchemas = {
  names: z.array(addressedValueSchema),
  strings: z.array(analysisStringSchema),
};

export const nativeInventoryOperationSchema = z.enum(
  NATIVE_INVENTORY_OPERATIONS,
);

export interface AddressedName {
  readonly address: string;
  readonly name: string;
  readonly objc_class_label?: "hopper_legacy_class_object";
}

export const analysisBookmarkSchema = z.strictObject({
  address: z.string(),
  name: z.string().nullable(),
});
