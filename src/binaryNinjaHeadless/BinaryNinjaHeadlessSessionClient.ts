import type { Logger } from "pino";
import { binaryNinjaFailureDialect } from "./BinaryNinjaHeadlessFailures.js";

import {
  createAnalysisExecution,
  type AnalysisClient,
  type AnalysisExecution,
  type AnalysisOperation,
  type ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  cancelledBy,
  AnalysisCapabilityUnavailableError,
  AnalysisProtocolError,
} from "../domain/analysisErrorCore.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { AbortedWait, waitForAbortable } from "../process/AbortablePromise.js";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import {
  BinaryNinjaHeadlessBridgeProcess,
  type BinaryNinjaHeadlessLauncher,
} from "./BinaryNinjaHeadlessBridgeProcess.js";
import type { AvailableBinaryNinjaHeadlessInstallation } from "./BinaryNinjaHeadlessInstallation.js";
import {
  BinaryNinjaHeadlessOperationRunner,
  type BinaryNinjaOperationOutcome,
  type BinaryNinjaRegexOptions,
} from "./BinaryNinjaHeadlessOperationRunner.js";
import {
  bridgeHealthSchema,
  bridgeOverviewSchema,
  type BinaryNinjaBridgeOverview,
  type BinaryNinjaBridgeReadyFrame,
} from "./BinaryNinjaHeadlessProtocolValues.js";
import {
  BINARY_NINJA_HEADLESS_LIMITATIONS,
  BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY,
  binaryNinjaHeadlessLimitationsFor,
  isBinaryNinjaHeadlessOperation,
} from "./BinaryNinjaHeadlessProviderCapabilities.js";

const PROVIDER_ID = BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY.id;
export const BINARY_NINJA_BRIDGE_ENVIRONMENT: Readonly<NodeJS.ProcessEnv> =
  Object.freeze({
    BN_DISABLE_USER_PLUGINS: "1",
    BN_DISABLE_REPOSITORY_PLUGINS: "1",
    BN_DISABLE_USER_SETTINGS: "1",
  });

export const binaryNinjaBridgeArguments = (
  bridgeScriptPath: string,
  apiDir: string,
): readonly string[] => [
  "-I",
  "-B",
  "-X",
  "utf8",
  "-u",
  bridgeScriptPath,
  "--api-dir",
  apiDir,
];

export interface BinaryNinjaHeadlessSessionClientOptions extends BinaryNinjaRegexOptions {
  readonly target: BinaryTarget;
  readonly profile?: AnalysisProfileCommitment | undefined;
  readonly installation: AvailableBinaryNinjaHeadlessInstallation;
  readonly bridgeScriptPath: string;
  readonly startupTimeoutMs: number;
  readonly hostEnvironment: Readonly<NodeJS.ProcessEnv>;
  readonly platform?: NodeJS.Platform | undefined;
  readonly runId?: string | undefined;
  readonly launcher?: BinaryNinjaHeadlessLauncher | undefined;

  readonly maxReplyBytes?: number | undefined;
  readonly logger?: Logger | undefined;
}

interface StartedBridge {
  readonly bridge: BinaryNinjaHeadlessBridgeProcess;
  readonly startupTimeoutMs: number;
  readonly ready: BinaryNinjaBridgeReadyFrame;
  readonly overview: BinaryNinjaBridgeOverview;
  readonly runner: BinaryNinjaHeadlessOperationRunner;
}

export class BinaryNinjaHeadlessSessionClient implements AnalysisClient {
  readonly #options: BinaryNinjaHeadlessSessionClientOptions;
  #tail: Promise<void> = Promise.resolve();
  #owned:
    | {
        readonly bridge: BinaryNinjaHeadlessBridgeProcess;
        readonly started?: StartedBridge;
      }
    | undefined;
  #closing = false;
  #closePromise: Promise<Result<null, AnalysisError>> | undefined;

  constructor(options: BinaryNinjaHeadlessSessionClientOptions) {
    this.#options = options;
  }

  execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const previous = this.#tail;
    const call = waitForAbortable(previous, options?.signal).then<
      Result<AnalysisExecution, AnalysisError>
    >((turn) =>
      turn instanceof AbortedWait
        ? err(cancelledBy(operation, turn))
        : this.#execute(operation, parameters, options),
    );
    const settled = call.then(
      () => undefined,
      () => undefined,
    );
    this.#tail = previous.then(() => settled);
    return call;
  }

  #executionRefusal(
    operation: AnalysisOperation,
    signal: AbortSignal | undefined,
  ) {
    if (this.#closing)
      return new ProviderAdapterError(PROVIDER_ID, operation, {
        diagnostics: { reason: "client_closed" },
      });
    return signal?.aborted === true
      ? cancelledBy(operation, signal)
      : undefined;
  }

  async #execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const signal = options?.signal;
    const refusal = this.#executionRefusal(operation, signal);
    if (refusal !== undefined) return err(refusal);
    if (operation !== "health" && !isBinaryNinjaHeadlessOperation(operation))
      return err(
        new AnalysisCapabilityUnavailableError(
          PROVIDER_ID,
          operation,
          "This adapter serves read-only headless Binary Ninja analysis operations only.",
        ),
      );
    let admitted = parameters;
    if (operation !== "health") {
      const { parseBinaryNinjaHeadlessInput } =
        await import("./BinaryNinjaHeadlessInput.js");
      const interrupted = this.#executionRefusal(operation, signal);
      if (interrupted !== undefined) return err(interrupted);
      const parsed = parseBinaryNinjaHeadlessInput(
        operation,
        parameters,
        this.#options.target,
      );
      if (!parsed.ok) return parsed;
      admitted = parsed.value;
    }
    const owned = this.#owned;
    let started = owned?.bridge.failed ? undefined : owned?.started;
    let deadline: ProviderStartupDeadline | undefined;
    try {
      if (owned !== undefined && started === undefined) {
        const cleanup = await this.#retire(operation);
        if (cleanup !== undefined) return err(cleanup);
      }
      if (started === undefined || operation === "health") {
        deadline = new ProviderStartupDeadline(
          started?.startupTimeoutMs ?? this.#options.startupTimeoutMs,
          options?.signal,
        );
        try {
          started ??= await this.#start(operation, deadline);
          if (operation === "health") {
            const health = await this.#health(started, deadline.signal);
            return ok(this.#execution(operation, started, health));
          }
        } finally {
          deadline.dispose();
        }
      }
      const outcome = await started.runner.run(operation, admitted, options);
      return ok(this.#execution(operation, started, outcome));
    } catch (cause: unknown) {
      const failure = classifyProviderFailure(
        cause,
        binaryNinjaFailureDialect(
          operation,
          this.#options.target,
          options,
          operation === "health" ? deadline : undefined,
        ),
      );
      return err(
        started !== undefined &&
          (started.bridge.failed || operation === "health")
          ? await this.#retireFailed(operation, failure)
          : failure,
      );
    }
  }

  #execution(
    operation: AnalysisOperation,
    started: StartedBridge,
    outcome: BinaryNinjaOperationOutcome,
  ): AnalysisExecution {
    return createAnalysisExecution(
      outcome.result,
      BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY,
      {
        ...(outcome.rawResult === undefined
          ? {}
          : {
              rawResult: {
                engine: this.#engineFacts(started),
                bridge: outcome.rawResult,
              },
            }),
        sessionLimitations: BINARY_NINJA_HEADLESS_LIMITATIONS,
        limitations: [
          ...binaryNinjaHeadlessLimitationsFor(operation),
          ...(outcome.limitations ?? []),
        ],
        locations: [
          { kind: "artifact-path", path: this.#options.target.path },
          ...(outcome.locations ?? []),
        ],
        ...(outcome.relationshipCoverage === undefined
          ? {}
          : { relationshipCoverage: outcome.relationshipCoverage }),
        ...(this.#options.profile === undefined
          ? {}
          : { analysisProfile: this.#options.profile }),
      },
    );
  }

  #engineFacts(started: StartedBridge): JsonValue {
    return {
      core_version: started.ready.core_version,
      build_id: started.ready.build_id,
      product_type: started.ready.product_type,
      python_version: started.ready.python_version,
      user_plugins_disabled: started.ready.user_plugins_disabled,
      repository_plugins_disabled: started.ready.repository_plugins_disabled,
      user_settings_disabled: started.ready.user_settings_disabled,
      view_type: started.overview.view_type,
      raw_sha256: started.overview.raw_sha256,
      raw_length: started.overview.raw_length,
      architecture: started.overview.architecture,
      platform: started.overview.platform,
    };
  }

  async #health(
    started: StartedBridge,
    signal: AbortSignal,
  ): Promise<BinaryNinjaOperationOutcome> {
    const health = bridgeHealthSchema.parse(
      await started.bridge.request("health", {}, signal),
    );
    if (
      !health.open ||
      health.path !== started.overview.path ||
      health.core_version !== started.ready.core_version
    )
      throw new AnalysisProtocolError(
        "Binary Ninja no longer reports the opened file and engine identity.",
      );
    return {
      result: {
        ready: health.open,
        engine: this.#engineFacts(started),
        analysis_state: health.analysis_state ?? null,
        path: this.#options.target.path,
        entry_point: started.overview.entry_point,
        function_count: started.overview.function_count,
        string_count: health.string_count,
        load_and_analysis_ms: started.overview.load_and_analysis_ms ?? null,
      },
    };
  }

  async #start(
    operation: string,
    deadline: ProviderStartupDeadline,
  ): Promise<StartedBridge> {
    if (deadline.signal.aborted) throw cancelledBy(operation, deadline.signal);
    const { installation, target } = this.#options;
    const bridge = new BinaryNinjaHeadlessBridgeProcess({
      command: installation.pythonPath,
      arguments: binaryNinjaBridgeArguments(
        this.#options.bridgeScriptPath,
        installation.apiDir,
      ),
      env: BINARY_NINJA_BRIDGE_ENVIRONMENT,
      hostEnvironment: this.#options.hostEnvironment,
      platform: this.#options.platform,
      runId: this.#options.runId,
      launcher: this.#options.launcher,
      readMaxReplyBytes: () => this.#options.maxReplyBytes,
      onDiagnostic: (event) => {
        if (event.type === "error")
          this.#options.logger?.warn(
            { event: event.message },
            "Binary Ninja bridge process reported an error",
          );
      },
    });
    this.#owned = { bridge };
    try {
      const ready = await bridge.start(deadline.signal);
      if (
        ready.ui_enabled ||
        !ready.user_plugins_disabled ||
        !ready.repository_plugins_disabled ||
        !ready.user_settings_disabled
      )
        throw new AnalysisProtocolError(
          "Binary Ninja did not report an isolated headless interpreter. No target was opened.",
        );
      if (ready.api_dir !== installation.apiDir)
        throw new AnalysisProtocolError(
          "Binary Ninja reported a different API directory. No target was opened.",
        );
      const overview = bridgeOverviewSchema.parse(
        await bridge.request(
          "open",
          { path: target.path, sha256: target.sha256, format: target.format },
          deadline.signal,
        ),
      );
      if (
        overview.path !== target.path ||
        overview.raw_sha256 !== target.sha256.toLowerCase() ||
        overview.view_type.toLowerCase() !== target.format ||
        overview.core_version !== ready.core_version
      )
        throw new AnalysisProtocolError(
          "Binary Ninja reported a different file or engine identity after opening the target.",
        );
      this.#options.logger?.info(
        {
          core_version: ready.core_version,
          load_and_analysis_ms: overview.load_and_analysis_ms ?? null,
          function_count: overview.function_count,
        },
        "Binary Ninja headless analysis completed",
      );
      const started = {
        bridge,
        startupTimeoutMs: deadline.timeoutMs,
        ready,
        overview,
        runner: new BinaryNinjaHeadlessOperationRunner(bridge, target, {
          regexMatchingDeadline: this.#options.regexMatchingDeadline,
          regexWorkerHeapRequest: this.#options.regexWorkerHeapRequest,
        }),
      };
      this.#owned = { bridge, started };
      return started;
    } catch (cause: unknown) {
      const failure = classifyProviderFailure(
        cause,
        binaryNinjaFailureDialect(operation, target, undefined, deadline, {
          bridge,
          pythonPath: installation.pythonPath,
        }),
      );
      throw await this.#retireFailed(operation, failure);
    }
  }

  async #retireFailed(
    operation: string,
    primary: AnalysisError,
  ): Promise<AnalysisError> {
    const cleanup = await this.#retire(operation);
    return cleanup === undefined
      ? primary
      : analysisErrorWithCleanupDependencies(primary, cleanup, operation);
  }

  async #retire(operation: string): Promise<ProviderCleanupError | undefined> {
    const bridge = this.#owned?.bridge;
    if (bridge === undefined) return undefined;
    this.#owned = { bridge };
    const stopped = await bridge.stop();
    if (stopped.status !== "incomplete") {
      this.#owned = undefined;
      return undefined;
    }
    const resources = [`binary-ninja-bridge:${bridge.runId}`];
    const failure = new ProviderCleanupError(
      PROVIDER_ID,
      resources,
      {
        reason: stopped.reason,
        stderr: bridge.diagnostics()?.stderr ?? "",
      },
      { operation },
    );
    const release = bridge.cleanupRelease;
    if (release !== undefined)
      failure.bindCleanupReleaseClaim(release).bindCleanupResourceOwner({
        get cleanupResources() {
          return release.cleanupReleased ? [] : resources;
        },
      });
    return failure;
  }

  close(): Promise<Result<null, AnalysisError>> {
    this.#closing = true;
    this.#closePromise ??= this.#closeOnce().then((result) => {
      if (!result.ok) this.#closePromise = undefined;
      return result;
    });
    return this.#closePromise;
  }

  async #closeOnce(): Promise<Result<null, AnalysisError>> {
    await this.#tail;
    const started = this.#owned?.started;
    if (started !== undefined && !started.bridge.failed)
      await started.bridge
        .request("close", {}, AbortSignal.timeout(5_000))
        .catch(() => undefined);
    const cleanup = await this.#retire("close_binary");
    return cleanup === undefined ? ok(null) : err(cleanup);
  }
}
