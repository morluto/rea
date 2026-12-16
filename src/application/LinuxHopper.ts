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

/** Package-manager output retained per stream without stopping the command. */
const PACKAGE_MANAGER_OUTPUT_BYTES = 64 * 1024;
/**
 * Stop a package transaction that is still running after 15 minutes.
 * Hopper downloads use the same bound. A missing polkit agent or a held
 * dpkg lock must not wait without a bound. GNU timeout sends KILL after the
 * same grace. A non-root install runs that timeout on a pseudo-terminal, so
 * pkexec can open a controlling terminal without joining the caller's
 * foreground process group. Ctrl+C then cancels the wait and does not signal
 * the transaction. pkexec's program stays the package manager, so polkit
 * still authorizes that path rather than timeout.
 */
const PACKAGE_MANAGER_COMPLETION_MS = 15 * 60_000;
const PACKAGE_STOP_GRACE_SECONDS = 5;
/**
 * The only host architecture the published Linux packages declare: `dpkg-deb`
 * reports `Architecture: amd64`, the RPM lead is `x86_64`, and `.PKGINFO` has
 * `arch = x86_64`.
 */
const SUPPORTED_RELEASE_ARCHITECTURE: NodeJS.Architecture = "x64";

/** Hosts the automated Linux Hopper installer supports, for remediation text. */
export const LINUX_HOPPER_SETUP_HOSTS =
  "an x86_64 host running Ubuntu 24.04+, Fedora 41+, Nobara 44+, Arch Linux, CachyOS, or Omarchy";

/** Whether `rea setup` can install Hopper on this host at all, per platform. */
export type HopperSetupSupport =
  | { readonly supported: true }
  | {
      readonly supported: "unknown";
      /** What setup must still verify before it can install. */
      readonly check: "release-minimum-macos";
    }
  | { readonly supported: false; readonly remediation: string };

/**
 * Decide automated Hopper installation once from host facts, so setup
 * planning and doctor advice agree. An unknown or unparseable macOS version
 * and an unidentified Linux distribution are not eligible; the macOS advice
 * then reports that its version is unknown instead of naming a version floor
 * the host may already meet. macOS 12 is REA's own floor; the selected Hopper
 * release's minimum is unknown until the installer reads it.
 */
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

/**
 * Name the detected Linux host, then the hosts that can install Hopper.
 * An unreadable distribution stays an explicit unknown rather than looking
 * like a supported host that failed later.
 */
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

/** Package mutations disclosed before a Linux Hopper installation. */
export interface LinuxHopperInstallDisclosure {
  readonly networkOrigins: readonly string[];
  readonly integrity: string;
  readonly commands: readonly string[];
}

/** Describe the release and package-manager commands without downloading or writing. */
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
  /** Architecture used to decide whether the pinned Hopper package applies. */
  readonly architecture?: NodeJS.Architecture;
}

/**
 * Parsed Linux distribution information used for package selection.
 *
 * `hopperSetupSupported` is the automated Hopper installer's tested list,
 * restricted to hosts whose architecture matches the pinned package. It is
 * narrower than the hosts where REA itself runs, which {@link supportsReaHost}
 * answers from the package family.
 */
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

/**
 * Whether REA's analysis providers run on this distribution. A recognized
 * package family means a glibc host with a known package layout, which is what
 * the providers need; downloading and installing the official Hopper package
 * additionally requires a distribution on its tested list.
 */
export const supportsReaHost = (
  distribution: LinuxDistribution | undefined,
): boolean => distribution?.packageFamily !== undefined;

/** One failed package-manager command, with the output that explains it. */
export interface LinuxPackageInstallFailure {
  /** The executed executable and arguments, joined for display. */
  readonly command: string;
  readonly exitCode: string | number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Whether the command produced more output than was retained. */
  readonly outputTruncated: boolean;
  /**
   * Present when the completion window ended the transaction. `signalDelivered`
   * is false when the privileged process could not be signalled and may still
   * be running.
   */
  readonly completionWindow?: {
    readonly timeoutMs: number;
    readonly signalDelivered: boolean;
  };
  /**
   * The leader that was still this process when the stop was not delivered.
   * Present only for that undelivered stop.
   */
  readonly unfinishedTransaction?: BoundedStopTransaction;
  /**
   * Processes other than the leader that may still read the staged archive.
   * Present when a pipe stayed open after the leader exited, or when a stop
   * left a recorded worker running.
   */
  readonly unfinishedDescendants?: readonly BoundedStopTransaction[];
  /**
   * True when that stop could not see every process that might still read
   * the staged archive.
   */
  readonly censusIncomplete?: true;
}

