import { posix, win32 } from "node:path";
import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";
import { processOwnershipAdmissionRecovery } from "../process/ProcessOwnershipObservation.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { ProviderRejectionCode } from "../domain/providerSelection.js";
import type { Result } from "../domain/result.js";
import type { GhidraExecutableHeaderProbe } from "./GhidraExecutableHeader.js";
import {
  ghidraJavaMajorAccepted,
  ghidraJavaRangeLabel,
  type GhidraApplicationProperties,
  type GhidraJavaRequirement,
} from "./GhidraInstallationPolicy.js";
import type {
  GhidraJavaObservation,
  GhidraJavaProbeFailure,
} from "./GhidraJavaProbe.js";
import {
  ghidraJavaRuntimeSupported,
  type GhidraJavaSelectionHost,
} from "./GhidraJavaSelection.js";
import {
  assessNativeDecompiler,
  jvmOsArchNativeDirectory,
  jvmOsNameMatchesPlatform,
  NATIVE_PLATFORMS,
  nativeDecompilerBuildHint,
} from "./GhidraNativePlatform.js";
import {
  ghidraReleaseAccepted,
  ghidraReleaseCompatibility,
  ghidraReleaseLine,
  ghidraVersionDetail,
  SUPPORTED_GHIDRA_JAVA_MAJOR,
  SUPPORTED_GHIDRA_VERSION,
} from "./GhidraReleasePolicy.js";

export type GhidraInstallationCheck =
  | {
      readonly status: "passed";
      readonly name: GhidraInstallationCheckName;
      readonly detail: string;
    }
  | {
      readonly status: "failed";
      readonly name: GhidraInstallationCheckName;
      readonly code: ProviderRejectionCode;
      readonly detail: string;
      readonly remediation: string;
    };

export type GhidraInstallationCheckName =
  | "configuration"
  | "platform"
  | "architecture"
  | "installation"
  | "version"
  | "headless"
  | "native_decompiler"
  | "java";

export interface GhidraInstallationCoordinates {
  readonly installDir: string | null;
  readonly applicationPropertiesPath: string | null;
  readonly analyzeHeadlessPath: string | null;
  readonly nativeDecompilerPath: string | null;
  readonly nativeDecompilerHeader: Result<
    GhidraExecutableHeaderProbe | undefined,
    AnalysisError
  >;
  readonly properties: GhidraApplicationProperties | undefined;
  readonly javaRequirement: GhidraJavaRequirement;
  readonly javaDiscoveryFailures?: readonly {
    readonly command: string;
    readonly failure: GhidraJavaProbeFailure;
  }[];
  readonly javaCommand: string;
  readonly java: GhidraJavaObservation | undefined;
  readonly javaProbeFailure: GhidraJavaProbeFailure | undefined;
}

export interface GhidraInstallationCheckContext {
  readonly coordinates: GhidraInstallationCoordinates;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly javaHome: string | undefined;
  readonly host: Pick<GhidraJavaSelectionHost, "executable">;
}

export const firstInstallationFailure = (
  checks: readonly GhidraInstallationCheck[],
  installDir: string | null,
) => {
  const failures = checks.filter((check) => check.status === "failed");
  return installDir === null
    ? (failures.find((check) => check.code === "unsupported_host") ??
        failures[0])
    : failures[0];
};

