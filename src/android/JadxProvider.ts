import { RetryableClose } from "../kernel/RetryableClose.js";
import {
  fileStatStamp,
  sameFileStatStamp,
  type FileStatStamp,
} from "../filesystem/FileStatStamp.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { ArtifactResourceScope } from "../resources/index.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import { analysisClientFailureForOperation } from "../providers/AnalysisClientFailure.js";
import { throwIfJadxInterrupted } from "./JadxInterruption.js";
import {
  AbortedWait,
  waitForAbortable,
  waitForCommandTurn,
} from "../process/AbortablePromise.js";
import type { BigIntStats } from "node:fs";
import { chmod, copyFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AndroidAnalysisPort } from "../ports/android/AndroidAnalysisPort.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  cancelledBy,
  carriedReason,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  analysisErrorWithCleanupDependencies,
  analysisErrorWithCleanupFailure,
} from "../domain/analysisErrorCleanup.js";
import type { AndroidRequest } from "../domain/android/androidAnalysis.js";
import {
  resolveAndroidMappingLimits,
  type AndroidMappingSource,
} from "../domain/android/androidMapping.js";
import {
  readAndroidMapping,
  type AndroidMappingReadDeadline,
} from "./AndroidMappingFile.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  createJadxWorkspaceRoot,
  type JadxWorkspaceRoot,
} from "./JadxWorkspaceRoot.js";
import {
  snapshotAndroidEngine,
  snapshotAndroidTarget,
} from "./AndroidTargetSnapshot.js";
import {
  hashStableFile,
  stableFileHashCause,
} from "../filesystem/StableFileHash.js";
import type { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { RegularFileChangedError } from "../filesystem/RegularFile.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import {
  inspectJadxAvailability,
  resolveJadxConfigurationInputs,
  resolveJadxOperationTimeout,
  validateJadxConfiguration,
} from "./JadxConfiguration.js";
import type { JadxLauncher } from "./JadxMcpTransport.js";

import { JADX_JVM_BASE_ARGUMENTS } from "./JadxJavaProbe.js";
import { JadxSession } from "./JadxSession.js";
import { captureJadxFailure } from "./JadxFailure.js";
import {
  JADX_BRIDGE_SOURCE_URL,
  jadxBridgeIdentity,
  type JadxBridgeIdentity,
} from "./JadxRelease.js";
import { errorMessage } from "../kernel/errorMessage.js";

const BRIDGE_SOURCE = fileURLToPath(JADX_BRIDGE_SOURCE_URL);
type Outcome = Awaited<ReturnType<AndroidAnalysisPort["execute"]>>;

const androidTargetChanged = (
  operation: string,
  path: string,
  cause?: unknown,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    cause === undefined ? undefined : { cause },
    [
      {
        path: ["path"],
        reason: "invalid_value",
        message: `APK bytes changed after admission at ${path}; retry against a stable file.`,
      },
    ],
  );

const androidSourceChanged = (
  operation: string,
  source: string,
  cause?: unknown,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    "jadx",
    operation,
    `Selected JADX input bytes changed during admission at ${source}; retry with a stable installation.`,
    cause === undefined ? undefined : { cause },
  );

const hashAndroidSource = async (
  path: string,
  operation: string,
  signal: AbortSignal,
  retainFailedClose: (owner: OwnedFileHandle) => void,
): Promise<string> => {
  try {
    return (await hashStableFile(path, { signal, retainFailedClose })).sha256;
  } catch (cause: unknown) {
    const physical = stableFileHashCause(cause);
    if (physical instanceof RegularFileChangedError)
      throw androidSourceChanged(operation, path, physical);
    throw cause;
  }
};

interface PendingCleanup {
  readonly operation: string;
  session: JadxSession | undefined;
  root: JadxWorkspaceRoot | undefined;
  readonly fileHandles: Map<OwnedFileHandle, string>;
  readonly previousError: AnalysisError | undefined;
  readonly admissionDescriptors: AdmissionDescriptors | undefined;
  readonly release: AnalysisCleanupRelease;
}

