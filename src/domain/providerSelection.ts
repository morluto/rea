import { z } from "zod";

export const analysisProviderIdSchema = z
  .string()
  .min(1)
  .regex(/^[a-z][a-z0-9\x2d]*$/u)
  .refine((value) => value !== "auto", {
    message: "auto is reserved for provider selection",
  });

export const analysisProviderSelectorSchema = z.union([
  z.literal("auto"),
  analysisProviderIdSchema,
]);

export const NATIVE_ANALYSIS_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "hopper",
  "ghidra",
  "ida",
  "binary-ninja",
  "kuna",
  "binary-ninja-headless",
]);

export const PROVIDER_REJECTION_CODES = [
  "not_configured",
  "executable_missing",
  "runtime_missing",
  "runtime_unavailable",
  "unsupported_host",
  "unsupported_version",
  "target_kind_unsupported",
  "target_format_unsupported",
  "architecture_unsupported",
  "target_role_unsupported",
  "managed_target_unsupported",
  "function_bounds_unsupported",
  "open_options_invalid",
  "version_unresolved",
] as const;

export type AnalysisProviderSelector = z.infer<
  typeof analysisProviderSelectorSchema
>;

export type ProviderRejectionCode = (typeof PROVIDER_REJECTION_CODES)[number];
