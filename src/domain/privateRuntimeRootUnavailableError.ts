import { RuntimeControlUnavailableError } from "./runtimeControlUnavailableError.js";

export class PrivateRuntimeRootUnavailableError extends RuntimeControlUnavailableError {
  readonly code = "private-runtime-root-authority-unavailable";

  constructor(
    message: string,
    options?: ErrorOptions & { readonly retryable?: boolean },
  ) {
    super(message, options);
    this.name = "PrivateRuntimeRootUnavailableError";
  }
}