interface AdmissionDescriptors {
  readonly owners: ReadonlySet<OwnedFileHandle>;
  readonly release: AnalysisCleanupRelease;
}

const retainedCleanupOwners = (
  cause: unknown,
): ReadonlySet<OwnedFileHandle> => {
  const owners = new Set<OwnedFileHandle>();
  const visit = (value: unknown, seen: Set<unknown>): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if (!(value instanceof RegularFileCleanupFailure)) return;
    owners.add(value.owner);
    if (value.outcome.kind === "failed") visit(value.outcome.cause, seen);
  };
  visit(cause, new Set());
  return owners;
};

const admissionDescriptorsOf = (
  cause: unknown,
  fileHandles: ReadonlyMap<OwnedFileHandle, string>,
): AdmissionDescriptors | undefined => {
  const owners = new Set(
    [...retainedCleanupOwners(cause)].filter((owner) => fileHandles.has(owner)),
  );
  return owners.size === 0
    ? undefined
    : { owners, release: new AnalysisCleanupRelease() };
};

const cleanupResources = (resources: PendingCleanup): readonly string[] => [
  ...(resources.session === undefined
    ? []
    : [resources.session.transport.runId]),
  ...(resources.root === undefined ? [] : [resources.root.path]),
  ...resources.fileHandles.values(),
];

const cleanupFailure = (
  resources: PendingCleanup,
  cleanup: ProviderCleanupError,
): AnalysisError =>
  resources.release.bind(
    (resources.previousError === undefined
      ? cleanup
      : analysisErrorWithCleanupFailure(
          resources.previousError,
          cleanup,
          resources.operation,
        )
    ).bindCleanupResourceOwner({
      get cleanupResources() {
        return cleanupResources(resources);
      },
    }),
  );

const cleanup = async (
  resources: PendingCleanup,
): Promise<Result<void, AnalysisError>> => {
  const { session, root } = resources;
  let sessionCloseFailed = false;
  let sessionCloseCause: unknown;
  try {
    await session?.close();
    resources.session = undefined;
  } catch (cause) {
    sessionCloseFailed = true;
    sessionCloseCause = cause;
  }
  const admission = resources.admissionDescriptors;
  const fileCloseCauses: unknown[] = [];
  for (const owner of resources.fileHandles.keys()) {
    try {
      await owner.close();
      resources.fileHandles.delete(owner);
      if (
        admission !== undefined &&
        [...admission.owners].every(
          (candidate) => !resources.fileHandles.has(candidate),
        )
      )
        admission.release.confirm();
    } catch (cause: unknown) {
      fileCloseCauses.push(cause);
    }
  }
  if (sessionCloseFailed || fileCloseCauses.length > 0) {
    const cleanupCauses = [
      ...(sessionCloseFailed ? [sessionCloseCause] : []),
      ...fileCloseCauses,
    ];
    const cleanupError = new ProviderCleanupError(
      "jadx",
      cleanupResources(resources),
      {
        reason: cleanupCauses
          .map((failure) => errorMessage(failure))
          .join("; "),
        cleanup_causes: cleanupCauses.map((failure) => errorMessage(failure)),
        provider_cleanup: cleanupCauses.map((failure) =>
          failure instanceof ProviderCleanupError
            ? (failure.diagnostics ?? null)
            : null,
        ),
      },
      {
        operation: resources.operation,
        cause: new AggregateError(
          cleanupCauses,
          "JADX resource cleanup failed",
        ),
      },
    );
    return err(cleanupFailure(resources, cleanupError));
  }
  try {
    await root?.close();
    resources.root = undefined;
  } catch (cause) {
    const error = new ProviderCleanupError(
      "jadx",
      cleanupResources(resources),
      {
        reason: errorMessage(cause),
      },
      { operation: resources.operation, cause },
    );
    return err(cleanupFailure(resources, error));
  }
  return ok(undefined);
};

interface VerifiedFileDigest {
  readonly stamp: FileStatStamp;
  readonly sha256: string;
}

const MAX_VERIFIED_DIGEST_ENTRIES = 16;