/** Processes that may still read the staged archive after the package command. */
interface PackageArchiveHold {
  readonly unfinishedTransaction?: BoundedStopTransaction;
  readonly unfinishedDescendants?: readonly BoundedStopTransaction[];
  readonly censusIncomplete?: true;
  /** Caller terminals whose close failed. Each handle stays owned. */
  readonly terminalCloses?: readonly BoundedTerminalClose[];
}

/** Whether the package-manager step installed the verified package. */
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
      /** Present when the completion window had already ended that transaction. */
      readonly failure?: LinuxPackageInstallFailure;
    } & PackageArchiveHold)
  | ({
      readonly status: "runtime_unavailable";
      readonly failure: LinuxHopperPythonError;
    } & PackageArchiveHold);

/** External effects required to install the official Linux package. */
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

/** Structured outcome for every expected Linux installation failure. */
export type LinuxHopperInstallResult =
  | ({ readonly status: "installed"; readonly launcherPath: string } & {
      readonly cleanupFailure?: LinuxHopperTemporaryCleanupFailure;
      readonly terminalCloses?: readonly BoundedTerminalClose[];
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
      /**
       * The failing package-manager command and its output. Present only when
       * the package-manager step itself failed, so setup can report what the
       * package manager said instead of assuming an authorization problem.
       */
      readonly packageFailure?: LinuxPackageInstallFailure;
      /** Publisher-owned failure, retained for the public setup diagnostic. */
      readonly verificationFailure?: HopperReleaseError;
      /** System-interpreter inspection, kept separate from package-manager output. */
      readonly pythonRuntimeFailure?: LinuxHopperPythonError;
      /** The operation that threw, retained separately from its outcome class. */
      readonly operationFailure?: LinuxHopperOperationFailure;
      /** The vendor request (feed, package or key) whose transport failure stopped setup. */
      readonly download?: HopperRequestFailure;
      /** Original caller cancellation, without flattening its value into text. */
      readonly cancellationReason?: unknown;
      /**
       * Host classification that refused automated setup. Absent when
       * os-release could not be read.
       */
      readonly distribution?: LinuxDistribution;
    } & {
      readonly cleanupFailure?: LinuxHopperTemporaryCleanupFailure;
      readonly terminalCloses?: readonly BoundedTerminalClose[];
    });

/** Failed removal of an owned temporary install directory. */
export interface LinuxHopperTemporaryCleanupFailure {
  readonly path: string;
  readonly reason: string;
  /**
   * `transaction-exit` means a package command may still read this directory.
   * Cleanup removes it once every recorded process has exited and the census
   * was complete. An incomplete census keeps the directory. Without a recorded
   * process, cleanup keeps the directory.
   */
  readonly retainUntil?: "transaction-exit";
  /** The leader recorded for a `transaction-exit` hold. */
  readonly transaction?: BoundedStopTransaction;
  /** Descendants that can still read the directory after the leader exits. */
  readonly descendants?: readonly BoundedStopTransaction[];
  /**
   * The stop could not see every process that might still read this directory.
   * A recorded leader's exit does not release the directory.
   */
  readonly censusIncomplete?: true;
}

/** Own failed temporary cleanup until a later retry succeeds. */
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

/** Own caller terminals whose close failed until a later close succeeds. */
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

/** Keep failed terminal closes on the setup cleanup owner. */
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

/**
 * Parse an os-release document without executing its shell syntax, and
 * classify automated Hopper setup for the host architecture.
 */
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

