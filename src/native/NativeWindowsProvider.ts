import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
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
import type { WindowsNativeAuthority } from "../windows/WindowsNativeLoader.js";
import { NATIVE_WINDOWS_PROVIDER_IDENTITY } from "./NativeWindowsProviderIdentity.js";
import { nativeWindowsCapabilities } from "./NativeWindowsProviderMetadata.js";
import {
  sampleWindowsProcess,
  type WindowsProcessSampleProbe,
} from "./WindowsProcessSampling.js";

const IDENTITY = NATIVE_WINDOWS_PROVIDER_IDENTITY;

/** Windows-only read-only native process sampling provider. */
export class NativeWindowsProvider implements AnalysisProvider {
  readonly #capabilities: readonly CapabilityDescriptor[];

  constructor(
    private readonly platform: NodeJS.Platform = HOST_PLATFORM.platform,
    private readonly getWindowsAuthority?: () => WindowsNativeAuthority,
    private readonly sampleProbe?: WindowsProcessSampleProbe,
  ) {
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
      this.platform,
      this.#capabilities,
      this.getWindowsAuthority,
      this.sampleProbe,
    );
  }
}

class NativeWindowsClient implements AnalysisClient {
  #tail: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(
    private readonly target: BinaryTarget,
    private readonly platform: NodeJS.Platform,
    private readonly capabilities: readonly CapabilityDescriptor[],
    private readonly getWindowsAuthority?: () => WindowsNativeAuthority,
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
      try {
        const sampled = await sampleWindowsProcess(this.target, parameters, {
          platform: this.platform,
          signal: options?.signal,
          ...(this.getWindowsAuthority === undefined
            ? {}
            : { getAuthority: this.getWindowsAuthority }),
          ...(this.sampleProbe === undefined
            ? {}
            : { probe: this.sampleProbe }),
        });
        return sampled.ok
          ? ok(
              createAnalysisExecution(sampled.value, IDENTITY, {
                limitations: sampled.value.limitations,
              }),
            )
          : sampled;
      } catch (cause: unknown) {
        return err(
          cause instanceof AnalysisError
            ? cause
            : new ProviderAdapterError(IDENTITY.id, operation, { cause }),
        );
      }
    });
  }

  close(): Promise<Result<null, AnalysisError>> {
    return this.#serialize(async () => {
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
}
