import { z } from "zod";
import { isRecord } from "../kernel/isRecord.js";

import type { AnalysisErrorProjection } from "../domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../domain/analysisErrorProjectionSchema.js";

const cliInputReasonSchema = z.enum([
  "invalid-json",
  "read-failed",
  "too-large",
]);
export type CliInputReason = z.infer<typeof cliInputReasonSchema>;

export const analysisCliErrorEnvelopeSchema = z
  .object({
    error: z.string().min(1),
    input_path: z.string().optional(),
    input_reason: cliInputReasonSchema.optional(),
  })
  .passthrough()
  .superRefine((value, context) => {
    const {
      error: _label,
      input_path: _inputPath,
      input_reason: _inputReason,
      ...projection
    } = value;
    const parsed = analysisErrorProjectionSchema.safeParse(projection);
    if (!parsed.success) {
      context.addIssue({
        code: "custom",
        message:
          "CLI error envelope must contain a canonical analysis error projection",
      });
    }
  });

export const cliInputFields = (path?: string, reason?: CliInputReason) => ({
  ...(path === undefined ? {} : { input_path: path }),
  ...(reason === undefined ? {} : { input_reason: reason }),
});

export type CliInputFields = Readonly<ReturnType<typeof cliInputFields>>;

export type CliErrorEnvelope = { readonly error: string } & CliInputFields;

export const readCliErrorDocument = (
  value: unknown,
):
  | {
      readonly envelope?: CliErrorEnvelope;
      readonly projection: AnalysisErrorProjection;
    }
  | undefined => {
  if (!isRecord(value)) return undefined;
  if (typeof value.error !== "string")
    return analysisErrorProjectionSchema.safeParse(value).success
      ? { projection: value as AnalysisErrorProjection }
      : undefined;
  if (!analysisCliErrorEnvelopeSchema.safeParse(value).success)
    return undefined;
  const {
    error,
    input_path: inputPath,
    input_reason: inputReason,
    ...projection
  } = value as z.infer<typeof analysisCliErrorEnvelopeSchema>;
  return {
    envelope: { error, ...cliInputFields(inputPath, inputReason) },
    projection: projection as unknown as AnalysisErrorProjection,
  };
};
