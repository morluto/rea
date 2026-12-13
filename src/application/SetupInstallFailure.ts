import { HOPPER_PUBLISHER } from "../domain/hopperPublisher.js";
import {
  describeHopperRequestFailure,
  hopperRequestRecovery,
  type HopperRequestFailure,
} from "./HopperDownload.js";
import { HOPPER_LINUX_PRIMARY_FINGERPRINT } from "./HopperReleaseFeed.js";
import {
  unsupportedLinuxHopperSetupRemediation,
  type LinuxDistribution,
  type LinuxPackageInstallFailure,
} from "./LinuxHopper.js";

export type SetupFailureCode =
  | "unsupported_host"
  | "incompatible_host_version"
  | "download_failed"
  | "integrity_mismatch"
  | "authorization_or_package_manager_failed"
  | "launcher_missing"
  | "runtime_dependency_unavailable"
  | "unsupported_hopper_build"
  | "setup_cancelled"
  | "destination_exists"
  | "destination_inspection_failed"
  | "archive_write_failed"
  | "launcher_inspection_failed"
  | "mount_failed"
  | "bundle_invalid"
  | "publisher_verification_failed"
  | "copy_failed"
  | "skill_install_failed"
  | "cleanup_failed";

export type SetupHopperInstallResult =
  | {
      readonly status: "installed";
      readonly launcherPath: string;
      readonly cleanupFailure?: string;
      readonly warning?: string;
    }
  | {
      readonly status: "failed";
      readonly code: SetupFailureCode;
      readonly remediation: string;
      /** The vendor request whose observed transport failure produced `code`. */
      readonly download?: HopperRequestFailure;
    };

export type SetupHopperInstallFailure = Extract<
  SetupHopperInstallResult,
  { readonly status: "failed" }
>;

export type HopperInstallFailureReason =
  | "unsupported_host"
  | "incompatible_host_version"
  | "release_metadata"
  | "download"
  | "integrity"
  | "launcher_digest_mismatch"
  | "authorization_or_package_manager"
  | "launcher_missing"
  | "runtime_dependencies"
  | "unsupported_hopper_build"
  | "cancelled"
  | "destination_exists"
  | "destination_inspection"
  | "archive_write"
  | "launcher_inspection"
  | "mount"
  | "bundle"
  | "publisher_verification_failed"
  | "verification_unavailable"
  | "cleanup_failed"
  | "copy";