export const installationChecks = ({
  coordinates,
  platform,
  architecture,
  javaHome,
  host,
}: GhidraInstallationCheckContext): readonly GhidraInstallationCheck[] => [
  configurationCheck(coordinates.installDir, javaHome, platform),
  installationCheck({
    name: "platform",
    passed: NATIVE_PLATFORMS[platform] !== undefined,
    code: "unsupported_host",
    detail: platform,
    remediation:
      "Use Linux or macOS x64/arm64, or Windows x64 with matching native Ghidra tools.",
  }),
  installationCheck({
    name: "architecture",
    passed: NATIVE_PLATFORMS[platform]?.[architecture] !== undefined,
    code: "unsupported_host",
    detail: architecture,
    remediation: "Use x64/arm64 on Linux or macOS, or x64 on Windows.",
  }),
  installationCheck({
    name: "installation",
    passed: coordinates.properties !== undefined,
    code: "executable_missing",
    detail:
      coordinates.applicationPropertiesPath ??
      "Ghidra application properties unavailable",
    remediation:
      "Point GHIDRA_INSTALL_DIR at the root of an extracted official Ghidra release.",
  }),
  versionCheck(coordinates.properties),
  installationCheck({
    name: "headless",
    passed:
      coordinates.analyzeHeadlessPath !== null &&
      host.executable(coordinates.analyzeHeadlessPath),
    code: "executable_missing",
    detail: coordinates.analyzeHeadlessPath ?? "analyzeHeadless unavailable",
    remediation:
      "Restore support/analyzeHeadless or support/analyzeHeadless.bat from the official Ghidra release.",
  }),
  nativeDecompilerCheck({ coordinates, platform, architecture }),
  javaCheck(
    coordinates.java,
    coordinates.javaCommand,
    javaHome,
    coordinates.javaRequirement,
    platform,
    coordinates.javaProbeFailure,
  ),
];

/**
 * REA's configuration parser, and so the MCP server and analysis, accept only
 * absolute paths; a relative one that happens to resolve here must not pass.
 */
const configurationCheck = (
  installDir: string | null,
  javaHome: string | undefined,
  platform: NodeJS.Platform,
): GhidraInstallationCheck => {
  const { isAbsolute } = platform === "win32" ? win32 : posix;
  const relative = [
    ...(installDir !== null && !isAbsolute(installDir)
      ? ["GHIDRA_INSTALL_DIR"]
      : []),
    ...(javaHome !== undefined && !isAbsolute(javaHome) ? ["JAVA_HOME"] : []),
  ];
  if (installDir === null || relative.length === 0)
    return installationCheck({
      name: "configuration",
      passed: installDir !== null,
      code: "not_configured",
      detail: installDir ?? "GHIDRA_INSTALL_DIR is not set",
      remediation: toolSetupRemediation(
        "ghidra",
        `Install a 64-bit JDK ${String(SUPPORTED_GHIDRA_JAVA_MAJOR)} or newer and extract a Ghidra ${ghidraReleaseLine()} release, then set GHIDRA_INSTALL_DIR to that release directory.`,
      ),
    });
  const settings = relative.join(" and ");
  return installationCheck({
    name: "configuration",
    passed: false,
    code: "not_configured",
    detail: `${settings} must be absolute`,
    remediation: `Set ${settings} to ${relative.length === 1 ? "an absolute path" : "absolute paths"}. REA's analysis and MCP server reject relative paths even when they resolve from the current directory.`,
  });
};

const installationCheck = (options: {
  readonly name: GhidraInstallationCheckName;
  readonly passed: boolean;
  readonly detail: string;
  readonly code: ProviderRejectionCode;
  readonly remediation: string;
}): GhidraInstallationCheck =>
  options.passed
    ? {
        status: "passed",
        name: options.name,
        detail: options.detail,
      }
    : {
        status: "failed",
        name: options.name,
        code: options.code,
        detail: options.detail,
        remediation: options.remediation,
      };

