import {
  ProviderAdapterError,
  type ProviderAdapterErrorOptions,
} from "./providerAdapterError.js";

export interface ExaminedProviderOutcome {
  readonly failure_kind: "exited" | "protocol";
  readonly reason: string;
  readonly exit_code: number | null;
  readonly signal: string | null;
  readonly stop_requested?: boolean;
  readonly output_truncated?: boolean;
}

export class UnclassifiedProviderFailure extends ProviderAdapterError {
  constructor(
    providerId: string,
    operation: string,
    readonly examined: ExaminedProviderOutcome,
    options: ProviderAdapterErrorOptions = {},
  ) {
    super(providerId, operation, {
      ...options,
      diagnostics: { ...options.diagnostics, ...examined },
    });
  }
}
