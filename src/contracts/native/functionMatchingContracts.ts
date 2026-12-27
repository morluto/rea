import { z } from "zod";
import {
  borrowEvidenceInput,
  borrowEvidenceArray,
} from "../../domain/evidenceReference.js";

const input = borrowEvidenceInput();
const observations = borrowEvidenceArray();

export const matchNativeFunctionsInputSchema = z.strictObject({
  left: input.describe(
    "Left list_procedures Evidence or exact retained reference",
  ),
  right: input.describe(
    "Right list_procedures Evidence or exact retained reference",
  ),
  left_observations: observations
    .default([])
    .describe(
      "Optional same-context list_names, procedure_info, read_bytes or analyze_function Evidence",
    ),
  right_observations: observations
    .default([])
    .describe(
      "Optional same-context list_names, procedure_info, read_bytes or analyze_function Evidence",
    ),
  detail: z.enum(["summary", "complete"]).default("summary"),
});

export type MatchNativeFunctionsInput = z.output<
  typeof matchNativeFunctionsInputSchema
>;
