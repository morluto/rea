import type { JsonValue } from "./jsonValue.js";
import { ProviderAdapterError } from "./providerAdapterError.js";
import type {
  AnalysisErrorOptions,
  AnalysisPartialObservation,
} from "./analysisErrorBase.js";

export class ProviderCleanupError extends ProviderAdapterError {
  override readonly userMessage =
    "Provider cleanup could not be fully confirmed. Review the reported local resources before opening another target.";

  readonly completedObservation: AnalysisPartialObservation | undefined;

  constructor(
    providerId: string,
    resources: readonly string[],
    diagnostics: Readonly<Record<string, JsonValue>>,
    options?: Omit<AnalysisErrorOptions, "diagnostics"> & {
      readonly operation?: string;
      readonly remediationAction?: string;
      readonly completedObservation?: AnalysisPartialObservation;
    },
  ) {
    const {
      operation = "close_binary",
      completedObservation,
      ...errorOptions
    } = options ?? {};
    super(providerId, operation, {
      ...errorOptions,
      diagnostics,
    });
    this.completedObservation = completedObservation;
    this.markCleanupIncomplete(true);
    this.setCleanupResources(resources);
  }
}