const isRegularNonSymlinkFile = (observed: BigIntStats): boolean =>
  observed.isFile() && !observed.isSymbolicLink();

interface RetainedSession {
  readonly key: string;
  readonly root: JadxWorkspaceRoot;
  readonly session: JadxSession;
  readonly snapshot: string;
  readonly jarHash: string;
  readonly bridgeHash: string;
  readonly bridgeIdentity: JadxBridgeIdentity;
}

export class JadxProvider implements AndroidAnalysisPort {
  #tail: Promise<void> = Promise.resolve();
  #pendingCleanup: PendingCleanup | undefined;
  #retireAttempt: Promise<Result<void, AnalysisError>> | undefined;
  #retained: RetainedSession | undefined;
  #mappingCache: AndroidMappingSource | undefined;
  readonly #verifiedDigests = new Map<string, VerifiedFileDigest>();
  #idle: NodeJS.Timeout | undefined;
  readonly #shutdown = new AbortController();
  readonly #prerequisites = new ArtifactResourceScope();
  readonly #inspections = new Set<
    Promise<Awaited<ReturnType<typeof inspectJadxAvailability>>>
  >();
  readonly #prerequisiteOwner = this.#prerequisites.forCloseOwners();
  readonly #closeAttempt = new RetryableClose();
  constructor(
    readonly environment: Readonly<Record<string, string | undefined>>,
    readonly launcher?: JadxLauncher,
    readonly settings?: AnalysisSettingsReader,
    readonly host: HostPlatform = HOST_PLATFORM,
  ) {}

