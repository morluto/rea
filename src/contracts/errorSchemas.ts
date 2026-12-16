import { z } from "zod";
import { isRecord } from "../kernel/isRecord.js";

import type { AnalysisErrorProjection } from "../domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../domain/analysisErrorProjectionSchema.js";

/** CLI label and input diagnostics surrounding the strict canonical error projection. */
export const analysisCliErrorEnvelopeSchema = z
  .object({
    error: z.string().min(1),
    input_path: z.string().optional(),
    input_reason: z
      .enum(["invalid-json", "read-failed", "too-large"])
      .optional(),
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

/** The fields a CLI error envelope adds around its canonical projection. */
export interface CliErrorEnvelopeFields {
  readonly error: string;
  readonly input_path?: string;
  readonly input_reason?: "invalid-json" | "read-failed" | "too-large";
}

/** Read a serialized failure once, retaining any CLI-only envelope fields. */
export const readCliErrorDocument = (
  value: unknown,
):
  | {
      readonly envelope?: CliErrorEnvelopeFields;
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
  // The original value, not the parsed copy, keeps the caller's own facts.
  const {
    error,
    input_path: inputPath,
    input_reason: inputReason,
    ...projection
  } = value as z.infer<typeof analysisCliErrorEnvelopeSchema>;
  return {
    envelope: {
      error,
      ...(inputPath === undefined ? {} : { input_path: inputPath }),
      ...(inputReason === undefined ? {} : { input_reason: inputReason }),
    },
    projection: projection as unknown as AnalysisErrorProjection,
  };
};
