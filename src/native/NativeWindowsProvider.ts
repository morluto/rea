import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  AnalysisCapabilityUnavailableError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { WindowsProcessSamplingResult } from "../domain/native/windowsProcessSampling.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  createAnalysisExecution,
  type AnalysisClient,
  type AnalysisExecution,
  type AnalysisOperation,
  type AnalysisProvider,
  type CapabilityDescriptor,
  type ExecutionOptions,
  type ProviderIdentity,
} from "../ports/AnalysisProvider.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import type { WindowsNativeAuthority } from "../windows/WindowsNativeLoader.js";
import {
  createWindowsProcessSampleRuntime,
  NativeWindowsCleanupError,
  type WindowsProcessSampleRuntime,
  type WindowsProcessSampleWorkerLauncher,
} from "./NativeWindowsProcessSampleRuntime.js";
import { NATIVE_WINDOWS_PROVIDER_IDENTITY } from "./NativeWindowsProviderIdentity.js";
import { nativeWindowsCapabilities } from "./NativeWindowsProviderMetadata.js";
import {
  finalizeWindowsProcessSampling,
  sampleWindowsProcess,
  type WindowsProcessSampleProbe,
} from "./WindowsProcessSampling.js";

const IDENTITY = NATIVE_WINDOWS_PROVIDER_IDENTITY;

/** Windows-only read-only native process sampling provider. */
export class NativeWindowsProvider implements AnalysisProvider {
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #capabilities: readonly CapabilityDescriptor[];

  constructor(
    environment: Readonly<NodeJS.ProcessEnv> = {},
    private readonly platform: NodeJS.Platform = HOST_PLATFORM.platform,
    private readonly getWindowsAuthority?: () => WindowsNativeAuthority,
    private readonly launchWorker?: WindowsProcessSampleWorkerLauncher,
    private readonly sampleProbe?: WindowsProcessSampleProbe,
  ) {
    this.#environment = snapshotEnvironment(environment, platform);
    this.#capabilities = nativeWindowsCapabilities(platform);
  }

  identity(): ProviderIdentity {
    return IDENTITY;
  }

  capabilities(): readonly CapabilityDescriptor[] {
    return this.#capabilities;
  }

  createClient(target: BinaryTarget): AnalysisClient {
    return new NativeWindowsClient(
      target,
      this.#environment,
      this.platform,
      this.#capabilities,
      this.getWindowsAuthority,
      this.launchWorker,
      this.sampleProbe,
    );
  }
}

