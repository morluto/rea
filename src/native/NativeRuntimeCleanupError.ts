import type { NativeRuntimeCleanupFailure } from "./retryNativeRuntimeCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  AnalysisCleanupLeaseGroup,
  type AnalysisCleanupLease,
} from "../resources/index.js";

interface CleanupRuntime {
  readonly cleanupLease: AnalysisCleanupLease;
  resources(): readonly string[];
}

/** Keep runtime owners and their cleanup leases available after a failed release. */
export class NativeRuntimeCleanupError<
  Runtime extends CleanupRuntime,
> extends ProviderCleanupError {
  readonly runtimes: readonly Runtime[];

  constructor(
    providerId: string,
    label: string,
    failures: readonly NativeRuntimeCleanupFailure<Runtime>[],
    options: ConstructorParameters<typeof ProviderCleanupError>[3],
  ) {
    const runtimes = failures.map(({ runtime }) => runtime);
    const resources = () =>
      runtimes
        .filter((runtime) => !runtime.cleanupLease.released)
        .flatMap((runtime) => runtime.resources());
    super(
      providerId,
      resources(),
      {
        reason: `${label} runtime cleanup remains incomplete`,
        failures: failures.map(({ runtime, cause }) => ({
          resources: [...runtime.resources()],
          reason: errorMessage(cause),
        })),
      },
      {
        ...options,
        cause: new AggregateError(
          failures.map(({ cause }) => cause),
          `${label} runtime cleanup failed`,
        ),
      },
    );
    this.runtimes = runtimes;
    new AnalysisCleanupLeaseGroup(
      this,
      runtimes.map((runtime) => runtime.cleanupLease),
    );
    this.bindCleanupResourceOwner({
      get cleanupResources() {
        return resources();
      },
    });
  }
}
