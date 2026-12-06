import type { NativeUiToolName } from "../contracts/native/nativeToolContracts.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  DEFAULT_NATIVE_UI_DEADLINE_MS,
  readNativeDeadline,
} from "../domain/native/nativeDeadlines.js";
import type { NativeUiObservationResult } from "../domain/native/nativeUiObservation.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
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
import type { WindowsNativeAuthority } from "../windows/WindowsNativeLoader.js";
import {
  createNativeUiHelperRuntime,
  type NativeUiHelperRuntime,
} from "./NativeUiHelperRuntime.js";
import {
  createWindowsNativeUiHelperRuntime,
  type WindowsUiWorkerLauncher,
} from "./NativeWindowsUiHelperRuntime.js";
import { NativeUiCleanupError } from "./NativeUiCleanupError.js";
import { NativeUiInterruptionControl } from "./NativeUiInterruptionControl.js";
import {
  finishNativeUiObservation,
  observeNativeUi,
} from "./NativeUiObservation.js";
import { NATIVE_UI_PROVIDER_IDENTITY } from "./NativeUiProviderIdentity.js";
import { nativeUiCapabilities } from "./NativeUiProviderMetadata.js";

const IDENTITY = NATIVE_UI_PROVIDER_IDENTITY;

/** Cross-platform provider owning native desktop window observation and UI scenarios. */
export class NativeUiProvider implements AnalysisProvider {
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #capabilities: readonly CapabilityDescriptor[];

  constructor(
    environment: Readonly<NodeJS.ProcessEnv> = {},
    private readonly platform: NodeJS.Platform = HOST_PLATFORM.platform,
    private readonly getWindowsAuthority?: () => WindowsNativeAuthority,
    private readonly launchWindowsWorker?: WindowsUiWorkerLauncher,
  ) {
    this.#environment = snapshotEnvironment(environment, platform);
    this.#capabilities = nativeUiCapabilities(platform);
  }

  identity(): ProviderIdentity {
    return IDENTITY;
  }

  capabilities(): readonly CapabilityDescriptor[] {
    return this.#capabilities;
  }

  createClient(target: BinaryTarget): AnalysisClient {
    return new NativeUiClient(
      target,
      this.#environment,
      this.platform,
      this.#capabilities,
      this.getWindowsAuthority,
      this.launchWindowsWorker,
    );
  }
}

class NativeUiClient implements AnalysisClient {
  readonly #pendingRuntimes = new Set<NativeUiHelperRuntime>();
  #tail: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(
    private readonly target: BinaryTarget,
    private readonly environment: Readonly<NodeJS.ProcessEnv>,
    private readonly platform: NodeJS.Platform,
    private readonly capabilities: readonly CapabilityDescriptor[],
    private readonly getWindowsAuthority?: () => WindowsNativeAuthority,
    private readonly launchWindowsWorker?: WindowsUiWorkerLauncher,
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
            "Native UI provider client is closed",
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
    if (
      operation !== "observe_native_ui" &&
      operation !== "capture_native_ui_scenario"
    )
      return Promise.resolve(
        err(
          new AnalysisCapabilityUnavailableError(
            IDENTITY.id,
            operation,
            `Operation ${operation} is not supported by ${IDENTITY.id}`,
          ),
        ),
      );
    if (this.platform !== "darwin" && this.platform !== "win32")
      return Promise.resolve(
        err(
          new AnalysisCapabilityUnavailableError(
            IDENTITY.id,
            operation,
            "Native UI observation requires macOS or Windows.",
          ),
        ),
      );
    return this.#observe(operation, parameters, options?.signal);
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

  #observe(
    operation: NativeUiToolName,
    parameters: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    return this.#serialize(async () => {
      if (this.#closed)
        return err(
          new AnalysisCapabilityUnavailableError(
            IDENTITY.id,
            operation,
            "Native UI provider client is closed",
          ),
        );
      const earlierCleanupFailures = await this.#retryCleanup();
      if (earlierCleanupFailures.length > 0)
        return err(this.#cleanupFailure(earlierCleanupFailures, operation));
      const deadline = readNativeDeadline(
        parameters.native_ui_deadline_ms,
        DEFAULT_NATIVE_UI_DEADLINE_MS,
      );
      if (!deadline.ok)
        return err(
          new AnalysisInputError(operation, { userMessage: deadline.message }, [
            {
              path: ["native_ui_deadline_ms"],
              reason: deadline.reason,
              message: deadline.message,
              minimum: 1,
              maximum: MAX_NODE_TIMER_DELAY_MS,
            },
          ]),
        );
      const runtime =
        this.platform === "win32"
          ? createWindowsNativeUiHelperRuntime(
              operation,
              this.environment,
              deadline.timeoutMs,
              this.getWindowsAuthority,
              this.launchWindowsWorker,
            )
          : createNativeUiHelperRuntime(this.environment, deadline.timeoutMs);
      const interruption = new NativeUiInterruptionControl(
        signal,
        runtime.signal,
        deadline.timeoutMs,
      );
      try {
        this.#pendingRuntimes.add(runtime);
        let result: Awaited<ReturnType<typeof observeNativeUi>>;
        try {
          result = await observeNativeUi(this.target, operation, parameters, {
            environment: this.environment,
            platform: this.platform,
            runtime,
            interruption,
          });
        } catch (cause: unknown) {
          result = err(
            cause instanceof AnalysisError
              ? cause
              : new ProviderAdapterError(IDENTITY.id, operation, { cause }),
          );
        }
        try {
          await runtime.close();
          this.#pendingRuntimes.delete(runtime);
        } catch (cause: unknown) {
          result = finishNativeUiObservation(result, operation, interruption);
          const cleanup = this.#cleanupFailure(
            [{ runtime, cause }],
            operation,
            result.ok ? result.value : undefined,
          );
          return err(
            result.ok
              ? cleanup
              : analysisErrorWithCleanupDependencies(
                  result.error,
                  cleanup,
                  operation,
                ),
          );
        }
        result = finishNativeUiObservation(result, operation, interruption);
        return result.ok
          ? ok(
              createAnalysisExecution(result.value, IDENTITY, {
                limitations: result.value.limitations,
              }),
            )
          : result;
      } finally {
        interruption.dispose();
      }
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
    Array<{ readonly runtime: NativeUiHelperRuntime; readonly cause: unknown }>
  > {
    const failures: Array<{
      readonly runtime: NativeUiHelperRuntime;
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
      readonly runtime: NativeUiHelperRuntime;
      readonly cause: unknown;
    }[],
    operation: string,
    partialObservation?: NativeUiObservationResult,
  ): ProviderCleanupError {
    return new NativeUiCleanupError(failures, operation, partialObservation);
  }
}
