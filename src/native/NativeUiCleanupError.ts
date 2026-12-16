import type { NativeRuntimeCleanupFailure } from "./retryNativeRuntimeCleanup.js";
import type { NativeUiObservationResult } from "../domain/native/nativeUiObservation.js";
import type { NativeUiHelperRuntime } from "./NativeUiHelperRuntime.js";
import { NATIVE_UI_PROVIDER_IDENTITY } from "./NativeUiProviderIdentity.js";
import { NativeRuntimeCleanupError } from "./NativeRuntimeCleanupError.js";

/** Exact runtime owners remain reachable for standalone callers' cleanup retry. */
export class NativeUiCleanupError extends NativeRuntimeCleanupError<NativeUiHelperRuntime> {
  constructor(
    failures: readonly NativeRuntimeCleanupFailure<NativeUiHelperRuntime>[],
    operation: string,
    partialObservation?: NativeUiObservationResult,
  ) {
    super(NATIVE_UI_PROVIDER_IDENTITY.id, "Native UI", failures, {
      operation,
      partialObservation,
    });
  }
}