  inspectAvailability(signal?: AbortSignal) {
    const environment = snapshotEnvironment(
      this.environment,
      this.host.platform,
    );
    const pending = inspectJadxAvailability(environment, {
      host: this.host,
      operationTimeoutMs:
        this.settings?.().overrides["jadx.operation_timeout_ms"],
      resourceOwner: this.#prerequisiteOwner,
      signal:
        signal === undefined
          ? this.#shutdown.signal
          : AbortSignal.any([signal, this.#shutdown.signal]),
    });
    this.#inspections.add(pending);
    const remove = (): void => {
      this.#inspections.delete(pending);
    };
    void pending.then(remove, remove);
    return pending;
  }

  async execute(
    target: BinaryTarget,
    request: AndroidRequest,
    options?: ExecutionOptions,
  ): Promise<Outcome> {
    if (this.#shutdown.signal.aborted)
      return err(cancelledBy(request.operation, this.#shutdown.signal));
    const signal =
      options?.signal === undefined
        ? this.#shutdown.signal
        : AbortSignal.any([options.signal, this.#shutdown.signal]);
    const predecessor = this.#tail;
    let release: () => void = () => {};
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await waitForCommandTurn(predecessor, signal, request.operation);
    } catch (cause) {
      void predecessor.then(release);
      return err(
        cause instanceof AnalysisError
          ? cause
          : cancelledBy(request.operation, carriedReason(cause)),
      );
    }
    try {
      if (signal.aborted) return err(cancelledBy(request.operation, signal));
      clearTimeout(this.#idle);
      const retired =
        this.#pendingCleanup === undefined
          ? ok(undefined)
          : await waitForAbortable(this.#retire(), signal);
      if (retired instanceof AbortedWait)
        return err(
          cancelledBy(request.operation, carriedReason(retired.carried)),
        );
      const cleanup = await this.#retryPrerequisiteCleanup(
        request.operation,
        signal,
      );
      const outcome: Outcome =
        !retired.ok && !cleanup.ok
          ? err(
              analysisErrorWithCleanupDependencies(
                retired.error,
                cleanup.error,
                request.operation,
              ),
            )
          : !retired.ok
            ? retired
            : !cleanup.ok
              ? cleanup
              : signal.aborted
                ? err(cancelledBy(request.operation, signal))
                : await this.#execute(target, request, { signal });
      if (
        outcome.ok ||
        this.#retained !== undefined ||
        this.#mappingCache !== undefined ||
        this.#prerequisites.hasPending ||
        this.#pendingCleanup !== undefined
      )
        this.#scheduleIdle();
      return outcome;
    } finally {
      release();
    }
  }

  close(): Promise<void> {
    this.#shutdown.abort(OwnerCancellation.ownerClosed);
    clearTimeout(this.#idle);
    return this.#closeAttempt.run(() =>
      this.#tail.then(async () => {
        this.#mappingCache = undefined;
        await Promise.allSettled(this.#inspections);
        const retired = await this.#retire();
        try {
          await this.#prerequisites.close();
        } catch (cause: unknown) {
          const cleanup = analysisClientFailureForOperation(
            cause,
            "jadx",
            "close_binary",
          );
          if (!retired.ok)
            throw analysisErrorWithCleanupDependencies(
              retired.error,
              cleanup,
              "close_binary",
            );
          throw cleanup;
        }
        if (!retired.ok) throw retired.error;
      }),
    );
  }

  #retire(): Promise<Result<void, AnalysisError>> {
    if (this.#retireAttempt !== undefined) return this.#retireAttempt;
    const attempt = this.#retirePending().finally(() => {
      if (this.#retireAttempt === attempt) this.#retireAttempt = undefined;
    });
    this.#retireAttempt = attempt;
    return attempt;
  }

  async #retirePending(): Promise<Result<void, AnalysisError>> {
    if (this.#pendingCleanup === undefined && this.#retained !== undefined) {
      this.#pendingCleanup = {
        operation: "close_binary",
        session: this.#retained.session,
        root: this.#retained.root,
        fileHandles: new Map(),
        previousError: undefined,
        admissionDescriptors: undefined,
        release: new AnalysisCleanupRelease(),
      };
      this.#retained = undefined;
    }
    if (this.#pendingCleanup === undefined) return ok(undefined);
    const pending = this.#pendingCleanup;
    const result = await cleanup(pending);
    if (result.ok) {
      pending.release.confirm();
      this.#pendingCleanup = undefined;
    }
    return result;
  }

  async #readMapping(
    request: AndroidRequest,
    signal: AbortSignal,
    deadline: AndroidMappingReadDeadline,
  ): Promise<Result<AndroidMappingSource | undefined, AnalysisError>> {
    if (
      !("mapping_path" in request.input) ||
      request.input.mapping_path === undefined
    )
      return ok(undefined);
    const read = await readAndroidMapping(
      request.input.mapping_path,
      request.operation,
      this.#prerequisites,
      signal,
      {
        limits: resolveAndroidMappingLimits(request.input.mapping_limits),
        cached: this.#mappingCache,
        deadline,
      },
    );
    if (read.ok) this.#mappingCache = read.value;
    return read;
  }

  async #retryPrerequisiteCleanup(
    operation: string,
    signal?: AbortSignal,
  ): Promise<Result<void, AnalysisError>> {
    if (!this.#prerequisites.hasPending) return ok(undefined);
    try {
      await waitForCommandTurn(
        this.#prerequisites.retryCleanup(),
        signal,
        operation,
      );
      return ok(undefined);
    } catch (cause: unknown) {
      return err(analysisClientFailureForOperation(cause, "jadx", operation));
    }
  }

  #scheduleIdle(): void {
    this.#idle = setTimeout(() => {
      this.#tail = this.#tail.then(async () => {
        this.#mappingCache = undefined;
        await this.#retire();
        await this.#retryPrerequisiteCleanup("close_binary");
      });
    }, 60_000);
    this.#idle.unref();
  }

  async #execute(
    target: BinaryTarget,
    request: AndroidRequest,
    options: ExecutionOptions,
  ): Promise<Outcome> {
    const environment = snapshotEnvironment(
      this.environment,
      this.host.platform,
    );
    const timeoutMs = resolveJadxOperationTimeout(
      environment,
      request.operation,
      this.settings?.().overrides["jadx.operation_timeout_ms"],
    );
    if (!timeoutMs.ok) return timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs.value);
    const signal =
      options.signal === undefined
        ? timeout
        : AbortSignal.any([options.signal, timeout]);
    const mapping = await this.#readMapping(request, signal, {
      timeout,
      timeoutMs: timeoutMs.value,
    });
    if (!mapping.ok) return mapping;
    let root: JadxWorkspaceRoot | undefined;
    let session: JadxSession | undefined;
    const fileHandles: PendingCleanup["fileHandles"] = new Map();
    const retainFailedClose =
      (path: string) =>
      (owner: OwnedFileHandle): void => {
        fileHandles.set(owner, path);
      };
    try {
      if (target.format !== "apk")
        throw new AnalysisCapabilityUnavailableError(
          "jadx",
          request.operation,
          `Target ${target.path} is ${target.format}; provide one standalone APK.`,
        );
      const configuration = await resolveJadxConfigurationInputs(
        environment,
        request.operation,
        this.host,
        signal,
      );
      throwIfJadxInterrupted(signal);
      const jarHash = await this.#verifiedFileDigest(
        configuration.jar,
        signal,
        () =>
          hashAndroidSource(
            configuration.jar,
            request.operation,
            signal,
            retainFailedClose(configuration.jar),
          ),
      );
      const bridgeHash = await this.#verifiedFileDigest(
        BRIDGE_SOURCE,
        signal,
        () =>
          hashAndroidSource(
            BRIDGE_SOURCE,
            request.operation,
            signal,
            retainFailedClose(BRIDGE_SOURCE),
          ),
      );
      const identity = jadxBridgeIdentity();
      if (!identity.ok)
        throw new AnalysisCapabilityUnavailableError(
          "jadx",
          request.operation,
          `${identity.error} (${BRIDGE_SOURCE}); reinstall REA to restore the packaged JADX bridge.`,
        );
      const bridgeIdentity = identity.value;
      let targetHash: string;
      try {
        targetHash = await this.#verifiedFileDigest(
          target.path,
          signal,
          async () =>
            (
              await hashStableFile(target.path, {
                signal,
                retainFailedClose: retainFailedClose(target.path),
              })
            ).sha256,
        );
      } catch (cause: unknown) {
        if (signal.aborted) throw cause;
        if (cause instanceof RegularFileChangedError)
          throw androidTargetChanged(request.operation, target.path, cause);
        throw cause;
      }
      if (targetHash !== target.sha256)
        throw androidTargetChanged(request.operation, target.path);
      const key = JSON.stringify({
        path: target.path,
        sha256: target.sha256,
        jar: configuration.jar,
        jarHash,
        bridgeHash,
        java: configuration.java,
        arguments: configuration.jvmArguments,
        options: [
          environment.JAVA_TOOL_OPTIONS,
          environment._JAVA_OPTIONS,
          environment.JDK_JAVA_OPTIONS,
          environment.PATH,
          environment.JAVA_HOME,
        ],
      });
      if (this.#retained !== undefined && this.#retained.key !== key) {
        const retired = await waitForAbortable(this.#retire(), options.signal);
        if (retired instanceof AbortedWait)
          return err(
            cancelledBy(request.operation, carriedReason(retired.carried)),
          );
        if (!retired.ok) return retired;
      }
      let retained = this.#retained;
      if (retained === undefined) {
        await validateJadxConfiguration(
          configuration,
          environment,
          request.operation,
          {
            resourceOwner: this.#prerequisiteOwner,
            signal,
            operationDeadline: { signal: timeout, timeoutMs: timeoutMs.value },
          },
        );
        root = await createJadxWorkspaceRoot(this.host.platform);
        const workspaceSignal =
          root.failureSignal === undefined
            ? signal
            : AbortSignal.any([signal, root.failureSignal]);
        const retainSnapshot = (path: string, owner: OwnedFileHandle): void => {
          fileHandles.set(owner, path);
        };
        const engine = await snapshotAndroidEngine(
          configuration.jar,
          jarHash,
          root.path,
          request.operation,
          workspaceSignal,
          retainSnapshot,
        );
        const snapshot = await snapshotAndroidTarget(
          target.path,
          target.sha256,
          root.path,
          request.operation,
          workspaceSignal,
          retainSnapshot,
        );
        const bridge = join(root.path, "ReaJadxBridge.java");
        await copyFile(BRIDGE_SOURCE, bridge);
        await chmod(bridge, 0o400);
        const copiedBridgeHash = await hashAndroidSource(
          bridge,
          request.operation,
          workspaceSignal,
          retainFailedClose(bridge),
        );
        if (copiedBridgeHash !== bridgeHash)
          throw androidSourceChanged(
            request.operation,
            BRIDGE_SOURCE,
            undefined,
          );
        throwIfJadxInterrupted(workspaceSignal);
        session = new JadxSession(
          {
            command: configuration.java,
            expectedCommand: null,
            arguments: [
              ...JADX_JVM_BASE_ARGUMENTS,
              ...configuration.jvmArguments,
              "--class-path",
              engine.path,
              bridge,
            ],
            cwd: root.path,
            hostEnvironment: environment,
            signal: workspaceSignal,
          },
          this.launcher,
          this.environment,
          this.settings,
        );
        retained = {
          key,
          root,
          session,
          snapshot,
          jarHash: engine.sha256,
          bridgeHash,
          bridgeIdentity,
        };
      }
      root = retained.root;
      session = retained.session;
      const activeSignal =
        root.failureSignal === undefined
          ? signal
          : AbortSignal.any([signal, root.failureSignal]);
      const { snapshot } = retained;
      const outcome = ok(
        await session.execute({
          request,
          target,
          snapshot,
          jarHash: retained.jarHash,
          bridgeHash: retained.bridgeHash,
          bridgeIdentity: retained.bridgeIdentity,
          signal: activeSignal,
          timeoutMs: timeoutMs.value,
          mapping: mapping.value,
          resources: this.#prerequisites,
          deadline: timeout,
        }),
      );
      throwIfJadxInterrupted(activeSignal);
      this.#retained = retained;
      return outcome;
    } catch (cause) {
      const failure = captureJadxFailure({
        cause,
        request,
        timeout,
        timeoutMs: timeoutMs.value,
        signal: options.signal,
        session,
      });
      root ??= this.#retained?.root;
      session ??= this.#retained?.session;
      this.#retained = undefined;
      const admissionDescriptors = admissionDescriptorsOf(cause, fileHandles);
      const admissionFailure = (): AnalysisError =>
        admissionDescriptors === undefined
          ? failure()
          : admissionDescriptors.release.bind(failure());
      this.#pendingCleanup = {
        operation: request.operation,
        session,
        root,
        fileHandles,
        get previousError() {
          return admissionFailure();
        },
        admissionDescriptors,
        release: new AnalysisCleanupRelease(),
      };
      const retired = await this.#retire();
      return retired.ok ? err(admissionFailure()) : retired;
    }
  }

  async #verifiedFileDigest(
    path: string,
    signal: AbortSignal,
    computeHash: () => Promise<string>,
  ): Promise<string> {
    const before = await lstat(path, { bigint: true }).catch(() => undefined);
    const cached = this.#verifiedDigests.get(path);
    if (
      cached !== undefined &&
      before !== undefined &&
      isRegularNonSymlinkFile(before) &&
      sameFileStatStamp(cached.stamp, before)
    ) {
      throwIfJadxInterrupted(signal);
      return cached.sha256;
    }
    const sha256 = await computeHash();
    if (before !== undefined && isRegularNonSymlinkFile(before)) {
      const after = await lstat(path, { bigint: true }).catch(() => undefined);
      if (
        after !== undefined &&
        isRegularNonSymlinkFile(after) &&
        sameFileStatStamp(before, after)
      ) {
        if (
          !this.#verifiedDigests.has(path) &&
          this.#verifiedDigests.size >= MAX_VERIFIED_DIGEST_ENTRIES
        ) {
          const oldest = this.#verifiedDigests.keys().next().value;
          if (oldest !== undefined) this.#verifiedDigests.delete(oldest);
        }
        this.#verifiedDigests.set(path, {
          stamp: fileStatStamp(after),
          sha256,
        });
      }
    }
    return sha256;
  }
}
