import { isAborted } from "../domain/analysisErrorCore.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { execFile } from "node:child_process";
import { chmod, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";

import {
  hopperCancelledBySignal,
  HopperCancelledError,
  HopperProcessError,
  HopperStartError,
} from "./HopperErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { providerCleanupErrorFromFailures } from "../domain/analysisErrorCleanup.js";
import {
  ArtifactReaderFailure,
  artifactPrimaryCleanupLeases,
  ArtifactResourceScope,
  AnalysisCleanupLeaseGroup,
} from "../resources/index.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { cleanupOwnedProcessGroup } from "../process/ProcessOwnership.js";
import type {
  OwnedProcessGroup,
  ProcessCleanupResult,
} from "../process/ProcessOwnership.js";
import { execFileOutput } from "../process/ExecFileOutput.js";
import {
  type ProviderProcessHandle,
  type ProviderProcessLaunch,
  spawnOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import { waitForAbortableDelay } from "../process/ProviderDeadline.js";
import {
  selectLinuxPrivateDisplayStrategy,
  type LinuxPrivateDisplayRunnableStrategy,
  type LinuxPrivateDisplaySelection,
} from "./LinuxPrivateDisplayProbe.js";

import {
  prepareHopperMachOImage,
  type HopperMachOImage,
} from "./HopperMachOImage.js";
import {
  prepareHopperExecutableImage,
  type HopperImageCopyFileSystem,
} from "./HopperImageCopy.js";

import {
  acquireHopperTargetLease,
  acquireLinuxHopperApplicationLease,
} from "./HopperLease.js";
import type { OwnedLease } from "../process/OwnedLease.js";
import {
  MAXIMUM_BRIDGE_MAX_REQUEST_BYTES,
  MINIMUM_BRIDGE_MAX_REQUEST_BYTES,
} from "../domain/analysisResourceLimits.js";
import type { BridgeMaxRequestBytes } from "../config/bridgeMaxRequestBytes.js";
import { HOPPER_SHUTDOWN_TIMEOUT_MS } from "./HopperSessionValues.js";
import { verifyMacHopperNativeHelper } from "./HopperMacPublisher.js";
import type { LinuxHopperLauncherVerification } from "../ports/LinuxHopperLauncherVerification.js";
import { errorMessage } from "../kernel/errorMessage.js";

const execFileAsync = promisify(execFile);
const HOPPER_BACKGROUND_STARTUP_MS = 5_000;
const LINUX_DEMO_ORDERLY_SHUTDOWN_GRACE_MS = 10_000;

const bindRetainedArtifactCleanup = (
  error: AnalysisError,
  cause: unknown,
): void => {
  const leases = artifactPrimaryCleanupLeases(cause);
  if (leases !== undefined && leases.length > 0) {
    new AnalysisCleanupLeaseGroup(error, leases);
    return;
  }
  if (cause instanceof AnalysisError && cause.cleanupIncomplete)
    error.bindCleanupDependencies([cause]);
};

export interface BridgeSession {
  readonly directory: string;
  readonly socketPath: string;
  readonly token: string;
  readonly runId: string;
}

export type BridgeLaunch = {
  readonly nativeHelperVerified?: true;
  readonly authorizationDenialBeforeHandoff?: true;
  readonly releaseLease?: () => Promise<void>;
  readonly launcherCommand?: string;
} & (
  | (ProviderProcessLaunch & {
      readonly shutdownMode: "bridge-request";
      readonly preparedImagePath?: string;
      readonly providerLifetime: "launcher-process" | "external-application";
    })
  | (Extract<ProviderProcessLaunch, { readonly ownsProcessLifetime: true }> & {
      readonly shutdownMode: "process-cleanup";
      readonly preparedImagePath?: string;
      readonly providerLifetime: "launcher-process";
      readonly cleanup: NonNullable<ProviderProcessLaunch["cleanup"]>;
    })
);

export interface BridgeLauncher {
  cleanup?(): Promise<Result<null, ProviderCleanupError>>;
  launch(
    session: BridgeSession,
    options?: { readonly signal?: AbortSignal },
  ): Promise<
    Result<
      BridgeLaunch,
      HopperStartError | HopperCancelledError | HopperProcessError
    >
  >;
}

interface SharedHopperApplicationLauncherOptions {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly launcherPath: string;
  readonly targetPath: string;
  readonly targetKind: "executable" | "database";
  readonly targetSha256?: string;
  readonly loaderArgs: readonly string[];
  readonly bridgeScriptPath: string;
  readonly bridgeMaxRequestBytes?: BridgeMaxRequestBytes;
  readonly preparedImage?: {
    readonly image: HopperMachOImage;
    readonly sourceSha256: string;
  };
}

export type HopperApplicationLauncherOptions =
  | (SharedHopperApplicationLauncherOptions & {
      readonly launchMode: "native";
      readonly demoHelperPath?: never;
    })
  | (SharedHopperApplicationLauncherOptions & {
      readonly launchMode: "verified_linux_demo";
      readonly demoHelperPath: string;
    });

export interface HopperApplicationLauncherDependencies {
  readonly imageFileSystem?: HopperImageCopyFileSystem;
  readonly verifyNativeHelper?: typeof verifyMacHopperNativeHelper;
  readonly verifyLinuxLauncher?: LinuxHopperLauncherVerification["inspect"];
  readonly retryPublisherCleanup?: LinuxHopperLauncherVerification["retryCleanup"];
  readonly platform?: NodeJS.Platform;
  readonly acquireTargetLease?: typeof acquireHopperTargetLease;
  readonly acquireApplicationLease?: typeof acquireLinuxHopperApplicationLease;
  readonly selectPrivateDisplay?: (options: {
    readonly environment: Readonly<NodeJS.ProcessEnv>;
    readonly helperPath: string;
    readonly signal?: AbortSignal;
  }) => Promise<LinuxPrivateDisplaySelection>;
  readonly demoOrderlyShutdownGraceMs?: number;
}

export class HopperApplicationLauncher implements BridgeLauncher {
  readonly #preparedImageResources = new ArtifactResourceScope();
  readonly #probeResources = new ArtifactResourceScope();

  constructor(
    readonly options: HopperApplicationLauncherOptions,
    readonly dependencies: HopperApplicationLauncherDependencies = {},
  ) {
    this.#platform = dependencies.platform ?? HOST_PLATFORM.platform;
  }

  readonly #platform: NodeJS.Platform;

  async cleanup(): Promise<Result<null, ProviderCleanupError>> {
    const failures: ProviderCleanupError[] = [];
    for (const scope of [this.#preparedImageResources, this.#probeResources]) {
      try {
        await scope.retryCleanup();
      } catch (cause: unknown) {
        const observation = ArtifactReaderFailure.cleanupObservation(
          cause,
          scope.cleanupResources,
        );
        const failure = new ProviderCleanupError(
          "hopper",
          observation.resources,
          { reason: observation.reason },
          { cause },
        );
        bindRetainedArtifactCleanup(failure, cause);
        failures.push(failure);
      }
    }
    if (usesLinuxDemo(this.options)) {
      try {
        await this.dependencies.retryPublisherCleanup?.();
      } catch (cause: unknown) {
        const observation = ArtifactReaderFailure.cleanupObservation(
          cause,
          "hopper-publisher-verification",
        );
        const failure = new ProviderCleanupError(
          "hopper",
          observation.resources,
          { reason: observation.reason },
          { cause },
        );
        bindRetainedArtifactCleanup(failure, cause);
        failures.push(failure);
      }
    }
    if (failures.length === 0) return ok(null);
    if (failures.length === 1) return err(failures[0]!);
    return err(
      providerCleanupErrorFromFailures(
        "hopper",
        failures,
        failures.map((failure) => failure.message).join("; "),
        {
          operation: "close_binary",
          message: "Hopper image and publisher cleanup remain incomplete",
        },
      ),
    );
  }

  async launch(
    session: BridgeSession,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<
    Result<
      BridgeLaunch,
      HopperStartError | HopperCancelledError | HopperProcessError
    >
  > {
    const leaseResult = await this.#acquireLaunchLease(session.runId);
    if (!leaseResult.ok) return leaseResult;
    const lease = leaseResult.value;
    const outcome = await (async () => {
      let loadedPath = this.options.targetPath;
      const preparedImage = this.options.preparedImage;
      const sourceSha256 =
        preparedImage?.sourceSha256 ??
        (this.options.targetKind === "executable"
          ? this.options.targetSha256
          : undefined);
      if (sourceSha256 !== undefined) {
        let prepared: Awaited<ReturnType<typeof prepareHopperMachOImage>>;
        try {
          const copyOptions = {
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            resourceScope: this.#preparedImageResources,
            ...(this.dependencies.imageFileSystem === undefined
              ? {}
              : { fileSystem: this.dependencies.imageFileSystem }),
          };
          prepared = await this.#preparedImageResources.run(
            () =>
              preparedImage === undefined
                ? prepareHopperExecutableImage(
                    this.options.targetPath,
                    sourceSha256,
                    join(session.directory, "image.executable"),
                    copyOptions,
                  )
                : prepareHopperMachOImage(
                    this.options.targetPath,
                    sourceSha256,
                    preparedImage.image,
                    join(session.directory, "image.macho"),
                    copyOptions,
                  ),
            options.signal,
            (reason) => {
              throw new HopperCancelledError(reason);
            },
          );
        } catch (cause: unknown) {
          if (cause instanceof HopperCancelledError) return err(cause);
          const failure = new HopperStartError({
            cause,
            userMessage: `Previous Hopper image cleanup remains incomplete: ${errorMessage(cause)}`,
            cleanup: {
              reason: errorMessage(cause),
              resources: this.#preparedImageResources.cleanupResources,
            },
          });
          bindRetainedArtifactCleanup(failure, cause);
          return err(failure);
        }
        if (!prepared.ok) return prepared;
        loadedPath = prepared.value;
      }
      const ownsProcessLifetime = usesLinuxDemo(this.options);
      const bootstrap = await this.#writeBootstrap(
        session,
        ownsProcessLifetime,
        loadedPath,
      );
      if (!bootstrap.ok) return bootstrap;
      const launched = await this.#launchPreparedTarget({
        session,
        signal: options.signal,
        bootstrapPath: bootstrap.value,
        loadedPath,
        ownsProcessLifetime,
        lease,
      });
      return launched;
    })().catch((cause: unknown) => err(new HopperStartError({ cause })));
    if (outcome.ok || lease === undefined) return outcome;
    const released = await this.#probeResources.release({
      kind: "lease",
      resource: lease.socketPath ?? session.directory,
      lease,
    });
    if (released.kind === "released") return outcome;
    const cleanup = this.#probeResources.cleanupFailure({ kind: "completed" }, [
      released,
    ]);
    const leaseFailure = new HopperStartError({
      cause: cleanup,
      cleanup: cleanup.cleanup,
    });
    bindRetainedArtifactCleanup(leaseFailure, cleanup);
    const failure = new HopperStartError({
      cause: cleanup,
      cleanupPrimary: outcome.error,
      cleanup: cleanup.cleanup,
      ...(outcome.error.userMessage === undefined
        ? {}
        : { userMessage: outcome.error.userMessage }),
    });
    failure.bindCleanupDependencies([outcome.error, leaseFailure]);
    return err(failure);
  }

  async #launchPreparedTarget(input: {
    readonly session: BridgeSession;
    readonly signal: AbortSignal | undefined;
    readonly bootstrapPath: string;
    readonly loadedPath: string;
    readonly ownsProcessLifetime: boolean;
    readonly lease: OwnedLease | undefined;
  }): Promise<
    Result<
      BridgeLaunch,
      HopperStartError | HopperCancelledError | HopperProcessError
    >
  > {
    const { session, signal, bootstrapPath, ownsProcessLifetime, lease } =
      input;
    const action =
      this.options.targetKind === "database" ? "--database" : "--executable";
    const argumentsForTarget = [
      ...this.options.loaderArgs,
      "--analysis",
      "-Y",
      bootstrapPath,
      action,
      input.loadedPath,
    ];
    let launched = false;
    try {
      if (isAborted(signal)) return err(hopperCancelledBySignal(signal));
      if (this.#platform === "darwin") {
        const rejected = [
          this.options.launcherPath,
          ...argumentsForTarget,
        ].findIndex((value) => /["\\\r\n]/u.test(value));
        if (rejected !== -1)
          return err(
            new HopperStartError({
              userMessage:
                "The macOS Hopper launcher cannot pass double quotes, backslashes or line breaks literally through its AppleScript handoff. Select launcher, target and runtime paths and loader arguments without these characters; the selected values were not rewritten.",
              launchRejection: {
                boundary: "argument_encoding",
                reason: "applescript_literal",
                ...(rejected === 0
                  ? { source: "launcher_path" as const }
                  : {
                      source: "argument" as const,
                      argument_index: rejected - 1,
                    }),
              },
            }),
          );
      }
      let expectedLinuxSha256: string | undefined;
      if (usesLinuxDemo(this.options)) {
        const inspected = await (
          this.dependencies.verifyLinuxLauncher ?? unverifiableLinuxLauncher
        )(this.options.launcherPath, this.options.environment, signal);
        if (!inspected.ok)
          return inspected.error.reason === "cancelled"
            ? err(cancelledLauncherVerification(signal, inspected.error))
            : err(
                new HopperStartError({
                  userMessage: inspected.error.message,
                  cause: inspected.error,
                  launchRejection: {
                    boundary: "publisher_verification",
                    reason: inspected.error.reason,
                  },
                }),
              );
        expectedLinuxSha256 = inspected.value.sha256;
      }
      const display = await this.#privateDisplay(signal);
      if (!display.ok) return display;
      const nativeHelperVerified =
        this.#platform === "darwin" &&
        this.options.launchMode === "native" &&
        (await (
          this.dependencies.verifyNativeHelper ?? verifyMacHopperNativeHelper
        )(this.options.launcherPath, this.options.environment, signal)) ===
          "verified";
      const prepared = await prepareHopperApplication(
        this.options.launcherPath,
        this.options.environment,
        signal,
      );
      if (!prepared) return err(hopperCancelledBySignal(signal));
      const linuxDemo = linuxDemoLaunch(
        this.options,
        session,
        argumentsForTarget,
        display.strategy,
        expectedLinuxSha256,
      );
      const started = await launchHopperProcess({
        options: this.options,
        session,
        bootstrapPath,
        ownsProcessLifetime,
        argumentsForTarget,
        linuxDemo,
        signal,
      });
      if (started === null) return err(hopperCancelledBySignal(signal));
      launched = true;
      const cleanup = () =>
        cleanupHopperLauncherSession({
          helper: linuxDemo === undefined ? undefined : started.process,
          ownership: started.ownership,
          orderlyShutdownGraceMs:
            this.dependencies.demoOrderlyShutdownGraceMs ??
            LINUX_DEMO_ORDERLY_SHUTDOWN_GRACE_MS,
        });
      const ownedLauncher = {
        ...(input.loadedPath === this.options.targetPath
          ? {}
          : { preparedImagePath: input.loadedPath }),
        process: started.process,
        ownsProcessLifetime: true as const,
        ownership: started.ownership,
        cleanup,
        launcherCommand: linuxDemo?.command ?? this.options.launcherPath,
        ...(lease === undefined ? {} : { releaseLease: () => lease.release() }),
      };
      return ownsProcessLifetime
        ? ok({
            ...ownedLauncher,
            providerLifetime: "launcher-process",
            shutdownMode: "process-cleanup",
          })
        : ok({
            ...ownedLauncher,
            providerLifetime: "external-application",
            shutdownMode: "bridge-request",
            ...(nativeHelperVerified
              ? { nativeHelperVerified: true as const }
              : {}),
            ...(this.#platform === "darwin"
              ? { authorizationDenialBeforeHandoff: true as const }
              : {}),
          });
    } catch (cause: unknown) {
      return err(hopperLaunchFailure(cause, signal));
    } finally {
      if (!launched)
        await rm(bootstrapPath, { force: true }).catch(() => undefined);
    }
  }

  async #acquireLaunchLease(
    runId: string,
  ): Promise<Result<OwnedLease | undefined, HopperStartError>> {
    const platform = this.#platform;
    const applicationLease =
      platform === "linux" && usesLinuxDemo(this.options);
    if (!applicationLease && platform !== "darwin") return ok(undefined);
    try {
      const acquisition = applicationLease
        ? await (
            this.dependencies.acquireApplicationLease ??
            acquireLinuxHopperApplicationLease
          )({ runId, resources: this.#probeResources })
        : await (
            this.dependencies.acquireTargetLease ?? acquireHopperTargetLease
          )({
            targetPath: this.options.targetPath,
            targetKind: this.options.targetKind,
            loaderArgs: this.options.loaderArgs,
            runId,
            resources: this.#probeResources,
          });
      if (!acquisition.acquired)
        return err(
          new HopperStartError({
            ownerRunId: acquisition.owner.runId,
            userMessage: applicationLease
              ? `Linux Hopper is already active in REA session ${acquisition.owner.runId}; it cannot open ${this.options.targetPath} in another session. This build forwards new launches to the existing application. Use the owning REA session to switch targets, or close it before retrying.`
              : `This Hopper target is already open in REA session ${acquisition.owner.runId}. ` +
                "Use that REA session or close it before opening this target again.",
          }),
        );
      return ok(acquisition.lease);
    } catch (cause: unknown) {
      return err(
        cause instanceof HopperStartError
          ? cause
          : new HopperStartError({ cause }),
      );
    }
  }

  async #writeBootstrap(
    session: BridgeSession,
    ownsProcessLifetime: boolean,
    loadedPath: string,
  ): Promise<Result<string, HopperStartError>> {
    const bootstrapPath = `${session.directory}/bootstrap.py`;
    try {
      await writeFile(
        bootstrapPath,
        bridgeBootstrapSource(
          session,
          this.options,
          ownsProcessLifetime,
          loadedPath,
        ),
        { encoding: "utf8", mode: 0o600 },
      );
      await chmod(bootstrapPath, 0o600);
      return ok(bootstrapPath);
    } catch (cause: unknown) {
      await rm(bootstrapPath, { force: true }).catch(() => undefined);
      return err(new HopperStartError({ cause }));
    }
  }

  async #privateDisplay(signal: AbortSignal | undefined): Promise<
    | {
        readonly ok: true;
        readonly strategy: LinuxPrivateDisplayRunnableStrategy | undefined;
      }
    | {
        readonly ok: false;
        readonly error: HopperProcessError | HopperCancelledError;
      }
  > {
    if (!usesLinuxDemo(this.options)) return { ok: true, strategy: undefined };
    const selection = await (
      this.dependencies.selectPrivateDisplay ??
      selectLinuxPrivateDisplayStrategy
    )({
      helperPath: this.options.demoHelperPath,
      environment: this.options.environment,
      ...(signal === undefined ? {} : { signal }),
    });
    const pending = selection.ok ? undefined : selection.cleanup;
    if (pending !== undefined)
      this.#probeResources.retain({
        kind: "lease",
        resource: "hopper-private-display-probe",
        lease: pending.lease,
      });
    const cleanup =
      pending === undefined
        ? undefined
        : {
            reason: pending.reason,
            resources: [
              ...(pending.lease.cleanupResources ?? [
                "hopper-private-display-probe",
              ]),
            ],
          };
    const error = isAborted(signal)
      ? new HopperCancelledError(signal.reason, { cleanup })
      : selection.ok
        ? undefined
        : new HopperProcessError(selection.exitCode, {
            diagnostic: selection.diagnostic,
            cleanup,
          });
    if (error === undefined)
      return {
        ok: true,
        strategy: selection.ok ? selection.strategy : undefined,
      };
    if (pending !== undefined)
      new AnalysisCleanupLeaseGroup(error, [pending.lease]);
    return { ok: false, error };
  }
}