/** Read and classify the current Linux distribution on a host architecture. */
export const readLinuxDistribution = async (
  architecture: NodeJS.Architecture,
): Promise<LinuxDistribution | undefined> => {
  try {
    return parseLinuxDistribution(
      await readFile("/etc/os-release", "utf8"),
      architecture,
    );
  } catch (cause: unknown) {
    // best-effort cleanup: optional host probing; unknown distribution means unsupported.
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
  if (terminalCloses === undefined || terminalCloses.length === 0)
    return result;
  return { ...result, terminalCloses };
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
});

/**
 * Keep the staged archive while a recorded process can still read it, or
 * while the census could not see every process. Delivery of the completion
 * window does not drop a hold this failure still reports. A hold from an
 * earlier command stays. An empty hold does not need the directory.
 */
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

/** Download, verify, install, and read back the official Hopper Linux package. */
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
      // Linux package paths stay POSIX even when this host is exercised from
      // a non-Linux test process.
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

/**
 * Compose package-manager and linker checks from the selected caller
 * environment. The distribution comes from the caller's host-fact owner, so
 * installation follows the same architecture classification as the plan.
 */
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
    // Only the package family is read here; it does not depend on the
    // architecture that gates automated setup.
    async () =>
      (await readLinuxDistribution(HOST_PLATFORM.architecture))?.packageFamily,
  );

/** Read-only authentication; persistent package retention belongs to approved setup. */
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

/** The Linux launcher authentication production composition gives the Hopper provider. */
export const LINUX_HOPPER_LAUNCHER_VERIFICATION: LinuxHopperLauncherVerification =
  {
    inspect: inspectLinuxHopperLauncher,
    retryCleanup: retryLinuxHopperPublisherCleanup,
  };

/** The publisher retains a failed close before throwing; retry every retained owner. */
const closePublisherAndRetainedScopes = async (
  publisher: LinuxHopperPublisher,
): Promise<void> => {
  try {
    await publisher.close();
  } catch {
    // The following producer-owned drain includes this scope and earlier ones.
    // Its result reports the resources still unresolved after every attempt.
  }
  await retryLinuxHopperPublisherCleanup();
};

/** Interpret ldd output conservatively so a present but broken launcher is unhealthy. */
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
  };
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
    // The completion window is the only stop. Caller cancellation does not
    // signal a running transaction, because interrupting dpkg can leave
    // configured state partial. A hold from an earlier command stays when
    // this command fails or the caller has aborted.
    const result = await runPackageManagerCommand(command, environment, signal);
    if (result.status !== "installed") return withPriorHold(result, hold);
    hold = mergeArchiveHold(hold, result);
  }
  if (isAborted(signal)) return withPriorHold(cancelled(), hold);
  if (family !== "deb") return installedPackage(hold);

  // Ubuntu splits the executable/stdlib from the embedding library. Resolve
  // the installed distribution interpreter only after python3 is configured.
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
  const libraryPath = python.value.library.path;
  // Only the standard Ubuntu shared ABI/layout establishes this APT mapping.
  // Preserve alternate prefixes/SONAMEs as unknown instead of guessing a package.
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
  const installed = await runPackageManagerCommand(
    debianPythonLibraryCommand(packageName, isRoot, interactive),
    environment,
    signal,
  );
  if (installed.status !== "installed") return withPriorHold(installed, hold);
  hold = mergeArchiveHold(hold, installed);
  if (isAborted(signal)) return withPriorHold(cancelled(), hold);
  // A successful APT exit is not proof that the selected runtime can load.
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

/** Retain the publisher's error and any vendor request facts it observed. */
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
  /** True when GNU timeout owns the deadline, including after this process exits. */
  readonly completionBounded: boolean;
  /**
   * True when timeout runs as root and can signal the package manager.
   * A non-root command runs timeout as the user. After pkexec, the package
   * manager is root, and timeout cannot signal it. Status 124 does not
   * confirm that stop.
   */
  readonly privilegedStop: boolean;
  /**
   * Copy the command's output to the caller's terminal as it arrives, and
   * read that terminal for the pseudo-terminal session.
   */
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

