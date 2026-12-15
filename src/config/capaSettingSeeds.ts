import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";
import { CAPA_SETTING_BOUNDS } from "../domain/capa/capaMatches.js";

const seed = (name: keyof typeof CAPA_SETTING_BOUNDS) =>
  positiveDecimalIntegerSchema(
    CAPA_SETTING_BOUNDS[name].minimum,
    CAPA_SETTING_BOUNDS[name].maximum,
    "must be a positive decimal integer",
  );

/** Launch seeds of the capa settings, parsed by the shared configuration owner. */
export const CAPA_SETTING_SEEDS = {
  REA_CAPA_COMMAND_TIMEOUT_MS: seed("command_timeout_ms"),
  REA_CAPA_MAX_OUTPUT_BYTES: seed("max_output_bytes"),
  REA_CAPA_MAX_MATCHES_PER_RULE: seed("max_matches_per_rule"),
} as const;
