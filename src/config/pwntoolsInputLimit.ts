import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";

import { MAXIMUM_PWNTOOLS_MAX_INPUT_BYTES } from "../domain/analysisResourceLimits.js";
import { currentAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import { PWNTOOLS_LIMITS } from "../domain/native/pwntoolsResourceLimits.js";

export const pwntoolsInputBytesSchema = positiveDecimalIntegerSchema(
  1,
  MAXIMUM_PWNTOOLS_MAX_INPUT_BYTES,
  "must be a positive decimal integer",
);

const CONSTRAINT =
  `REA_PWNTOOLS_MAX_INPUT_BYTES must be a decimal integer from 1 to ` +
  `${String(MAXIMUM_PWNTOOLS_MAX_INPUT_BYTES)} bytes, and REA never installs Python or packages.`;

export type PwntoolsInputBytes =
  | {
      readonly configured: true;
      readonly bytes: number;
      readonly source: "default" | "setting" | "runtime" | "request";
    }
  | { readonly configured: false; readonly error: string };

export const pwntoolsInputBytes = (
  environment: Readonly<NodeJS.ProcessEnv>,
): PwntoolsInputBytes => {
  const override =
    currentAnalysisOperationSnapshot()?.overrides["pwntools.max_input_bytes"];
  if (override !== undefined)
    return { configured: true, bytes: override, source: "runtime" };
  const value = environment.REA_PWNTOOLS_MAX_INPUT_BYTES;
  if (value === undefined)
    return {
      configured: true,
      bytes: PWNTOOLS_LIMITS.input_bytes,
      source: "default",
    };
  const parsed = pwntoolsInputBytesSchema.safeParse(value);
  return parsed.success
    ? { configured: true, bytes: parsed.data, source: "setting" }
    : { configured: false, error: CONSTRAINT };
};