/**
 * script sets a terminal stdin to raw mode and copies a typed Ctrl+C into
 * the package session. It also turns a SIGINT delivered to itself into
 * SIGTERM for that session. This shell feeds script from a pipe and runs
 * it in its own session. The parent process turns echo off and restores it,
 * including after this shell is killed: a trapped signal does not run until
 * setsid returns, and the grace kill can arrive first. Arguments passed as
 * $1 are single-quoted and are not evaluated as shell syntax.
 */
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
  '  if [ "${dir_owned-}" = yes ] && [ -n "${dir-}" ]; then rm -rf "$dir"; fi',
  "}",
  "finish() { cleanup; exit 143; }",
  "trap cleanup EXIT",
  "trap finish TERM HUP",
  "status=0",
  'if [ -n "${2-}" ]; then',
  "  dir=$2",
  '  mkdir -p "$dir" || status=125',
  "else",
  "  dir=$(mktemp -d) || status=125",
  '  if [ "$status" -eq 0 ]; then dir_owned=yes; fi',
  "fi",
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

/**
 * Run the bounded package command on a pseudo-terminal. The outer shell
 * ignores SIGINT and does not give `script` the caller terminal as stdin.
 */
const terminalAuthorizedCommand = (
  executable: string,
  args: readonly string[],
): PackageCommand => {
  // --foreground keeps pkexec in the pseudo-terminal's foreground group so
  // the password prompt can read that terminal. script is in another
  // session, so the caller's Ctrl+C is not delivered to it.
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

/**
 * Open the caller terminal once. A failed close stays with the handle so
 * setup can retry it. Absence is only a failure to open.
 */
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
  // Without a caller terminal, pkexec can still use a desktop agent or an
  // existing grant. The script wrapper would fail before that authorization.
  if (!interactive) return unprivilegedPackageCommand(executable, args);
  // pkexec authorizes the package manager, not timeout. Its text agent opens
  // the controlling terminal of its own session. That session is a
  // pseudo-terminal fed from a pipe, so a typed Ctrl+C is not delivered to
  // the install.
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

const runPackageManagerCommand = async (
  command: PackageCommand,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
): Promise<
  | LinuxPackageCommandOutcome
  | Extract<LinuxPackageInstallOutcome, { status: "cancelled" }>
> => {
  if (isAborted(signal)) return { status: "cancelled", cause: signal.reason };
  const output = await execFileBoundedOutput(command.executable, command.args, {
    env: environment,
    limit: PACKAGE_MANAGER_OUTPUT_BYTES,
    timeoutMs: PACKAGE_MANAGER_COMPLETION_MS,
    // The helper reads the caller's terminal itself. A new session would
    // leave it unable to take the password, and Ctrl+C would no longer
    // reach the caller's foreground group.
    ...(command.relayTerminal === true
      ? { session: "inherit" as const, relayTerminal: true }
      : {}),
  });
  // A transaction that exits 0 finished. A timeout that races that exit
  // does not replace the successful result. A descendant or an incomplete
  // census still keeps the staged archive.
  // GNU timeout can report 124 when its immediate child exits with workers
  // still running. SIGKILL or 137 can mean the wrapper itself was stopped.
  // Without our own stop observation the archive may still be in use.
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
  });
  if (output.exitCode === 0) return { status: "installed", ...archiveHold };
  const windowElapsed =
    output.stopped === "timeout" ||
    (command.completionBounded && output.exitCode === 124);
  // A transaction that already produced its own exit status keeps that
  // failure. Caller cancellation replaces only a process the window ended.
  const ownStatus =
    typeof output.exitCode === "number" &&
    !(command.completionBounded && output.exitCode === 124);
  // An explicit miss means the privileged process may still be running.
  // Omission is not that miss: the caller can still cancel.
  // An unprivileged timeout can exit 124 after signalling pkexec while the
  // root package manager keeps running. That status does not confirm a stop.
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
  ...process
}: PackageArchiveHold): PackageArchiveHold => process;

/** Preserve argument boundaries in a command shown to the user. */
const formatCommandForDisplay = (command: PackageCommand): string =>
  [command.executable, ...command.args]
    .map((part) =>
      /^[A-Za-z0-9_./:@%+=,-]+$/u.test(part) ? part : JSON.stringify(part),
    )
    .join(" ");

/** Select the native package manager and authorization boundary without shell evaluation. */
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
          // apt-get install upgrades listed packages that are already
          // installed, so dependencies are not named as upgrade targets.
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
