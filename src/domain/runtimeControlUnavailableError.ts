import { AnalysisCapabilityUnavailableError } from "./analysisErrorCore.js";

export abstract class RuntimeControlUnavailableError extends Error {
  abstract readonly code: string;
  readonly retryable: boolean;
  readonly remediationAction: string | undefined;

  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly retryable?: boolean;
      readonly remediationAction?: string;
    },
  ) {
    super(message, options);
    this.retryable = options?.retryable ?? false;
    this.remediationAction = options?.remediationAction;
  }
}

export const runtimeControlCapabilityError = (
  providerId: string,
  operation: string,
  cause: RuntimeControlUnavailableError,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(providerId, operation, cause.message, {
    cause,
    ...(cause.retryable ? { retry: "same_call" as const } : {}),
    ...(cause.remediationAction === undefined
      ? {}
      : {
          userMessage: cause.message,
          remediationAction: cause.remediationAction,
        }),
  });
