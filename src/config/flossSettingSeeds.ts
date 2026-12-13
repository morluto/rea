import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";
import { FLOSS_SETTING_BOUNDS } from "../domain/floss/flossStrings.js";

const seed = (name: keyof typeof FLOSS_SETTING_BOUNDS) =>
  positiveDecimalIntegerSchema(
    FLOSS_SETTING_BOUNDS[name].minimum,
    FLOSS_SETTING_BOUNDS[name].maximum,
    "must be a positive decimal integer",
  );

/** Launch seeds of the floss settings, parsed by the shared configuration owner. */
export const FLOSS_SETTING_SEEDS = {
  REA_FLOSS_COMMAND_TIMEOUT_MS: seed("command_timeout_ms"),
  REA_FLOSS_MAX_OUTPUT_BYTES: seed("max_output_bytes"),
  REA_FLOSS_MAX_STRINGS: seed("max_strings"),
} as const;