const nativeDecompilerCheck = ({
  coordinates,
  platform,
  architecture,
}: Pick<
  GhidraInstallationCheckContext,
  "coordinates" | "platform" | "architecture"
>): GhidraInstallationCheck => {
  const path = coordinates.nativeDecompilerPath;
  const compatibility =
    path === null
      ? undefined
      : !coordinates.nativeDecompilerHeader.ok
        ? {
            status: "unknown" as const,
            detail: `${path} header is unknown: ${coordinates.nativeDecompilerHeader.error.message}`,
          }
        : assessNativeDecompiler(
            path,
            platform,
            architecture,
            coordinates.nativeDecompilerHeader.value,
          );
  const osArch =
    coordinates.java?.osArch ??
    coordinates.javaProbeFailure?.properties?.osArch ??
    undefined;
  const osName =
    coordinates.java?.osName ??
    coordinates.javaProbeFailure?.properties?.osName ??
    undefined;
  const selectedDirectory = jvmOsArchNativeDirectory(platform, osArch);
  const validatedDirectory = NATIVE_PLATFORMS[platform]?.[architecture];
  if (coordinates.java !== undefined) {
    if (selectedDirectory === undefined)
      return installationCheck({
        name: "native_decompiler",
        passed: false,
        code: "executable_missing",
        detail:
          osArch === undefined
            ? "The Java probe did not report os.arch; the JVM-selected native decompiler directory is unknown and cannot be matched to the validated host directory"
            : `JVM reports unrecognized os.arch=${osArch}; its selected native decompiler directory is unknown and cannot be matched to the validated host directory`,
        remediation: `Point JAVA_HOME at a JDK whose reported architecture maps to the validated Ghidra decompiler (${validatedDirectory ?? "unsupported host"}). REA does not build or install native tools.`,
      });
    if (
      validatedDirectory !== undefined &&
      selectedDirectory !== validatedDirectory &&
      path !== null
    )
      return installationCheck({
        name: "native_decompiler",
        passed: false,
        code: "executable_missing",
        detail: `JVM reports os.arch=${osArch}, so Ghidra selects its native decompiler from os/${selectedDirectory}, but the validated decompiler targets ${validatedDirectory} (host ${platform}/${architecture})`,
        remediation: `Point JAVA_HOME at a JDK whose architecture matches the built decompiler (${validatedDirectory}). REA does not build or install native tools.`,
      });
    if (osName === undefined)
      return installationCheck({
        name: "native_decompiler",
        passed: false,
        code: "executable_missing",
        detail:
          "The Java probe did not report os.name; the JVM-selected native decompiler OS directory is unknown and cannot be matched to the validated host platform",
        remediation: `Point JAVA_HOME at a JDK whose reported operating system matches the host platform (${platform}). REA does not build or install native tools.`,
      });
    if (!jvmOsNameMatchesPlatform(platform, osName) && path !== null)
      return installationCheck({
        name: "native_decompiler",
        passed: false,
        code: "executable_missing",
        detail: `JVM reports os.name=${osName}, which does not match the validated host platform ${platform} (host ${platform}/${architecture})`,
        remediation: `Point JAVA_HOME at a JDK whose reported operating system matches the host platform (${platform}). REA does not build or install native tools.`,
      });
  }
  return installationCheck({
    name: "native_decompiler",
    passed: path !== null && compatibility?.status !== "incompatible",
    code: "executable_missing",
    detail:
      compatibility?.detail ??
      `Matching native decompiler for ${platform}/${architecture} was not found`,
    remediation:
      compatibility?.status === "incompatible"
        ? compatibility.remediation
        : `Provide an executable Ghidra/Features/Decompiler/os/${NATIVE_PLATFORMS[platform]?.[architecture] ?? "<platform>"}/${platform === "win32" ? "decompile.exe" : "decompile"}, or its build/os equivalent.${nativeDecompilerBuildHint(platform, architecture)} REA does not build or install native tools.`,
  });
};

const versionCheck = (
  properties: GhidraApplicationProperties | undefined,
): GhidraInstallationCheck => {
  const raw = properties?.providerVersion;
  const parseError = properties?.parseError;
  return installationCheck({
    name: "version",
    passed: parseError == null && ghidraReleaseAccepted(raw),
    code:
      parseError != null
        ? "version_unresolved"
        : ghidraReleaseCompatibility(raw).status === "unsupported"
          ? "unsupported_version"
          : "version_unresolved",
    detail:
      parseError == null
        ? ghidraVersionDetail(raw)
        : `application.properties could not be parsed: ${parseError}`,
    remediation: `Install a Ghidra ${ghidraReleaseLine()} release (verified with ${SUPPORTED_GHIDRA_VERSION}), or update REA for another Ghidra line.`,
  });
};