const normalizePackageOutput = (output: string): string =>
  output
    .replace(/\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\([0-9A-Za-z]|[@-Z\\^_])/gu, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

export const setupInstallerDiagnostic = (
  value: string | undefined,
): string | undefined => {
  if (value === undefined) return undefined;
  const normalized = normalizePackageOutput(value);
  if (normalized === "") return undefined;
  return normalized.length <= 400
    ? normalized
    : `${normalized.slice(0, 397).trimEnd()}...`;
};

const packageOutputExcerpt = (
  failure: LinuxPackageInstallFailure,
  limit = 400,
): string => {
  const output = [failure.stderr, failure.stdout]
    .map(normalizePackageOutput)
    .filter((text) => text !== "")
    .join(" ");
  const suffix = failure.outputTruncated ? " (output truncated)" : "";
  const bodyLimit = limit - suffix.length;
  if (output.length <= bodyLimit) return `${output}${suffix}`;
  const half = Math.floor((bodyLimit - 3) / 2);
  const head = output
    .slice(0, half)
    .replace(/\s+\S*$/u, "")
    .trimEnd();
  const tail = output
    .slice(-half)
    .replace(/^\S*\s+/u, "")
    .trimStart();
  return `${head} … ${tail}${suffix}`;
};

const packageManagerRemediation = (
  failure: LinuxPackageInstallFailure | undefined,
): string => {
  if (failure === undefined)
    return "Allow the system package-manager operation or install the planned Hopper package and Linux runtime dependencies, then rerun rea setup.";
  const status =
    failure.exitCode === null ? "no exit status" : `exit ${failure.exitCode}`;
  const excerpt = packageOutputExcerpt(failure);
  const observed =
    excerpt === "" ? "no output was captured." : `its output: ${excerpt}`;
  return `${packageTransactionStateText(failure)}The system package-manager command failed (${failure.command}; ${status}); ${observed} Resolve the reported problem, grant the authorization the command needs, or install the planned Hopper package and Linux runtime dependencies manually, then rerun rea setup.`;
};

const cancelledPackageText = (failure: LinuxPackageInstallFailure): string => {
  const status =
    failure.exitCode === null ? "no exit status" : `exit ${failure.exitCode}`;
  const excerpt = packageOutputExcerpt(failure);
  const observed =
    excerpt === "" ? "no output was captured" : `its output: ${excerpt}`;
  return `${packageTransactionStateText(failure)}The package-manager command was ${failure.command} (${status}); ${observed}. `;
};

const packageTransactionStateText = (
  failure: LinuxPackageInstallFailure,
): string => {
  const recovery =
    "Inspect the package state and repair it before retrying so a second transaction does not overlap. ";
  const window = failure.completionWindow;
  const active =
    failure.censusIncomplete === true ||
    failure.unfinishedTransaction !== undefined ||
    (failure.unfinishedDescendants?.length ?? 0) > 0 ||
    window?.signalDelivered === false
      ? "The package-manager transaction may still be running. "
      : "";
  if (window === undefined) return active === "" ? "" : active + recovery;
  const minutes = window.timeoutMs / 60_000;
  const bound = Number.isInteger(minutes)
    ? `${minutes} minutes`
    : `${window.timeoutMs} ms`;
  const outcome = window.signalDelivered
    ? `A stop signal was sent when the completion window of ${bound} elapsed.`
    : `The completion window of ${bound} elapsed. REA could not confirm delivery of a stop signal.`;
  return `${outcome} ${active}${recovery}`;
};

/**
 * Map provider installer failures to stable setup codes and safe recovery. A
 * failed vendor request replaces the stage's generic advice with its observed
 * URL and outcome, and stays structured for programmatic callers.
 */
export const setupInstallFailure = (
  reason: HopperInstallFailureReason,
  context: {
    readonly packageFailure?: LinuxPackageInstallFailure | undefined;
    readonly platform?: NodeJS.Platform;
    readonly download?: HopperRequestFailure | undefined;
    readonly distribution?: LinuxDistribution | undefined;
  } = {},
): SetupHopperInstallFailure => {
  const {
    packageFailure,
    platform = "darwin",
    download,
    distribution,
  } = context;
  const failed = (
    code: SetupFailureCode,
    remediation: string,
  ): SetupHopperInstallFailure => {
    const result = { status: "failed", code, remediation } as const;
    if (download === undefined) return result;
    return {
      ...result,
      remediation: `${describeHopperRequestFailure(download)} ${hopperRequestRecovery(download)}`,
      download,
    };
  };

  switch (reason) {
    case "unsupported_host":
      return failed(
        "unsupported_host",
        platform === "linux"
          ? unsupportedLinuxHopperSetupRemediation(distribution)
          : "Use a supported host, then rerun rea setup.",
      );
    case "incompatible_host_version":
      return failed(
        "incompatible_host_version",
        "The current Hopper release requires a newer macOS version than this Mac runs, so REA did not install it. Update macOS to at least the version the installer detail names, or install a Hopper release that supports this macOS version yourself and set HOPPER_LAUNCHER_PATH to its launcher, then rerun rea setup.",
      );
    case "integrity":
      return failed(
        "integrity_mismatch",
        "The Hopper download failed integrity verification. Retry setup; if it repeats, update REA before installing.",
      );
    case "launcher_digest_mismatch":
      return failed(
        "integrity_mismatch",
        "The package signature verified, so the download is authentic, but the vendor release feed describes a different launcher build, so REA cannot identify this Hopper build and did not install it. Retrying setup or updating REA does not change the feed; report the mismatch to the Hopper vendor and rerun setup after the feed is corrected.",
      );
    case "authorization_or_package_manager":
      return failed(
        "authorization_or_package_manager_failed",
        packageManagerRemediation(packageFailure),
      );
    case "launcher_missing":
      return failed(
        "launcher_missing",
        "The package operation completed but Hopper is not runnable. Run rea doctor and repair the reported launcher issue.",
      );
    case "runtime_dependencies":
      return failed(
        "runtime_dependency_unavailable",
        "Hopper's required runtime could not be verified. Inspect rea doctor --provider hopper; on a supported system use rea setup --install-hopper to repair its dependencies.",
      );
    case "unsupported_hopper_build":
      return failed(
        "unsupported_hopper_build",
        "The installed Hopper launcher does not match the authenticated vendor package. Check HOPPER_LAUNCHER_PATH and reinstall the official Hopper demo through rea setup.",
      );
    case "cancelled": {
      const packageText =
        packageFailure === undefined
          ? ""
          : cancelledPackageText(packageFailure);
      const result = failed(
        "setup_cancelled",
        `${packageText}Setup was cancelled. Run rea doctor to inspect the current state before retrying.`,
      );
      if (packageText !== "" && download !== undefined)
        return {
          ...result,
          remediation: `${packageText}${result.remediation}`,
        };
      return result;
    }
    case "destination_inspection":
      return failed(
        "destination_inspection_failed",
        "REA could not inspect the Hopper installation destination. Check access to the reported path before retrying; an existing installation has not been established.",
      );
    case "archive_write":
      return failed(
        "archive_write_failed",
        "The Hopper download completed, but REA could not stage its local archive. Check the reported path, permissions and free space, then retry setup.",
      );
    case "launcher_inspection":
      return failed(
        "launcher_inspection_failed",
        "REA could not verify the installed Hopper launcher. Repair the reported inspection failure before retrying; launcher absence has not been established.",
      );
    case "destination_exists":
      return failed(
        "destination_exists",
        "The Hopper installation destination already exists and was not replaced. Reuse the existing installation or move it aside, then rerun rea setup.",
      );
    case "mount":
      return failed(
        "mount_failed",
        "The verified Hopper disk image could not be mounted. Eject any stale Hopper image, check local disk access, then rerun rea setup.",
      );
    case "bundle":
      return failed(
        "bundle_invalid",
        "The mounted package did not contain the expected Hopper application bundle. Retry setup; if it repeats, update REA before installing.",
      );
    case "publisher_verification_failed":
      return failed(
        "publisher_verification_failed",
        platform === "linux"
          ? `The Hopper package signature did not verify under the pinned primary PGP fingerprint ${HOPPER_LINUX_PRIMARY_FINGERPRINT}; the package manager was not run. Download the official package and retry setup.`
          : `The mounted Hopper application is not signed by the publisher REA pins (${HOPPER_PUBLISHER.bundleIdentifier}, Apple team ${HOPPER_PUBLISHER.teamIdentifier}); nothing was copied or launched. Install Hopper yourself and set HOPPER_LAUNCHER_PATH to its launcher, then rerun rea setup.`,
      );
    case "verification_unavailable":
      return failed(
        "publisher_verification_failed",
        "REA could not authenticate or retain the signed Hopper package. Check vendor access, native package inspection tools and caller-owned cache permissions, then retry setup.",
      );
    case "cleanup_failed":
      return failed(
        "cleanup_failed",
        "Hopper publisher verification retained temporary cleanup ownership. Retry cleanup before running setup again.",
      );
    case "copy":
      return failed(
        "copy_failed",
        "The verified Hopper application could not be copied to the installation destination. Check destination permissions and free space, then rerun rea setup.",
      );
    default:
      return failed(
        "download_failed",
        "REA could not download or unpack the official Hopper package. Check network and filesystem access, then retry setup.",
      );
  }
};
