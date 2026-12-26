import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import { macosMajorVersion } from "../domain/macosVersion.js";
import { unsupportedHopperHostAdvice } from "../hopperPaths/HopperLauncherDiscovery.js";
import { isAborted } from "../domain/analysisErrorCore.js";
import type { AnalysisCleanupObservation } from "../domain/analysisErrorBase.js";
import type { HopperInstallFailureReason } from "./SetupInstallFailure.js";
import {
  access,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

import {
  boundedStopLiveness,
  execFileBoundedOutput,
  restoreTerminalMode,
  type BoundedStopTransaction,
  type BoundedTerminalClose,
} from "../process/ExecFileBoundedOutput.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { execFileOutput } from "../process/ExecFileOutput.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import {
  downloadHopperPackage,
  type HopperDownload,
  type HopperRequestFailure,
} from "./HopperDownload.js";
import { isAbortOf } from "../process/SignalAbort.js";
import {
  inspectLinuxHopperPythonRuntime,
  linuxHopperPythonUnavailable,
  LinuxHopperPythonError,
} from "./LinuxHopperPython.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { err, type Result } from "../domain/result.js";
import {
  HOPPER_RELEASES_URL,
  HOPPER_PUBLIC_KEY_URL,
  HOPPER_DOWNLOAD_PREFIX,
  HOPPER_LINUX_PRIMARY_FINGERPRINT,
  HopperReleaseError,
  type LinuxHopperRelease,
  type LinuxPackageFamily,
} from "./HopperReleaseFeed.js";
import {
  LinuxHopperPublisher,
  retryLinuxHopperPublisherCleanup,
  type VerifiedLinuxHopperPackage,
  type VerifiedLinuxHopperLauncher,
} from "./LinuxHopperPublisher.js";
import type { LinuxHopperLauncherVerification } from "../ports/LinuxHopperLauncherVerification.js";
import { errorMessage } from "../kernel/errorMessage.js";

const PACKAGE_MANAGER_OUTPUT_BYTES = 64 * 1024;
const PACKAGE_MANAGER_COMPLETION_MS = 15 * 60_000;
const PACKAGE_STOP_GRACE_SECONDS = 5;
const SUPPORTED_RELEASE_ARCHITECTURE: NodeJS.Architecture = "x64";

export const LINUX_HOPPER_SETUP_HOSTS =
  "an x86_64 host running Ubuntu 24.04+, Fedora 41+, Nobara 44+, Arch Linux, CachyOS, or Omarchy";

export type HopperSetupSupport =
  | { readonly supported: true }
  | {
      readonly supported: "unknown";
      readonly check: "release-minimum-macos";
    }
  | { readonly supported: false; readonly remediation: string };

export const hopperSetupSupport = (
  host: HostPlatform,
  macosVersion: string | undefined,
  linuxDistribution: LinuxDistribution | undefined,
): HopperSetupSupport => {
  const { platform } = host;
  if (platform === "darwin") {
    const major = macosMajorVersion(macosVersion);
    if (major === undefined)
      return {
        supported: false,
        remediation:
          "The macOS version could not be determined. Check /usr/bin/sw_vers -productVersion and rerun doctor.",
      };
    return major >= 12
      ? { supported: "unknown", check: "release-minimum-macos" }
      : { supported: false, remediation: "Upgrade to macOS 12 or newer." };
  }
  if (platform === "linux")
    return linuxDistribution?.hopperSetupSupported === true
      ? { supported: true }
      : {
          supported: false,
          remediation:
            unsupportedLinuxHopperSetupRemediation(linuxDistribution),
        };
  const advice = unsupportedHopperHostAdvice(host);
  return {
    supported: false,
    remediation: `${advice.reason} Run rea setup without --install-hopper. ${advice.alternative}.`,
  };
};

export const unsupportedLinuxHopperSetupRemediation = (
  distribution: LinuxDistribution | undefined,
): string => {
  const requirement = `Automated Hopper setup requires ${LINUX_HOPPER_SETUP_HOSTS}; configure an existing supported provider instead.`;
  if (distribution === undefined)
    return `This Linux distribution could not be read. ${requirement}`;
  const version =
    distribution.versionId === undefined ? "" : ` ${distribution.versionId}`;
  const family =
    distribution.packageFamily === undefined
      ? ""
      : `, ${distribution.packageFamily} packages`;
  const architecture =
    distribution.architecture === undefined
      ? ""
      : ` on ${distribution.architecture}`;
  return `This host reports ${distribution.id}${version}${family}${architecture}. ${requirement}`;
};

export interface LinuxHopperInstallDisclosure {
  readonly networkOrigins: readonly string[];
  readonly integrity: string;
  readonly commands: readonly string[];
}

export const linuxHopperInstallDisclosure = (
  family: LinuxPackageFamily,
  isRoot: boolean,
): LinuxHopperInstallDisclosure => {
  return {
    networkOrigins: [
      HOPPER_RELEASES_URL,
      HOPPER_PUBLIC_KEY_URL,
      HOPPER_DOWNLOAD_PREFIX,
    ],
    integrity: `Detached PGP signature · primary ${HOPPER_LINUX_PRIMARY_FINGERPRINT} · package byte identity and installed launcher SHA-256 from the official feed`,
    commands: [
      ...linuxPackageManagerCommands(
        family,
        `<verified-hopper.${family}>`,
        isRoot,
        true,
      ),
      ...(family === "deb"
        ? [
            debianPythonLibraryCommand(
              "<libpython matching /usr/bin/python3, if not loadable>",
              isRoot,
              true,
            ),
          ]
        : []),
    ].map(formatCommandForDisplay),
  };
};

interface LinuxDistributionIdentity {
  readonly id: string;
  readonly versionId?: string;
  readonly architecture?: NodeJS.Architecture;
}

export type LinuxDistribution = LinuxDistributionIdentity &
  (
    | {
        readonly packageFamily: LinuxPackageFamily;
        readonly hopperSetupSupported: true;
      }
    | {
        readonly packageFamily: LinuxPackageFamily | undefined;
        readonly hopperSetupSupported: false;
      }
  );

export const supportsReaHost = (
  distribution: LinuxDistribution | undefined,
): boolean =>
  distribution?.id === "nixos" || distribution?.packageFamily !== undefined;

export interface LinuxPackageInstallFailure {
  readonly command: string;
  readonly exitCode: string | number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
  readonly completionWindow?: {
    readonly timeoutMs: number;
    readonly signalDelivered: boolean;
  };
  readonly unfinishedTransaction?: BoundedStopTransaction;
  readonly unfinishedDescendants?: readonly BoundedStopTransaction[];
  readonly censusIncomplete?: true;
}

interface PackageArchiveHold {
  readonly unfinishedTransaction?: BoundedStopTransaction;
  readonly unfinishedDescendants?: readonly BoundedStopTransaction[];
  readonly censusIncomplete?: true;
  readonly terminalCloses?: readonly BoundedTerminalClose[];
  readonly directoryCleanups?: readonly LinuxHopperTemporaryCleanupFailure[];
}

type LinuxPackageCommandOutcome =
  | ({ readonly status: "installed" } & PackageArchiveHold)
  | ({
      readonly status: "failed";
      readonly failure: LinuxPackageInstallFailure;
    } & PackageArchiveHold);

export type LinuxPackageInstallOutcome =
  | LinuxPackageCommandOutcome
  | ({
      readonly status: "cancelled";
      readonly cause: unknown;
      readonly failure?: LinuxPackageInstallFailure;
    } & PackageArchiveHold)
  | ({
      readonly status: "runtime_unavailable";
      readonly failure: LinuxHopperPythonError;
    } & PackageArchiveHold);

export interface LinuxHopperInstallHost {
  distribution(): Promise<LinuxDistribution | undefined>;
  release(
    family: LinuxPackageFamily,
    signal?: AbortSignal,
  ): Promise<Result<LinuxHopperRelease, HopperReleaseError>>;
  download(
    url: string,
    options: { readonly signal?: AbortSignal },
  ): Promise<HopperDownload>;
  createTemporaryDirectory(): Promise<string>;
  writeArchive(path: string, bytes: Uint8Array): Promise<void>;
  installPackage(
    family: LinuxPackageFamily,
    archive: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LinuxPackageInstallOutcome>;
  verifyArchive(
    family: LinuxPackageFamily,
    release: LinuxHopperRelease,
    archive: string,
    signal?: AbortSignal,
  ): Promise<Result<VerifiedLinuxHopperPackage, HopperReleaseError>>;
  retainVerifiedArchive(
    verified: VerifiedLinuxHopperPackage,
    archive: string,
    signal?: AbortSignal,
  ): Promise<Result<void, HopperReleaseError>>;
  launcherStatus(
    path: string,
    expectedSha256: string,
  ): Promise<LinuxHopperLauncherStatus>;
  cleanup(path: string): Promise<void>;
  close?(): Promise<void>;
}

interface LinuxHopperOperationFailure {
  readonly operation:
    | HopperInstallFailureReason
    | "access"
    | "dependencies"
    | "hash";
  readonly detail: string;
  readonly path?: string;
  readonly systemCode?: string;
}

const operationFailure = (
  operation: LinuxHopperOperationFailure["operation"],
  cause: unknown,
  path?: string,
): LinuxHopperOperationFailure => {
  const code: unknown =
    cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return {
    operation,
    detail: errorMessage(cause),
    ...(path === undefined ? {} : { path }),
    ...(typeof code === "string" ? { systemCode: code } : {}),
  };
};

export type LinuxHopperInstallResult =
  | ({ readonly status: "installed"; readonly launcherPath: string } & {
      readonly cleanupFailure?: LinuxHopperTemporaryCleanupFailure;
      readonly terminalCloses?: readonly BoundedTerminalClose[];
      readonly directoryCleanups?: readonly LinuxHopperTemporaryCleanupFailure[];
    })
  | ({
      readonly status: "failed";
      readonly reason:
        | "unsupported_host"
        | "release_metadata"
        | "download"
        | "archive_write"
        | "launcher_inspection"
        | "integrity"
        | "launcher_digest_mismatch"
        | "authorization_or_package_manager"
        | "launcher_missing"
        | "runtime_dependencies"
        | "unsupported_hopper_build"
        | "publisher_verification_failed"
        | "verification_unavailable"
        | "cleanup_failed"
        | "cancelled";
      readonly packageFailure?: LinuxPackageInstallFailure;
      readonly verificationFailure?: HopperReleaseError;
      readonly pythonRuntimeFailure?: LinuxHopperPythonError;
      readonly operationFailure?: LinuxHopperOperationFailure;
      readonly download?: HopperRequestFailure;
      readonly cancellationReason?: unknown;
      readonly distribution?: LinuxDistribution;
    } & {
      readonly cleanupFailure?: LinuxHopperTemporaryCleanupFailure;
      readonly terminalCloses?: readonly BoundedTerminalClose[];
      readonly directoryCleanups?: readonly LinuxHopperTemporaryCleanupFailure[];
    });

export interface LinuxHopperTemporaryCleanupFailure {
  readonly path: string;
  readonly reason: string;
  readonly retainUntil?: "transaction-exit";
  readonly transaction?: BoundedStopTransaction;
  readonly descendants?: readonly BoundedStopTransaction[];
  readonly censusIncomplete?: true;
}

export class LinuxHopperTemporaryCleanupOwner {
  private readonly pending = new Map<
    string,
    LinuxHopperTemporaryCleanupFailure
  >();

  retain(failure: LinuxHopperTemporaryCleanupFailure): void {
    this.pending.set(failure.path, failure);
  }

  async retry(
    cleanup: (path: string) => Promise<void>,
    liveness: (
      transaction: BoundedStopTransaction,
    ) => "running" | "exited" | "unreadable" = boundedStopLiveness,
  ): Promise<AnalysisCleanupObservation | undefined> {
    const failures: string[] = [];
    for (const [path, failure] of this.pending) {
      const identities = [
        ...(failure.transaction === undefined ? [] : [failure.transaction]),
        ...(failure.descendants ?? []),
      ];
      if (
        failure.retainUntil === "transaction-exit" &&
        (failure.censusIncomplete === true ||
          identities.length === 0 ||
          identities.some((identity) => liveness(identity) !== "exited"))
      ) {
        failures.push(`${path} remains: ${failure.reason}`);
        continue;
      }
      try {
        await cleanup(path);
        this.pending.delete(path);
      } catch (cause: unknown) {
        const reason = errorMessage(cause);
        failures.push(
          `Linux Hopper temporary cleanup failed for ${path}: ${reason}`,
        );
      }
    }
    return failures.length === 0
      ? undefined
      : {
          reason: failures.join("; "),
          resources: [...this.pending.keys()],
        };
  }
}

export class LinuxHopperTerminalCloseOwner {
  readonly #pending: BoundedTerminalClose[] = [];

  retain(closes: readonly BoundedTerminalClose[]): void {
    this.#pending.push(...closes);
  }

  async retry(): Promise<AnalysisCleanupObservation | undefined> {
    const retained: BoundedTerminalClose[] = [];
    const reasons: string[] = [];
    for (const close of this.#pending) {
      try {
        if (close.restore !== undefined)
          await restoreTerminalMode(close.handle.handle.fd, close.restore);
        await close.handle.close();
      } catch (cause: unknown) {
        retained.push({
          handle: close.handle,
          cause,
          ...(close.restore === undefined ? {} : { restore: close.restore }),
        });
        reasons.push(errorMessage(cause));
      }
    }
    this.#pending.length = 0;
    this.#pending.push(...retained);
    return retained.length === 0
      ? undefined
      : {
          reason: `The caller terminal stayed open: ${reasons.join("; ")}`,
          resources: retained.map(() => "/dev/tty"),
        };
  }
}

export const retainLinuxHopperTerminalCloses = (
  owner: LinuxHopperTerminalCloseOwner,
  result: { readonly terminalCloses?: readonly BoundedTerminalClose[] },
): boolean => {
  const closes = result.terminalCloses;
  if (closes === undefined || closes.length === 0) return false;
  owner.retain(closes);
  return true;
};

export type LinuxHopperLauncherStatus =
  | "ready"
  | "missing"
  | "runtime_dependencies"
  | "unsupported_hopper_build"
  | "cleanup_failed"
  | {
      readonly status: "inspection_failed";
      readonly operation: "access" | "dependencies" | "hash";
      readonly detail: string;
      readonly path: string;
      readonly systemCode?: string;
    };

export const parseLinuxDistribution = (
  text: string,
  architecture: NodeJS.Architecture,
): LinuxDistribution => {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/u.exec(line.trim());
    if (match === null) continue;
    const key = match[1];
    const encoded = match[2];
    if (key === undefined || encoded === undefined) continue;
    const quote = encoded[0];
    const quoted = (quote === "'" || quote === '"') && encoded.endsWith(quote);
    const value = !quoted
      ? encoded
      : quote === "'"
        ? encoded.slice(1, -1)
        : encoded.slice(1, -1).replace(/\\(["\\$`])/gu, "$1");
    fields.set(key, value);
  }
  const id = (fields.get("ID") ?? "unknown").toLowerCase();
  const versionId = fields.get("VERSION_ID");
  const packageFamily = packageFamilyFor(id, fields.get("ID_LIKE"));
  const hopperSetupSupported =
    packageFamily !== undefined &&
    architecture === SUPPORTED_RELEASE_ARCHITECTURE &&
    (id === "arch" ||
      id === "cachyos" ||
      (id === "omarchy" && packageFamily === "arch") ||
      (id === "ubuntu" && versionAtLeast(versionId, 24)) ||
      (id === "fedora" && versionAtLeast(versionId, 41)) ||
      (id === "nobara" && versionAtLeast(versionId, 44)));
  const identity = {
    id,
    architecture,
    ...(versionId === undefined ? {} : { versionId }),
  };
  return hopperSetupSupported
    ? { ...identity, packageFamily, hopperSetupSupported: true }
    : { ...identity, packageFamily, hopperSetupSupported: false };
};

export const readLinuxDistribution = async (
  architecture: NodeJS.Architecture,
): Promise<LinuxDistribution | undefined> => {
  try {
    return parseLinuxDistribution(
      await readFile("/etc/os-release", "utf8"),
      architecture,
    );
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

const archiveHoldCleanup = (
  path: string,
  hold: PackageArchiveHold | undefined,
): LinuxHopperTemporaryCleanupFailure | undefined => {
  if (hold === undefined) return undefined;
  const transaction = hold.unfinishedTransaction;
  const descendants = hold.unfinishedDescendants;
  const identified =
    transaction !== undefined ||
    (descendants !== undefined && descendants.length > 0);
  if (!identified && hold.censusIncomplete !== true) return undefined;
  return {
    path,
    reason:
      "The package transaction may still be running and can still read this directory.",
    retainUntil: "transaction-exit",
    ...(transaction === undefined ? {} : { transaction }),
    ...(descendants === undefined || descendants.length === 0
      ? {}
      : { descendants }),
    ...(hold.censusIncomplete === true
      ? { censusIncomplete: true as const }
      : {}),
  };
};

const attachTerminalCloses = (
  result: LinuxHopperInstallResult,
  hold: PackageArchiveHold | undefined,
): LinuxHopperInstallResult => {
  const terminalCloses = hold?.terminalCloses;
  const directoryCleanups = hold?.directoryCleanups;
  return {
    ...result,
    ...(terminalCloses === undefined || terminalCloses.length === 0
      ? {}
      : { terminalCloses }),
    ...(directoryCleanups === undefined || directoryCleanups.length === 0
      ? {}
      : { directoryCleanups }),
  };
};

const holdSpread = (hold: PackageArchiveHold): PackageArchiveHold => ({
  ...(hold.unfinishedTransaction === undefined
    ? {}
    : { unfinishedTransaction: hold.unfinishedTransaction }),
  ...(hold.unfinishedDescendants === undefined ||
  hold.unfinishedDescendants.length === 0
    ? {}
    : { unfinishedDescendants: hold.unfinishedDescendants }),
  ...(hold.censusIncomplete === true
    ? { censusIncomplete: true as const }
    : {}),
  ...(hold.terminalCloses === undefined || hold.terminalCloses.length === 0
    ? {}
    : { terminalCloses: hold.terminalCloses }),
  ...(hold.directoryCleanups === undefined ||
  hold.directoryCleanups.length === 0
    ? {}
    : { directoryCleanups: hold.directoryCleanups }),
});

const retainedStagingCleanup = (
  result: LinuxHopperInstallResult,
  path: string,
  installedHold: PackageArchiveHold | undefined,
): LinuxHopperTemporaryCleanupFailure | undefined => {
  if (result.status !== "installed" && result.status !== "failed")
    return undefined;
  const failure =
    result.status === "failed" ? result.packageFailure : undefined;
  const current = failure === undefined ? {} : holdSpread(failure);
  return archiveHoldCleanup(
    path,
    mergeArchiveHold(installedHold ?? {}, current),
  );
};

export const installLinuxHopper = async (
  host: LinuxHopperInstallHost,
  options: {
    readonly signal?: AbortSignal;
  } = {},
): Promise<LinuxHopperInstallResult> => {
  if (isAborted(options.signal))
    return cancelledInstall(options.signal?.reason);
  const distribution = await host.distribution();
  if (distribution?.hopperSetupSupported !== true)
    return {
      status: "failed",
      reason: "unsupported_host",
      ...(distribution === undefined ? {} : { distribution }),
    };
  let temporary: string | undefined;
  let installedHold: PackageArchiveHold | undefined;
  let result: LinuxHopperInstallResult;
  let stage: Extract<LinuxHopperInstallResult, { status: "failed" }>["reason"] =
    "release_metadata";
  let operationPath: string | undefined;
  try {
    result = await (async (): Promise<LinuxHopperInstallResult> => {
      const selected = await host.release(
        distribution.packageFamily,
        options.signal,
      );
      if (!selected.ok)
        return publisherFailure(
          selected.error,
          selected.error.reason === "cancelled"
            ? "cancelled"
            : "release_metadata",
        );
      const release = selected.value;
      stage = "download";
      const archiveDownload = await host.download(release.filename, options);
      if (!archiveDownload.ok)
        return {
          status: "failed",
          reason: "download",
          download: { request: "package", ...archiveDownload.error },
        };
      stage = "archive_write";
      temporary = await host.createTemporaryDirectory();
      const archive = posix.join(
        temporary,
        `hopper.${distribution.packageFamily}`,
      );
      operationPath = archive;
      await host.writeArchive(archive, archiveDownload.value);
      stage = "publisher_verification_failed";
      const verified = await host.verifyArchive(
        distribution.packageFamily,
        release,
        archive,
        options.signal,
      );
      if (!verified.ok)
        return publisherFailure(
          verified.error,
          verified.error.reason === "cache_missing"
            ? "verification_unavailable"
            : verified.error.reason,
        );
      const retained = await host.retainVerifiedArchive(
        verified.value,
        archive,
        options.signal,
      );
      if (!retained.ok)
        return publisherFailure(
          retained.error,
          retained.error.reason === "cache_missing"
            ? "verification_unavailable"
            : retained.error.reason,
        );
      if (isAborted(options.signal))
        return cancelledInstall(options.signal?.reason);
      stage = "authorization_or_package_manager";
      const install = await host.installPackage(
        distribution.packageFamily,
        archive,
        options,
      );
      installedHold = holdSpread(install);
      if (install.status === "cancelled")
        return cancelledInstall(install.cause, install.failure);
      if (install.status === "failed")
        return {
          status: "failed",
          reason: "authorization_or_package_manager",
          packageFailure: install.failure,
        };
      if (install.status === "runtime_unavailable")
        return {
          status: "failed",
          reason: "runtime_dependencies",
          pythonRuntimeFailure: install.failure,
        };
      stage = "launcher_inspection";
      const launcherPath = "/opt/hopper/bin/Hopper";
      operationPath = launcherPath;
      const launcherStatus = await host.launcherStatus(
        launcherPath,
        release.main_exe_hash,
      );
      if (typeof launcherStatus !== "string")
        return {
          status: "failed",
          reason: "launcher_inspection",
          operationFailure: launcherStatus,
        };
      if (launcherStatus !== "ready")
        return {
          status: "failed",
          reason:
            launcherStatus === "missing" ? "launcher_missing" : launcherStatus,
        };
      return {
        status: "installed",
        launcherPath,
      };
    })();
  } catch (cause: unknown) {
    const cancelled = isAbortOf(cause, options.signal);
    result = {
      status: "failed",
      reason: cancelled ? "cancelled" : stage,
      operationFailure: operationFailure(stage, cause, operationPath),
      ...(cancelled ? { cancellationReason: options.signal?.reason } : {}),
    };
  }
  result = attachTerminalCloses(result, installedHold);
  if (temporary === undefined) return result;
  const retained = retainedStagingCleanup(result, temporary, installedHold);
  if (retained !== undefined) return { ...result, cleanupFailure: retained };
  try {
    await host.cleanup(temporary);
    return result;
  } catch (cause: unknown) {
    return {
      ...result,
      cleanupFailure: {
        path: temporary,
        reason: errorMessage(cause),
      },
    };
  }
};

export const systemLinuxHopperInstallHost = (
  environment: Readonly<NodeJS.ProcessEnv>,
  distribution: LinuxHopperInstallHost["distribution"],
): LinuxHopperInstallHost => {
  const publisher = systemLinuxHopperPublisher(environment);
  return {
    distribution,
    release: (family, signal) => publisher.currentRelease(family, signal),
    download: downloadHopperPackage,
    createTemporaryDirectory: () => mkdtemp(join(tmpdir(), "rea-hopper-")),
    writeArchive: (path, bytes) => writeFile(path, bytes, { mode: 0o600 }),
    installPackage: (family, archive, options) =>
      installSystemPackage(family, archive, environment, options?.signal),
    verifyArchive: (family, release, archive, signal) =>
      publisher.verifyArchive(family, release, archive, signal),
    retainVerifiedArchive: (verified, archive, signal) =>
      publisher.retainVerifiedArchive(verified, archive, signal),
    async launcherStatus(path, expectedSha256) {
      let operation: "access" | "dependencies" | "hash" = "access";
      try {
        await access(path);
        operation = "dependencies";
        const linked = await execFileOutput("ldd", [path], {
          env: environment,
        });
        if (
          !linuxSharedLibrariesAvailable(`${linked.stdout}\n${linked.stderr}`)
        )
          return "runtime_dependencies";
        operation = "hash";
        return (await publisher.hashLauncher(path)) === expectedSha256
          ? "ready"
          : "unsupported_hopper_build";
      } catch (cause: unknown) {
        if (
          cause instanceof RegularFileCleanupFailure ||
          (cause instanceof HopperReleaseError &&
            cause.reason === "cleanup_failed") ||
          (cause instanceof ArtifactReaderFailure &&
            cause.cleanup !== undefined)
        )
          return "cleanup_failed";
        if (
          operation === "access" &&
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "ENOENT"
        )
          return "missing";
        return {
          status: "inspection_failed",
          ...operationFailure(operation, cause, path),
          operation,
          path,
        };
      }
    },
    cleanup: (path) => rm(path, { recursive: true, force: true }),
    close: () => closePublisherAndRetainedScopes(publisher),
  };
};

export const systemLinuxHopperPublisher = (
  environment: Readonly<NodeJS.ProcessEnv>,
): LinuxHopperPublisher =>
  new LinuxHopperPublisher(
    environment,
    async () =>
      (await readLinuxDistribution(HOST_PLATFORM.architecture))?.packageFamily,
  );

export const inspectLinuxHopperLauncher = async (
  path: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
): Promise<Result<VerifiedLinuxHopperLauncher, HopperReleaseError>> => {
  const publisher = systemLinuxHopperPublisher(environment);
  const result = await publisher.inspectLauncher(path, signal);
  try {
    await closePublisherAndRetainedScopes(publisher);
    return result;
  } catch (cause: unknown) {
    return err(
      new HopperReleaseError(
        "cleanup_failed",
        "Hopper publisher verification retains incomplete cleanup.",
        {
          cause: new AggregateError(
            result.ok ? [cause] : [result.error, cause],
            "Publisher verification outcomes",
          ),
        },
      ),
    );
  }
};

export const LINUX_HOPPER_LAUNCHER_VERIFICATION: LinuxHopperLauncherVerification =
  {
    inspect: inspectLinuxHopperLauncher,
    retryCleanup: retryLinuxHopperPublisherCleanup,
  };

const closePublisherAndRetainedScopes = async (
  publisher: LinuxHopperPublisher,
): Promise<void> => {
  try {
    await publisher.close();
  } catch {}
  await retryLinuxHopperPublisherCleanup();
};

export const linuxSharedLibrariesAvailable = (output: string): boolean =>
  !/(?:=>\s+not found|error while loading shared libraries)/iu.test(output);

const mergeArchiveHold = (
  left: PackageArchiveHold,
  right: PackageArchiveHold,
): PackageArchiveHold => {
  const descendants = [
    ...(left.unfinishedTransaction !== undefined &&
    right.unfinishedTransaction !== undefined
      ? [left.unfinishedTransaction]
      : []),
    ...(left.unfinishedDescendants ?? []),
    ...(right.unfinishedDescendants ?? []),
  ];
  const transaction = right.unfinishedTransaction ?? left.unfinishedTransaction;
  return {
    ...(transaction === undefined
      ? {}
      : { unfinishedTransaction: transaction }),
    ...(descendants.length === 0 ? {} : { unfinishedDescendants: descendants }),
    ...(left.censusIncomplete === true || right.censusIncomplete === true
      ? { censusIncomplete: true as const }
      : {}),
    ...terminalClosesSpread(left, right),
    ...directoryCleanupsSpread(left, right),
  };
};

const directoryCleanupsSpread = (
  ...holds: readonly PackageArchiveHold[]
): {
  readonly directoryCleanups?: readonly LinuxHopperTemporaryCleanupFailure[];
} => {
  const directoryCleanups = holds.flatMap(
    (hold) => hold.directoryCleanups ?? [],
  );
  return directoryCleanups.length === 0 ? {} : { directoryCleanups };
};

const terminalClosesSpread = (
  ...holds: readonly PackageArchiveHold[]
): { readonly terminalCloses?: readonly BoundedTerminalClose[] } => {
  const terminalCloses = holds.flatMap((hold) => hold.terminalCloses ?? []);
  return terminalCloses.length === 0 ? {} : { terminalCloses };
};

const installedPackage = (
  hold: PackageArchiveHold,
): LinuxPackageInstallOutcome => ({
  status: "installed",
  ...holdSpread(hold),
});

const withPriorHold = (
  outcome: Exclude<LinuxPackageInstallOutcome, { status: "installed" }>,
  prior: PackageArchiveHold,
): LinuxPackageInstallOutcome => ({
  ...outcome,
  ...holdSpread(prior),
  ...terminalClosesSpread(prior, outcome),
  ...directoryCleanupsSpread(prior, outcome),
});

const installSystemPackage = async (
  family: LinuxPackageFamily,
  archive: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
): Promise<LinuxPackageInstallOutcome> => {
  const cancelled = (): Extract<
    LinuxPackageInstallOutcome,
    { status: "cancelled" }
  > => ({
    status: "cancelled",
    cause: signal?.reason,
  });
  const isRoot = process.getuid?.() === 0;
  const probe = isRoot
    ? ({ available: false } as const)
    : await callerTerminalAvailable();
  const interactive = probe.available;
  let hold: PackageArchiveHold =
    probe.available && probe.terminalClose !== undefined
      ? { terminalCloses: [probe.terminalClose] }
      : {};
  for (const command of linuxPackageManagerCommands(
    family,
    archive,
    isRoot,
    interactive,
  )) {
    if (isAborted(signal)) return withPriorHold(cancelled(), hold);
    let result;
    try {
      result = await runPackageManagerCommand(command, environment, signal);
    } catch (cause) {
      return withPriorHold(commandPreparationFailure(command, cause), hold);
    }
    if (result.status !== "installed") return withPriorHold(result, hold);
    hold = mergeArchiveHold(hold, result);
  }
  if (isAborted(signal)) return withPriorHold(cancelled(), hold);
  if (family !== "deb") return installedPackage(hold);

  const python = await inspectLinuxHopperPythonRuntime(environment, signal);
  if (isAborted(signal)) return withPriorHold(cancelled(), hold);
  if (!python.ok)
    return withPriorHold(pythonInspectionFailure(python.error), hold);
  if (python.value.library.status === "loadable") return installedPackage(hold);
  if (python.value.library.status === "unknown")
    return withPriorHold(
      {
        status: "runtime_unavailable",
        failure: linuxHopperPythonUnavailable(python.value.library),
      },
      hold,
    );
  const packageName = "libpython" + python.value.version.join(".");
  const libraryCommand = debianPythonLibraryCommand(
    packageName,
    isRoot,
    interactive,
  );
  const libraryPath = python.value.library.path;
  if (
    posix.basename(libraryPath) !== packageName + ".so.1.0" ||
    !/^\/usr\/lib\/[a-z0-9_]+-linux-gnu[a-z0-9_]*$/u.test(
      posix.dirname(libraryPath),
    )
  )
    return withPriorHold(
      {
        status: "runtime_unavailable",
        failure: new LinuxHopperPythonError(
          "configuration_unknown",
          "Cannot determine the matching APT runtime package for " +
            libraryPath +
            ". Repair this interpreter's shared runtime before retrying.",
        ),
      },
      hold,
    );
  if (isAborted(signal)) return withPriorHold(cancelled(), hold);
  let installed;
  try {
    installed = await runPackageManagerCommand(
      libraryCommand,
      environment,
      signal,
    );
  } catch (cause) {
    return withPriorHold(
      commandPreparationFailure(libraryCommand, cause),
      hold,
    );
  }
  if (installed.status !== "installed") return withPriorHold(installed, hold);
  hold = mergeArchiveHold(hold, installed);
  if (isAborted(signal)) return withPriorHold(cancelled(), hold);
  const verified = await inspectLinuxHopperPythonRuntime(environment, signal);
  if (isAborted(signal)) return withPriorHold(cancelled(), hold);
  if (!verified.ok)
    return withPriorHold(pythonInspectionFailure(verified.error), hold);
  if (verified.value.library.status !== "loadable")
    return withPriorHold(
      {
        status: "runtime_unavailable",
        failure: linuxHopperPythonUnavailable(verified.value.library),
      },
      hold,
    );
  return installedPackage(hold);
};

const publisherFailure = (
  error: HopperReleaseError,
  reason: Exclude<HopperReleaseError["reason"], "cache_missing">,
): LinuxHopperInstallResult => ({
  status: "failed",
  reason,
  verificationFailure: error,
  ...(reason === "cancelled" ? { cancellationReason: error.cause } : {}),
  ...(error.download === undefined ? {} : { download: error.download }),
});

const cancelledInstall = (
  cause: unknown,
  packageFailure?: LinuxPackageInstallFailure,
): LinuxHopperInstallResult => ({
  status: "failed",
  reason: "cancelled",
  cancellationReason: cause,
  ...(packageFailure === undefined ? {} : { packageFailure }),
});

const pythonInspectionFailure = (
  failure: LinuxHopperPythonError,
): Exclude<LinuxPackageInstallOutcome, { status: "installed" }> =>
  failure.reason === "cancelled"
    ? { status: "cancelled", cause: failure.cause }
    : { status: "runtime_unavailable", failure };

interface PackageCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly completionBounded: boolean;
  readonly privilegedStop: boolean;
  readonly relayTerminal?: boolean;
}

const timeoutCommand = (
  executable: string,
  args: readonly string[],
  foreground = false,
): PackageCommand => ({
  executable: "/usr/bin/timeout",
  args: [
    ...(foreground ? ["--foreground"] : []),
    "--signal=TERM",
    `--kill-after=${PACKAGE_STOP_GRACE_SECONDS}s`,
    `${PACKAGE_MANAGER_COMPLETION_MS / 1000}s`,
    executable,
    ...args,
  ],
  completionBounded: true,
  privilegedStop: true,
});

const posixShellQuote = (value: string): string =>
  `'${value.replaceAll("'", `'\\''`)}'`;

export const linuxPackageTerminalShell = [
  'trap "" INT QUIT',
  "tty=/dev/tty",
  "cleanup() {",
  "  trap - EXIT TERM HUP",
  '  if [ -n "${reader-}" ]; then',
  '    parent=$(ps -o ppid= -p "$reader" 2>/dev/null | tr -d " ")',
  '    if [ "$parent" = "$$" ]; then',
  '      kill "$reader" 2>/dev/null',
  "    fi",
  '    wait "$reader" 2>/dev/null',
  "  fi",
  "}",
  "finish() { cleanup; exit 143; }",
  "trap cleanup EXIT",
  "trap finish TERM HUP",
  "status=0",
  'if [ -z "${2-}" ]; then exit 125; fi',
  "dir=$2",
  'mkdir -p "$dir" || exit 125',
  'if [ "$status" -eq 0 ]; then',
  "  fifo=$dir/in",
  '  mkfifo "$fifo" || status=125',
  "fi",
  'if [ "$status" -eq 0 ]; then',
  '  cat "$tty" > "$fifo" &',
  "  reader=$!",
  '  setsid -w script -q -e -c "$1" /dev/null < "$fifo"',
  "  status=$?",
  "fi",
  "cleanup",
  'exit "$status"',
].join("\n");

const terminalAuthorizedCommand = (
  executable: string,
  args: readonly string[],
): PackageCommand => {
  const bounded = timeoutCommand("pkexec", [executable, ...args], true);
  const inner = [bounded.executable, ...bounded.args]
    .map(posixShellQuote)
    .join(" ");
  return {
    executable: "/bin/sh",
    args: ["-c", linuxPackageTerminalShell, "sh", inner],
    completionBounded: true,
    privilegedStop: false,
    relayTerminal: true,
  };
};

export const callerTerminalAvailable = async (): Promise<
  | { readonly available: false }
  | { readonly available: true; readonly terminalClose?: BoundedTerminalClose }
> => {
  let terminal: OwnedFileHandle<FileHandle> | undefined;
  try {
    terminal = new OwnedFileHandle(await open("/dev/tty", "r+"));
  } catch {
    return { available: false };
  }
  try {
    await terminal.close();
    return { available: true };
  } catch (cause) {
    return { available: true, terminalClose: { handle: terminal, cause } };
  }
};

const unprivilegedPackageCommand = (
  executable: string,
  args: readonly string[],
): PackageCommand => ({
  ...timeoutCommand("pkexec", [executable, ...args]),
  privilegedStop: false,
});

const withPackagePrivilege = (
  executable: string,
  args: readonly string[],
  isRoot: boolean,
  interactive: boolean,
): PackageCommand => {
  if (isRoot) return timeoutCommand(executable, args);
  if (!interactive) return unprivilegedPackageCommand(executable, args);
  return terminalAuthorizedCommand(executable, args);
};

const debianPythonLibraryCommand = (
  packageName: string,
  isRoot: boolean,
  interactive: boolean,
): PackageCommand =>
  withPackagePrivilege(
    "apt-get",
    ["install", "-y", packageName],
    isRoot,
    interactive,
  );

const commandPreparationFailure = (
  command: PackageCommand,
  cause: unknown,
): Extract<LinuxPackageInstallOutcome, { status: "failed" }> => ({
  status: "failed",
  failure: {
    command: formatCommandForDisplay(command),
    exitCode: null,
    stdout: "",
    stderr: errorMessage(cause),
    outputTruncated: false,
  },
});

const runPackageManagerCommand = async (
  command: PackageCommand,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
): Promise<
  | LinuxPackageCommandOutcome
  | Extract<LinuxPackageInstallOutcome, { status: "cancelled" }>
> => {
  if (isAborted(signal)) return { status: "cancelled", cause: signal.reason };
  const relayDirectory =
    command.relayTerminal === true
      ? await mkdtemp(join(tmpdir(), "rea-hopper-tty-"))
      : undefined;
  let relayDirectoryFailure: LinuxHopperTemporaryCleanupFailure | undefined;
  let output;
  try {
    output = await execFileBoundedOutput(
      command.executable,
      relayDirectory === undefined
        ? command.args
        : [...command.args, relayDirectory],
      {
        env: environment,
        limit: PACKAGE_MANAGER_OUTPUT_BYTES,
        timeoutMs: PACKAGE_MANAGER_COMPLETION_MS,
        ...(command.relayTerminal === true
          ? { session: "inherit" as const, relayTerminal: true }
          : {}),
      },
    );
  } finally {
    if (relayDirectory !== undefined) {
      try {
        await rm(relayDirectory, { recursive: true, force: true });
      } catch (cause: unknown) {
        relayDirectoryFailure = {
          path: relayDirectory,
          reason: errorMessage(cause),
        };
      }
    }
  }
  const unconfirmedWrappedStop =
    command.completionBounded &&
    output.stopped === undefined &&
    (output.exitCode === 124 ||
      output.exitCode === "SIGKILL" ||
      output.exitCode === 137);
  const archiveHold: PackageArchiveHold = holdSpread({
    ...(output.unfinishedTransaction === undefined
      ? {}
      : { unfinishedTransaction: output.unfinishedTransaction }),
    ...(output.unfinishedDescendants === undefined ||
    output.unfinishedDescendants.length === 0
      ? {}
      : { unfinishedDescendants: output.unfinishedDescendants }),
    ...(output.censusIncomplete === true || unconfirmedWrappedStop
      ? { censusIncomplete: true as const }
      : {}),
    ...(output.terminalClose === undefined
      ? {}
      : { terminalCloses: [output.terminalClose] }),
    ...(relayDirectoryFailure === undefined
      ? {}
      : { directoryCleanups: [relayDirectoryFailure] }),
  });
  if (output.exitCode === 0) return { status: "installed", ...archiveHold };
  const windowElapsed =
    output.stopped === "timeout" ||
    (command.completionBounded && output.exitCode === 124);
  const ownStatus =
    typeof output.exitCode === "number" &&
    !(command.completionBounded && output.exitCode === 124);
  const stopConfirmed =
    output.stopped === "timeout"
      ? output.signalDelivered === true
      : command.privilegedStop;
  const stopUndelivered = windowElapsed && !stopConfirmed;
  const failure: LinuxPackageInstallFailure = {
    command: formatCommandForDisplay(command),
    exitCode: output.exitCode,
    stdout: output.stdout,
    stderr: output.stderr,
    outputTruncated: output.outputTruncated,
    ...(windowElapsed
      ? {
          completionWindow: {
            timeoutMs: PACKAGE_MANAGER_COMPLETION_MS,
            signalDelivered: stopConfirmed,
          },
        }
      : {}),
    ...processHold(archiveHold),
  };
  if (windowElapsed && isAborted(signal) && !ownStatus && !stopUndelivered)
    return {
      status: "cancelled",
      cause: signal.reason,
      failure,
      ...archiveHold,
    };
  return { status: "failed", failure, ...archiveHold };
};

const processHold = ({
  terminalCloses: _terminalCloses,
  directoryCleanups: _directoryCleanups,
  ...process
}: PackageArchiveHold): PackageArchiveHold => process;

const formatCommandForDisplay = (command: PackageCommand): string =>
  [command.executable, ...command.args]
    .map((part) =>
      /^[A-Za-z0-9_./:@%+=,-]+$/u.test(part) ? part : JSON.stringify(part),
    )
    .join(" ");

const linuxPackageManagerCommands = (
  family: LinuxPackageFamily,
  archive: string,
  isRoot: boolean,
  interactive: boolean,
): readonly PackageCommand[] => {
  const runtimeDependencies =
    family === "deb"
      ? ["xvfb", "xauth", "python3", "libx11-6", "libxtst6"]
      : family === "rpm"
        ? [
            "xorg-x11-server-Xvfb",
            "xorg-x11-xauth",
            "python3",
            "libX11",
            "libXtst",
          ]
        : ["xorg-server-xvfb", "xorg-xauth", "python", "libx11", "libxtst"];
  const commands =
    family === "deb"
      ? [
          ["apt-get", "install", "-y", "--no-upgrade", ...runtimeDependencies],
          ["apt-get", "install", "-y", archive],
        ]
      : family === "rpm"
        ? [["dnf", "install", "-y", archive, ...runtimeDependencies]]
        : [
            ["pacman", "-S", "--needed", "--noconfirm", ...runtimeDependencies],
            ["pacman", "-U", "--noconfirm", archive],
          ];
  return commands.map((command) => {
    const executable = command[0];
    if (executable === undefined) throw new Error("package command is empty");
    return withPackagePrivilege(
      executable,
      command.slice(1),
      isRoot,
      interactive,
    );
  });
};

const packageFamilyFor = (
  id: string,
  idLike: string | undefined,
): LinuxPackageFamily | undefined => {
  const identities = new Set([
    id,
    ...(idLike?.toLowerCase().split(/\s+/u) ?? []),
  ]);
  if (identities.has("ubuntu") || identities.has("debian")) return "deb";
  if (identities.has("fedora") || identities.has("rhel")) return "rpm";
  if (identities.has("arch")) return "arch";
  return undefined;
};

const versionAtLeast = (
  version: string | undefined,
  minimum: number,
): boolean => version !== undefined && Number.parseInt(version, 10) >= minimum;