const javaCheck = (
  observation: GhidraJavaObservation | undefined,
  command: string,
  configuredHome: string | undefined,
  requirement: GhidraJavaRequirement,
  platform: NodeJS.Platform,
  failure: GhidraJavaProbeFailure | undefined,
): GhidraInstallationCheck => {
  const range = ghidraJavaRangeLabel(requirement);
  const supported =
    observation !== undefined &&
    ghidraJavaRuntimeSupported(observation, requirement);
  const bitness =
    observation === undefined
      ? undefined
      : observation.bits === null
        ? `bitness unknown${observation.unparsedBits === undefined ? "" : ` (sun.arch.data.model = ${JSON.stringify(observation.unparsedBits)})`}`
        : `${String(observation.bits)}-bit`;
  const knownMismatch =
    observation !== undefined &&
    (!ghidraJavaMajorAccepted(observation.major, requirement) ||
      (observation.bits !== null && observation.bits !== 64) ||
      observation.runtime !== "jdk");
  const detail =
    observation === undefined
      ? requirement.unresolved === null
        ? (failure?.detail ?? `${command}: Java probe was not attempted`)
        : `${failure?.detail ?? command}; ${requirement.unresolved}`
      : `${observation.version}; ${bitness}; ${observation.runtime === "jdk" ? "JDK" : "runtime only"}; ${observation.home}; accepted ${range}`;
  return installationCheck({
    name: "java",
    passed: supported,
    code:
      requirement.unresolved !== null
        ? "version_unresolved"
        : observation === undefined
          ? (failure?.code ?? "version_unresolved")
          : knownMismatch
            ? "unsupported_version"
            : "version_unresolved",
    detail,
    remediation:
      requirement.unresolved === null &&
      failure?.processObservationFailure !== undefined
        ? javaProcessObservationRemediation(
            failure.processObservationFailure,
            platform,
          )
        : requirement.unresolved === null && failure?.timeoutMs !== undefined
          ? javaTimeoutRemediation(command, failure.timeoutMs)
          : javaRemediation(requirement, configuredHome, range, platform),
  });
};

const javaProcessObservationRemediation = (
  failure: NonNullable<GhidraJavaProbeFailure["processObservationFailure"]>,
  platform: NodeJS.Platform,
): string =>
  `Host process ownership observation failed (${failure.admissionCode}${failure.systemCode === undefined ? "" : `, ${failure.systemCode}`}) before probing Java, so the selected JDK was not executed or verified. ${processOwnershipAdmissionRecovery(failure.admissionCode, platform, failure.systemCode)}`;

const javaTimeoutRemediation = (command: string, timeoutMs: number): string =>
  `Java did not answer within ${String(timeoutMs / 1000)} seconds, so REA could not check its version. This usually means the computer is busy, not that Java is wrong. Try again when it is less busy. If it keeps happening, check that this Java starts when run with -version: ${command}`;

const javaRemediation = (
  requirement: GhidraJavaRequirement,
  configuredHome: string | undefined,
  range: string,
  platform: NodeJS.Platform,
): string => {
  if (requirement.unresolved !== null)
    return `The Ghidra installation's Java bounds could not be read (${requirement.unresolved}), so no JDK can be selected yet. Point GHIDRA_INSTALL_DIR at the root of an extracted official Ghidra release, whose Ghidra/application.properties declares application.java.min, then run doctor again for the JDK range to install.`;
  return configuredHome === undefined
    ? `Select ${range} on PATH, or set JAVA_HOME to its installation root before starting REA.${platform === "darwin" ? " Homebrew OpenJDK can be keg-only: set JAVA_HOME to the selected formula's libexec/openjdk.jdk/Contents/Home (for example /opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home or /usr/local/opt/openjdk/libexec/openjdk.jdk/Contents/Home). The installed JDK must satisfy the declared Ghidra Java bounds." : ""}`
    : `Update JAVA_HOME to the root of ${range} installation.`;
};
