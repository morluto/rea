import { z } from "zod";

import type { AnalysisProviderSelector } from "./providerSelection.js";

export const providerLanguageProviderSchema = z.literal("ghidra");
export type ProviderLanguageProvider = z.infer<
  typeof providerLanguageProviderSchema
>;

export interface ProviderLanguageSelection {
  readonly provider: ProviderLanguageProvider;
  readonly languageId: string;
  readonly compilerSpecId: string;
}

export const providerLanguageIdentitySchema = z.strictObject({
  provider: providerLanguageProviderSchema,
  language_id: z.string().min(1),
  compiler_spec_id: z.string().min(1),
});
export type ProviderLanguageIdentity = z.infer<
  typeof providerLanguageIdentitySchema
>;

export const providerLanguageIdentity = (
  selection: ProviderLanguageSelection,
): ProviderLanguageIdentity => ({
  provider: selection.provider,
  language_id: selection.languageId,
  compiler_spec_id: selection.compilerSpecId,
});

export const providerLanguageProviderIssue = (
  selection: ProviderLanguageSelection | undefined,
  provider: AnalysisProviderSelector | undefined,
): string | undefined =>
  selection === undefined || provider === selection.provider
    ? undefined
    : `provider_language names ${selection.provider}; provider_id must select ${selection.provider}${
        provider === undefined || provider === "auto"
          ? " explicitly, not automatic selection"
          : `, not ${provider}`
      }`;
