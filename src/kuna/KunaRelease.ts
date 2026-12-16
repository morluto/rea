import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";

/** Kuna release whose CLI and project layout REA verified; others report as unverified. */
export const KUNA_VERIFIED_VERSION = "1.1000";

/** Scope of the version comparison, shared by session output and verification. */
export const KUNA_RELEASE_VERIFICATION_EXPLANATION =
  "At selection, REA compared the reported version with its baseline, checked on macOS arm64. This does not authenticate or recheck the executable or guarantee support or results on this host.";

/** Optional selection guidance; the current unverified release remains usable. */
export const KUNA_UNVERIFIED_VERSION_REMEDIATION = `To use the verified release, select Kuna ${KUNA_VERIFIED_VERSION} by setting REA_KUNA_COMMAND to its absolute executable path in the environment that starts REA, then restart REA. You may continue with the selected unverified release.`;

/** Stable provider ID shared by readiness, doctor and Evidence. */
export const KUNA_PROVIDER_ID = "kuna";

/** Remediation when `REA_KUNA_COMMAND` is missing or not an absolute path. */
export const KUNA_COMMAND_REMEDIATION = `Set REA_KUNA_COMMAND to the absolute path of a caller-supplied kuna executable (verified with ${KUNA_VERIFIED_VERSION}). REA does not download, install or update Kuna.`;

/** Remediation when no Kuna is selected: what Kuna is, then how to select one. */
export const KUNA_NOT_CONFIGURED_REMEDIATION = toolSetupRemediation(
  "kuna",
  KUNA_COMMAND_REMEDIATION,
);

/** Remediation when the host cannot supervise a Kuna process tree. */
export const KUNA_UNSUPPORTED_HOST_REMEDIATION =
  "Use Linux or macOS for the Kuna provider, or run REA and Kuna inside WSL2 on Windows. Native Windows process-tree ownership for Kuna is not verified.";

/** Remediation when `kuna --version` cannot establish the installed release. */
export const KUNA_VERSION_PROBE_REMEDIATION =
  "Run the selected executable with --version: it must exit promptly and print `kuna <major>.<minor>`.";
