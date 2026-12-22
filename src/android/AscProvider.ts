import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type {
  ExecutionOptions,
  ProviderAvailability,
  RetainedResourceScope,
} from "../ports/AnalysisProvider.js";
import type {
  AndroidAnalysisExecution,
  AndroidAnalysisPort,
} from "../ports/android/AndroidAnalysisPort.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactResourceScope,
  ArtifactResourceRetryFailure,
} from "../resources/index.js";
import {
  AnalysisError,
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  OwnerCancellation,
  cancelledBy,
  carriedReason,
  environmentLimitConstraint,
} from "../domain/analysisErrorCore.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import type { AndroidRequest } from "../domain/android/androidAnalysis.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { jsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import type { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import {
  RegularFileCleanupFailure,
  regularFileCancellation,
} from "../filesystem/OwnedRegularFile.js";
import { hashStableFile } from "../filesystem/StableFileHash.js";
import { AbortedWait, waitForAbortable } from "../process/AbortablePromise.js";
import {
  OwnedCommandFailure,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import type { ProviderProcessSnapshot } from "../process/ProviderProcess.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import { retainOwnedCommandCleanup } from "../providers/OwnedCommandCleanup.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import {
  PROVIDER_REJECTION_CODES,
  type ProviderRejectionCode,
} from "../domain/providerSelection.js";
import {
  DEFAULT_ASC_MAX_APK_BYTES,
  MAXIMUM_ASC_MAX_APK_BYTES,
  MINIMUM_ASC_MAX_APK_BYTES,
  ascEnvironmentLimit,
  resolveAscConfiguration,
  type AscConfiguration,
} from "./AscConfiguration.js";
import {
  ascFailureDialect,
  ascInterruptedObservation,
  ascPartialObservation,
  ascTimeoutIfInterrupted,
  normalizeAscClassSearch,
  parseAscOutput,
  parseAscProbe,
} from "./AscProtocol.js";

type Launcher = NonNullable<Parameters<typeof runOwnedCommand>[2]>["launcher"];
const WORKER = fileURLToPath(
  new URL("../../bridge/android/rea_asc.py", import.meta.url),
);
export class AscProvider implements AndroidAnalysisPort {
  readonly #resources = new ArtifactResourceScope();
  readonly #shutdown = new AbortController();
  readonly #fileLeases = new WeakMap<OwnedFileHandle, AnalysisCleanupLease>();
  #tail: Promise<void> = Promise.resolve();
  #closePromise: Promise<void> | undefined;
  readonly #resourceOwner: RetainedResourceScope =
    this.#resources.forCloseOwners();

  constructor(
    readonly environment: Readonly<
      Record<string, string | undefined>
    > = process.env,
    readonly launcher?: Launcher,
    readonly host: HostPlatform = HOST_PLATFORM,
  ) {}

  async inspectAvailability(
    signal?: AbortSignal,
  ): Promise<ProviderAvailability> {
    const operation = "inspect_asc_configuration";
    const inspected = await this.#serialize(
      operation,
      signal,
      async (active) => {
        const configuration = await resolveAscConfiguration(
          this.environment,
          operation,
          this.host,
        );
        return this.#withDeadline(
          configuration,
          operation,
          active,
          async (deadline) => {
            return this.#invoke(configuration, deadline, {
              operation,
              args: ["--operation", "probe"],
              interpret: (raw, snapshot) =>
                jsonValueSchema.parse({
                  python_executable: configuration.python,
                  provider: parseAscProbe(
                    raw,
                    snapshot,
                    operation,
                    configuration,
                  ),
                  operation_timeout_ms: configuration.timeoutMs,
                }),
            });
          },
        );
      },
    );
    if (inspected.ok)
      return {
        status: "available",
        code: null,
        reason: null,
        diagnostics: inspected.value as Record<string, JsonValue>,
      };
    if (
      inspected.error instanceof AnalysisCancelledError ||
      inspected.error.cleanupIncomplete
    )
      throw inspected.error;
    const code: ProviderRejectionCode =
      PROVIDER_REJECTION_CODES.find(
        (candidate) =>
          candidate === inspected.error.diagnostics?.["asc_availability_code"],
      ) ?? "runtime_unavailable";
    const remediation =
      code === "unsupported_host"
        ? "Use ASC on Linux or macOS, or select the existing JADX backend on a supported host. Installing Python does not enable ASC on this host."
        : code === "open_options_invalid"
          ? "Correct the selected REA_ASC_PYTHON or REA_ASC_* budget reported above, then rerun rea doctor --provider asc."
          : code === "runtime_unavailable" || code === "version_unresolved"
            ? "Inspect the selected interpreter and its DroidASC imports/diagnostics, then retry rea doctor --provider asc."
            : "Set REA_ASC_PYTHON to an existing Python 3.10+ environment containing DroidASC, then run rea doctor --provider asc. REA does not install it.";
    return {
      status: "unavailable",
      code,
      reason: inspected.error.message,
      remediation,
      diagnostics: {
        ...inspected.error.diagnostics,
        failure_type: inspected.error._tag,
        remediation_action:
          inspected.error instanceof AnalysisCapabilityUnavailableError
            ? (inspected.error.remediationAction ?? null)
            : null,
      },
    };
  }

  execute(
    target: BinaryTarget,
    request: AndroidRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AndroidAnalysisExecution, AnalysisError>> {
    return this.#serialize(
      request.operation,
      options?.signal,
      async (active) => {
        if (request.operation !== "search_android_classes")
          throw new AnalysisCapabilityUnavailableError(
            "asc",
            request.operation,
            "DroidASC currently supports only search_android_classes. Select JADX explicitly for package, member, source and incoming-reference operations.",
          );
        if (target.format !== "apk")
          throw new AnalysisCapabilityUnavailableError(
            "asc",
            request.operation,
            `Target ${target.path} is ${target.format}; select one standalone APK.`,
          );
        const configuration = await resolveAscConfiguration(
          this.environment,
          request.operation,
          this.host,
        );
        let raw: JsonValue | undefined;
        let completed: AndroidAnalysisExecution | undefined;
        try {
          return await this.#withDeadline(
            configuration,
            request.operation,
            active,
            async (deadline) => {
              if ((await stat(target.path)).size > configuration.maxApkBytes)
                throw environmentLimitConstraint(
                  request.operation,
                  "file-size",
                  "APK exceeds REA_ASC_MAX_APK_BYTES before ASC admission.",
                  { max_apk_bytes: configuration.maxApkBytes },
                  {
                    remediationAction: `Select an APK within REA_ASC_MAX_APK_BYTES (${String(configuration.maxApkBytes)} bytes) or raise that setting, then retry; repeating the unchanged request fails the same way.`,
                    limit: ascEnvironmentLimit(
                      "REA_ASC_MAX_APK_BYTES",
                      configuration.maxApkBytes,
                      "bytes",
                      DEFAULT_ASC_MAX_APK_BYTES,
                      MINIMUM_ASC_MAX_APK_BYTES,
                      MAXIMUM_ASC_MAX_APK_BYTES,
                    ),
                  },
                );
              await this.#verifyTarget(
                target,
                request.operation,
                deadline.signal,
              );
              const executed = await this.#invoke(configuration, deadline, {
                operation: request.operation,
                args: [
                  "--apk",
                  target.path,
                  "--expected-sha256",
                  target.sha256,
                  "--operation",
                  "classes",
                  `--query-json=${JSON.stringify(request.input.query)}`,
                  "--max-apk-bytes",
                  String(configuration.maxApkBytes),
                  "--max-dex-bytes",
                  String(configuration.maxDexBytes),
                  "--max-output-bytes",
                  String(configuration.maxOutputBytes),
                ],
                interpret: (observed, snapshot) => {
                  raw = observed;
                  completed = normalizeAscClassSearch(
                    observed,
                    snapshot,
                    target,
                    request,
                    configuration,
                  );
                  return completed;
                },
                retainInterrupted: (observed, snapshot) =>
                  ascInterruptedObservation(
                    observed,
                    snapshot,
                    target,
                    request,
                  ),
              });
              await this.#verifyTarget(
                target,
                request.operation,
                deadline.signal,
              );
              return executed;
            },
          );
        } catch (cause: unknown) {
          const failure =
            cause instanceof AnalysisError
              ? cause
              : new AnalysisOutputError(
                  request.operation,
                  "ASC response violated the worker protocol.",
                  { cause },
                );
          if (raw !== undefined)
            failure.retainPartialObservation(
              ascPartialObservation(target, request, raw, completed),
            );
          throw failure;
        }
      },
    );
  }

  close(): Promise<void> {
    this.#shutdown.abort(OwnerCancellation.ownerClosed);
    this.#closePromise ??= this.#tail
      .then(() => this.#resources.close())
      .catch((cause: unknown) => {
        this.#closePromise = undefined;
        throw classifyProviderFailure(
          cause,
          this.#scopeDialect("close_binary"),
        );
      });
    return this.#closePromise;
  }

  async #serialize<T>(
    operation: string,
    signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<Result<T, AnalysisError>> {
    const active =
      signal === undefined
        ? this.#shutdown.signal
        : AbortSignal.any([signal, this.#shutdown.signal]);
    if (active.aborted)
      return err(cancelledBy(operation, carriedReason(active.reason)));
    const predecessor = this.#tail;
    let release = () => {};
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    if ((await waitForAbortable(predecessor, active)) instanceof AbortedWait) {
      void predecessor.then(release);
      return err(cancelledBy(operation, carriedReason(active.reason)));
    }
    try {
      return ok(
        await this.#resources.run(async () => {
          if (active.aborted)
            throw cancelledBy(operation, carriedReason(active.reason));
          return work(active);
        }),
      );
    } catch (cause: unknown) {
      return err(classifyProviderFailure(cause, this.#scopeDialect(operation)));
    } finally {
      release();
    }
  }

  async #withDeadline<T>(
    configuration: AscConfiguration,
    operation: string,
    signal: AbortSignal,
    work: (deadline: ProviderStartupDeadline) => Promise<T>,
  ): Promise<T> {
    const deadline = new ProviderStartupDeadline(
      configuration.timeoutMs,
      signal,
    );
    try {
      const result = await work(deadline);
      if (deadline.signal.aborted)
        throw cancelledBy(operation, carriedReason(deadline.signal.reason));
      return result;
    } catch (cause: unknown) {
      throw classifyProviderFailure(
        cause,
        this.#failureDialect(operation, configuration, deadline),
      );
    } finally {
      deadline.dispose();
    }
  }

  async #invoke<T>(
    configuration: AscConfiguration,
    deadline: ProviderStartupDeadline,
    invocation: {
      readonly operation: string;
      readonly args: readonly string[];
      readonly interpret: (
        raw: JsonValue,
        snapshot: ProviderProcessSnapshot,
      ) => T;
      readonly retainInterrupted?: (
        raw: JsonValue,
        snapshot: ProviderProcessSnapshot,
      ) => AnalysisPartialObservation;
    },
  ): Promise<T> {
    const { operation } = invocation;
    let observation:
      | { readonly kind: "completed"; readonly value: T }
      | { readonly kind: "failed"; readonly error: AnalysisError }
      | undefined;
    try {
      await runOwnedCommand(
        {
          command: configuration.python,
          arguments: ["-B", WORKER, ...invocation.args],
          runId: randomUUID(),
          hostEnvironment: this.environment,
          expectedCommand: null,
        },
        {
          timeoutMs: Math.max(1, deadline.remainingMs()),
          diagnosticBytes: configuration.maxOutputBytes,
          acceptNonZeroExit: true,
          termination: { signal: "SIGTERM", graceMs: 5_000 },
          observeCompleted: (snapshot) => {
            try {
              const raw = parseAscOutput(snapshot, operation);
              observation = {
                kind: "completed",
                value: invocation.interpret(raw, snapshot),
              };
            } catch (cause: unknown) {
              const error = classifyProviderFailure(
                cause,
                this.#failureDialect(operation, configuration, deadline),
              );
              observation = {
                kind: "failed",
                error:
                  error instanceof AnalysisOutputError &&
                  error.capturedOutput === undefined
                    ? new AnalysisOutputError(operation, error.reason, {
                        cause: error,
                        capturedOutput: capturedProviderOutput(snapshot),
                      })
                    : error,
              };
            }
          },
        },
        {
          signal: deadline.signal,
          ...(this.launcher === undefined ? {} : { launcher: this.launcher }),
        },
      );
    } catch (cause: unknown) {
      let failure = ascTimeoutIfInterrupted(
        classifyProviderFailure(
          cause,
          this.#failureDialect(operation, configuration, deadline),
        ),
        this.#failureContext(operation, configuration, deadline),
      );
      for (const cleanup of retainOwnedCommandCleanup(
        cause,
        this.#resourceOwner,
        "asc",
        operation,
      ))
        failure = analysisErrorWithCleanupDependencies(
          failure,
          cleanup,
          operation,
        );
      if (observation?.kind === "failed") {
        const primary = observation.error;
        throw failure.cleanupIncomplete
          ? analysisErrorWithCleanupDependencies(primary, failure, operation)
          : primary.retainSecondaryFailure(failure);
      }
      if (
        observation === undefined &&
        invocation.retainInterrupted !== undefined &&
        cause instanceof OwnedCommandFailure &&
        cause.snapshot !== null
      ) {
        let interrupted: AnalysisPartialObservation | undefined;
        try {
          interrupted = invocation.retainInterrupted(
            parseAscOutput(cause.snapshot, operation),
            cause.snapshot,
          );
        } catch {
          interrupted = undefined;
        }
        if (interrupted !== undefined)
          failure.retainPartialObservation(interrupted);
      }
      throw failure;
    }
    if (observation === undefined)
      throw new AnalysisOutputError(
        operation,
        "ASC output closure did not yield a completed observation.",
      );
    if (observation.kind === "failed") throw observation.error;
    return observation.value;
  }

  async #verifyTarget(
    target: BinaryTarget,
    operation: string,
    signal: AbortSignal,
  ): Promise<void> {
    const hashed = await hashStableFile(target.path, {
      signal,
      retainFailedClose: (owner) => {
        const lease = AnalysisCleanupLease.forCloseOwner(owner, target.path);
        this.#fileLeases.set(owner, lease);
        this.#resources.retain({ kind: "lease", resource: target.path, lease });
      },
    });
    if (hashed.sha256 !== target.sha256)
      throw new AnalysisInputError(operation, undefined, [
        {
          path: ["path"],
          reason: "invalid_value",
          message: `APK bytes changed after admission at ${target.path}; retry with a stable file.`,
        },
      ]);
  }

  #failureContext(
    operation: string,
    configuration: AscConfiguration,
    deadline: ProviderStartupDeadline,
  ) {
    return {
      operation,
      timeoutMs: configuration.timeoutMs,
      maxOutputBytes: configuration.maxOutputBytes,
      signal: deadline.signal,
      interruption: deadline.interruption,
    };
  }

  #failureDialect(
    operation: string,
    configuration: AscConfiguration,
    deadline: ProviderStartupDeadline,
  ): ProviderFailureDialect {
    return ascFailureDialect(
      this.#failureContext(operation, configuration, deadline),
      {
        fileLeaseFor: (owner) => this.#fileLeases.get(owner),
        cleanupResources: () => this.#resources.cleanupResources,
      },
    );
  }

  #scopeDialect(operation: string): ProviderFailureDialect {
    return ascFailureDialect(
      {
        operation,
        timeoutMs: 0,
        maxOutputBytes: 0,
        signal: this.#shutdown.signal,
        interruption: undefined,
      },
      {
        fileLeaseFor: (owner) => this.#fileLeases.get(owner),
        cleanupResources: () => this.#resources.cleanupResources,
      },
    );
  }
}
