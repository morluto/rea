import { AnalysisCapabilityUnavailableError } from "./analysisErrorCore.js";
import type { JsonValue } from "./jsonValue.js";

export const providerConfigurationRefusal = (
  providerId: string,
  operation: string,
  failure: Error & {
    readonly remediation: string;
    readonly diagnostics?: Readonly<Record<string, JsonValue>>;
  },
): AnalysisCapabilityUnavailableError => {
  const message = /[.!?]$/u.test(failure.message)
    ? failure.message
    : `${failure.message}.`;
  return new AnalysisCapabilityUnavailableError(
    providerId,
    operation,
    failure.message,
    {
      cause: failure,
      userMessage: message,
      remediationAction: failure.remediation,
      diagnostics: failure.diagnostics,
    },
  );
};
