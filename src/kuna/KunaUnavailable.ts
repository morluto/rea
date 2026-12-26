import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { KUNA_PROVIDER_ID } from "./KunaRelease.js";

export const kunaUnavailable = (
  operation: string,
  reason: string,
  options: NonNullable<
    ConstructorParameters<typeof AnalysisCapabilityUnavailableError>[3]
  > = {},
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(KUNA_PROVIDER_ID, operation, reason, {
    ...options,
    userMessage: reason,
  });
