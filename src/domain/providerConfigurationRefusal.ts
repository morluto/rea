import { AnalysisCapabilityUnavailableError } from "./analysisErrorCore.js";
import type { JsonValue } from "./jsonValue.js";

/** Project a provider-owned configuration failure and its repair instruction. */
export const providerConfigurationRefusal = (
  providerId: string,
  operation: string,
  failure: Error & {
    /** A complete repair sentence owned by the failing configuration. */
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