class NativeWindowsClient implements AnalysisClient {
  readonly #pendingRuntimes = new Set<WindowsProcessSampleRuntime>();
  #tail: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(
    private readonly target: BinaryTarget,
    private readonly environment: Readonly<NodeJS.ProcessEnv>,
    private readonly platform: NodeJS.Platform,
    private readonly capabilities: readonly CapabilityDescriptor[],
    private readonly getWindowsAuthority?: () => WindowsNativeAuthority,
    private readonly launchWorker?: WindowsProcessSampleWorkerLauncher,
    private readonly sampleProbe?: WindowsProcessSampleProbe,
  ) {}

  execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (this.#closed)
      return Promise.resolve(
        err(
          new AnalysisCapabilityUnavailableError(
            IDENTITY.id,
            operation,
            "Native Windows provider client is closed",
          ),
        ),
      );
    if (options?.signal?.aborted === true)
      return Promise.resolve(err(cancelledBy(operation, options.signal)));
    if (operation === "health") {
      return Promise.resolve(
        ok(
          createAnalysisExecution(
            {
              status: this.capabilities.some(({ available }) => available)
                ? "ready"
                : "unavailable",
              platform: this.platform,
              operations: this.capabilities.map(({ operation: name }) => name),
            },
            IDENTITY,
          ),
        ),
      );
    }
    if (operation !== "sample_windows_process")
      return Promise.resolve(
        err(
          new AnalysisCapabilityUnavailableError(
            IDENTITY.id,
            operation,
            `Operation ${operation} is not supported by ${IDENTITY.id}`,
          ),
        ),
      );
    if (this.platform !== "win32")
      return Promise.resolve(
        err(
          new AnalysisCapabilityUnavailableError(
            IDENTITY.id,
            operation,
            "Windows read-only process sampling requires Windows.",
          ),
        ),
      );
    return this.#serialize(async () => {
      if (this.#closed)
        return err(
          new AnalysisCapabilityUnavailableError(
            IDENTITY.id,
            operation,
            "Native Windows provider client is closed",
          ),
        );
      const earlierCleanupFailures = await this.#retryCleanup();
      if (earlierCleanupFailures.length > 0)
        return err(this.#cleanupFailure(earlierCleanupFailures, operation));
      const runtime =
        this.sampleProbe === undefined
          ? createWindowsProcessSampleRuntime(
              this.environment,
              this.getWindowsAuthority,
              this.launchWorker,
            )
          : undefined;
      if (runtime !== undefined) this.#pendingRuntimes.add(runtime);
      let sampled: Result<WindowsProcessSamplingResult, AnalysisError>;
      try {
        sampled = await sampleWindowsProcess(this.target, parameters, {
          environment: this.environment,
          platform: this.platform,
          signal: options?.signal,
          ...(runtime === undefined ? {} : { runtime }),
          ...(this.sampleProbe === undefined
            ? {}
            : { probe: this.sampleProbe }),
        });
      } catch (cause: unknown) {
        sampled = err(
          cause instanceof AnalysisError
            ? cause
            : new ProviderAdapterError(IDENTITY.id, operation, { cause }),
        );
      }
      if (runtime !== undefined) {
        try {
          await runtime.close();
          this.#pendingRuntimes.delete(runtime);
        } catch (cause: unknown) {
          sampled = finalizeWindowsProcessSampling(sampled, options?.signal);
          const cleanup = this.#cleanupFailure(
            [{ runtime, cause }],
            operation,
            sampled.ok ? sampled.value : undefined,
          );
          return err(
            sampled.ok
              ? cleanup
              : analysisErrorWithCleanupDependencies(
                  sampled.error,
                  cleanup,
                  operation,
                ),
          );
        }
      }
      sampled = finalizeWindowsProcessSampling(sampled, options?.signal);
      return sampled.ok
        ? ok(
            createAnalysisExecution(sampled.value, IDENTITY, {
              limitations: sampled.value.limitations,
            }),
          )
        : sampled;
    });
  }

  close(): Promise<Result<null, AnalysisError>> {
    return this.#serialize(async () => {
      const failures = await this.#retryCleanup();
      if (failures.length > 0)
        return err(this.#cleanupFailure(failures, "close_binary"));
      this.#closed = true;
      return ok(null);
    });
  }

  #serialize<Value>(operation: () => Promise<Value>): Promise<Value> {
    const call = this.#tail.then(operation, operation);
    this.#tail = call.then(
      () => undefined,
      () => undefined,
    );
    return call;
  }

  async #retryCleanup(): Promise<
    Array<{
      readonly runtime: WindowsProcessSampleRuntime;
      readonly cause: unknown;
    }>
  > {
    const failures: Array<{
      readonly runtime: WindowsProcessSampleRuntime;
      readonly cause: unknown;
    }> = [];
    for (const runtime of this.#pendingRuntimes) {
      try {
        await runtime.close();
        this.#pendingRuntimes.delete(runtime);
      } catch (cause: unknown) {
        failures.push({ runtime, cause });
      }
    }
    return failures;
  }

  #cleanupFailure(
    failures: readonly {
      readonly runtime: WindowsProcessSampleRuntime;
      readonly cause: unknown;
    }[],
    operation: string,
    partialObservation?: WindowsProcessSamplingResult,
  ): ProviderCleanupError {
    return new NativeWindowsCleanupError(
      failures,
      operation,
      partialObservation,
    );
  }
}