export const bridgeBootstrapSource = (
  session: BridgeSession,
  options: SharedHopperApplicationLauncherOptions,
  ownsProcessLifetime: boolean,
  loadedPath: string,
): string => {
  const limit = options.bridgeMaxRequestBytes;
  const injectedLimit =
    (limit?.source === "setting" || limit?.source === "runtime") &&
    Number.isSafeInteger(limit.maximumBytes) &&
    limit.maximumBytes >= MINIMUM_BRIDGE_MAX_REQUEST_BYTES &&
    limit.maximumBytes <= MAXIMUM_BRIDGE_MAX_REQUEST_BYTES
      ? `REA_BRIDGE_MAX_REQUEST_BYTES = ${String(limit.maximumBytes)}`
      : undefined;
  return [
    `REA_SOCKET = ${JSON.stringify(session.socketPath)}`,
    `REA_TOKEN = ${JSON.stringify(session.token)}`,
    `REA_RUN_ID = ${JSON.stringify(session.runId)}`,
    `REA_TARGET_PATH = ${JSON.stringify(loadedPath)}`,
    `REA_OWNS_PROCESS_LIFETIME = ${ownsProcessLifetime ? "True" : "False"}`,
    `REA_RECONNECT_TIMEOUT_SECONDS = ${HOPPER_SHUTDOWN_TIMEOUT_MS / 1_000}`,
    ...(injectedLimit === undefined ? [] : [injectedLimit]),
    `exec(compile(open(${JSON.stringify(options.bridgeScriptPath)}, 'rb').read(), ${JSON.stringify(options.bridgeScriptPath)}, 'exec'))`,
    "",
  ].join("\n");
};

