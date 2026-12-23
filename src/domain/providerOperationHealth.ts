export const PROVIDER_OPERATION_STATES = [
  "idle",
  "busy",
  "exited",
  "unreachable",
  "not_started",
  "unknown",
] as const;

export type ProviderOperationState = (typeof PROVIDER_OPERATION_STATES)[number];

export type HopperProcessProviderState = "exited" | "unreachable" | "unknown";

export const PROVIDER_RETRY_ACTIONS = [
  "retry",
  "wait",
  "restart_provider",
  "unknown",
] as const;

export type ProviderRetryAction = (typeof PROVIDER_RETRY_ACTIONS)[number];

export const PROVIDER_REQUEST_CALLER_STATES = [
  "waiting",
  "cancelled",
  "timed_out",
] as const;

export type ProviderRequestCallerState =
  (typeof PROVIDER_REQUEST_CALLER_STATES)[number];

export const PROVIDER_FAILURE_STAGES = [
  "launch",
  "connection",
  "analysis",
  "decompilation",
  "unknown",
] as const;

export type ProviderFailureStage = (typeof PROVIDER_FAILURE_STAGES)[number];

export interface ProviderOperationRequest {
  readonly requestId: number;
  readonly operation: string;
  readonly stage: ProviderFailureStage;
}

export interface ProviderOperationHealth {
  readonly state: ProviderOperationState;
  readonly stage: ProviderFailureStage | null;
  readonly retryAction: ProviderRetryAction | null;
  readonly exitCode: number | null;
  readonly requests: readonly ProviderOperationRequest[];
}

export const providerRetryAction = (
  state: ProviderOperationState,
  startupFailure = false,
): ProviderRetryAction | null => {
  if (state === "idle") return null;
  if (startupFailure && state === "exited") return "retry";
  switch (state) {
    case "busy":
      return "wait";
    case "exited":
    case "unreachable":
      return "restart_provider";
    case "not_started":
      return "retry";
    case "unknown":
      return "unknown";
  }
};

export const sharedProviderFailureStage = (
  requests: readonly ProviderOperationRequest[],
): ProviderFailureStage | null => {
  const first = requests[0]?.stage;
  if (first === undefined) return null;
  return requests.every((request) => request.stage === first)
    ? first
    : "unknown";
};
