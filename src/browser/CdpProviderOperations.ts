import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, type Result } from "../domain/result.js";
import { RetryableClose } from "../kernel/RetryableClose.js";

export class CdpProviderOperations {
  readonly #close = new RetryableClose();
  #active = 0;
  #drained: Promise<void> | undefined;
  #notify: (() => void) | undefined;

  constructor(
    private readonly providerId: string,
    private readonly name: "Browser" | "Electron",
  ) {}

  async run<Value>(
    operation: BrowserObservationOperation,
    work: () => Promise<Result<Value, AnalysisError>>,
  ): Promise<Result<Value, AnalysisError>> {
    if (this.#drained !== undefined)
      return err(
        new ProviderAdapterError(this.providerId, operation, {
          diagnostics: { reason: "provider_closed" },
          userMessage: `${this.name} provider is closed to new observations.`,
        }),
      );
    this.#active += 1;
    try {
      return await work();
    } finally {
      this.#active -= 1;
      if (this.#active === 0) {
        this.#notify?.();
        this.#notify = undefined;
      }
    }
  }

  close(cleanup: (drained: Promise<void>) => Promise<void>): Promise<void> {
    return this.#close.run(() => {
      this.#drained ??=
        this.#active === 0
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              this.#notify = resolve;
            });
      return cleanup(this.#drained);
    });
  }
}
