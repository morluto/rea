import {
  AnalysisError,
  type AnalysisErrorOptions,
} from "./analysisErrorBase.js";

export interface ProviderAdapterErrorOptions extends AnalysisErrorOptions {
  readonly userMessage?: string;
  readonly remediationAction?: string;
  readonly providerWide?: boolean;
}

export class ProviderAdapterError extends AnalysisError {
  readonly _tag = "ProviderAdapterError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;
  readonly #providerWide: boolean;

  constructor(
    readonly providerId: string,
    readonly operation: string,
    options: ProviderAdapterErrorOptions = {},
  ) {
    const { providerWide = true, ...errorOptions } = options;
    super(
      `Provider ${providerId} adapter failed during ${operation}`,
      errorOptions,
    );
    this.userMessage = options.userMessage;
    this.remediationAction = options.remediationAction;
    this.#providerWide = providerWide;
  }

  override get providerWide(): boolean {
    return this.#providerWide;
  }
}

export const closedAnalysisClientError = (
  providerId: string,
  operation: string,
): ProviderAdapterError =>
  new ProviderAdapterError(providerId, operation, {
    userMessage: `The ${providerId} analysis client for this session was closed before ${operation} ran.`,
    remediationAction:
      "Open the target again with open_binary, or rerun the CLI command, then send the request to the new session.",
    diagnostics: { reason: "client_closed" },
  });
