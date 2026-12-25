import {
  MAX_GHIDRA_DECOMPILE_TIMEOUT_SECONDS,
  MAX_NODE_TIMER_DELAY_MS,
} from "../domain/analysisResourceLimits.js";
import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";

export const DEFAULT_SWIFTC_COMPILE_TIMEOUT_MS = 120_000;

export const ghidraDecompileTimeoutSchema = positiveDecimalIntegerSchema(
  1,
  MAX_GHIDRA_DECOMPILE_TIMEOUT_SECONDS,
  "must be a positive decimal integer",
);

export const providerStartupTimeoutSchema = positiveDecimalIntegerSchema(
  1,
  MAX_NODE_TIMER_DELAY_MS,
  "must be a positive decimal integer",
);