const launchHopperProcess = async (input: {
  readonly options: HopperApplicationLauncherOptions;
  readonly session: BridgeSession;
  readonly bootstrapPath: string;
  readonly ownsProcessLifetime: boolean;
  readonly argumentsForTarget: readonly string[];
  readonly linuxDemo: ReturnType<typeof linuxDemoLaunch>;
  readonly signal: AbortSignal | undefined;
}): Promise<Awaited<ReturnType<typeof spawnOwnedProviderProcess>> | null> => {
  const ownershipCommand =
    input.linuxDemo?.ownershipCommand ?? input.options.launcherPath;
  const spawn = (arguments_: readonly string[]) =>
    spawnOwnedProviderProcess({
      command: input.options.launcherPath,
      arguments: arguments_,
      runId: input.session.runId,
      expectedCommand: ownershipCommand,
      hostEnvironment: input.options.environment,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  if (input.linuxDemo !== undefined)
    return spawnOwnedProviderProcess({
      command: input.linuxDemo.command,
      arguments: input.linuxDemo.args,
      runId: input.session.runId,
      expectedCommand: ownershipCommand,
      hostEnvironment: input.options.environment,
      stdin: "pipe",
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  return spawn(input.argumentsForTarget);
};

export const linuxDemoLaunch = (
  options: HopperApplicationLauncherOptions,
  session: BridgeSession,
  hopperArgs: readonly string[],
  strategy: LinuxPrivateDisplayRunnableStrategy | undefined,
  expectedSha256?: string,
):
  | {
      readonly command: string;
      readonly args: readonly string[];
      readonly ownershipCommand: string;
    }
  | undefined => {
  if (!usesLinuxDemo(options) || options.demoHelperPath === undefined)
    return undefined;
  if (expectedSha256 === undefined || !/^[a-f0-9]{64}$/u.test(expectedSha256))
    throw new TypeError(
      "Linux Hopper launch requires an authenticated launcher SHA-256",
    );
  const helperArguments = [
    options.demoHelperPath,
    "--owner-stdin",
    "--strategy",
    strategy ?? "direct",
    ...(strategy === "user-mount-namespace" ? ["--mount-private-x11"] : []),
    "--hopper",
    options.launcherPath,
    "--expected-launcher-sha256",
    expectedSha256,
    "--socket",
    session.socketPath,
    "--",
    options.launcherPath,
    ...hopperArgs,
  ];
  if (strategy === "user-mount-namespace")
    return {
      command: "/usr/bin/unshare",
      ownershipCommand: "/usr/bin/python3",
      args: [
        "--user",
        "--map-root-user",
        "--mount",
        "--propagation",
        "private",
        "/usr/bin/python3",
        ...helperArguments,
      ],
    };
  return {
    command: "/usr/bin/python3",
    ownershipCommand: "/usr/bin/python3",
    args: helperArguments,
  };
};

const unverifiableLinuxLauncher: LinuxHopperLauncherVerification["inspect"] =
  () =>
    Promise.resolve(
      err(
        Object.assign(
          new Error(
            "Linux Hopper launcher verification is not configured; REA does not run an unverified launcher.",
          ),
          { reason: "verification_unavailable" },
        ),
      ),
    );

const cancelledLauncherVerification = (
  signal: AbortSignal | undefined,
  error: Error,
): HopperCancelledError => {
  if (isAborted(signal)) return new HopperCancelledError(signal.reason);
  return Object.hasOwn(error, "cause")
    ? new HopperCancelledError(error.cause)
    : new HopperCancelledError();
};

const hopperLaunchFailure = (
  cause: unknown,
  signal: AbortSignal | undefined,
): HopperCancelledError | HopperStartError =>
  isAborted(signal)
    ? new HopperCancelledError(signal.reason)
    : new HopperStartError({ cause });

const cleanupHopperLauncherSession = async (input: {
  readonly helper: ProviderProcessHandle | undefined;
  readonly ownership: OwnedProcessGroup;
  readonly orderlyShutdownGraceMs: number;
}): Promise<ProcessCleanupResult> => {
  const helper = input.helper;
  if (
    helper !== undefined &&
    helper.exitCode === null &&
    helper.signalCode === null
  ) {
    try {
      helper.stdin?.end();
    } catch {
      // Already gone; the group cleanup below covers the remainder.
    }
    await waitForHelperExit(helper, input.orderlyShutdownGraceMs);
  }
  return cleanupOwnedProcessGroup(input.ownership);
};

const waitForHelperExit = (
  helper: ProviderProcessHandle,
  timeoutMs: number,
): Promise<void> =>
  new Promise((resolve) => {
    if (helper.exitCode !== null || helper.signalCode !== null)
      return resolve();
    const timer = setTimeout(
      () => {
        helper.off("exit", onExit);
        resolve();
      },
      Math.max(0, timeoutMs),
    );
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    helper.once("exit", onExit);
  });

export const usesLinuxDemo = (
  options: HopperApplicationLauncherOptions,
): options is HopperApplicationLauncherOptions & {
  readonly launchMode: "verified_linux_demo";
  readonly demoHelperPath: string;
} => options.launchMode === "verified_linux_demo";

const prepareHopperApplication = async (
  launcherPath: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
): Promise<boolean> => {
  const appBundle = hopperApplicationBundle(launcherPath);
  if (appBundle === undefined) return isAborted(signal) !== true;
  const executablePath = join(appBundle, "Contents/MacOS/Hopper Disassembler");
  if (await processIsRunning(executablePath, environment))
    return isAborted(signal) !== true;
  await execFileAsync(
    "/usr/bin/open",
    ["--hide", "--background", "-a", appBundle],
    { env: environment },
  );
  return (
    (await waitForAbortableDelay(HOPPER_BACKGROUND_STARTUP_MS, signal)) ===
    "elapsed"
  );
};

const hopperApplicationBundle = (launcherPath: string): string | undefined => {
  if (basename(launcherPath) !== "hopper") return undefined;
  const candidate = dirname(dirname(dirname(launcherPath)));
  return extname(candidate) === ".app" ? candidate : undefined;
};

const processIsRunning = async (
  executablePath: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): Promise<boolean> => {
  try {
    const processes = await execFileOutput(
      "/bin/ps",
      ["-ax", "-o", "command="],
      { env: environment },
    );
    return processes.stdout
      .split("\n")
      .some((command) => command.trim() === executablePath);
  } catch (cause: unknown) {
    void cause;
    return false;
  }
};
