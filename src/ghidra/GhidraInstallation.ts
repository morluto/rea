import { posix, win32 } from "node:path";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { ProviderRejectionCode } from "../domain/providerSelection.js";
import { ok, type Result } from "../domain/result.js";
import { appendCallerPath } from "../filesystem/callerPath.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import {
  readGhidraExecutableHeader,
  type GhidraExecutableHeaderProbe,
} from "./GhidraExecutableHeader.js";
import {
  installationChecks,
  type GhidraInstallationCheck,
  type GhidraInstallationCoordinates,
} from "./GhidraInstallationChecks.js";
import { discoverGhidraInstallationOnPath } from "./GhidraInstallationPathDiscovery.js";
import {
  ghidraApplicationProperties,
  ghidraJavaRequirement,
  type GhidraJavaRequirement,
} from "./GhidraInstallationPolicy.js";
import {
  readGhidraInstallationProperties,
  type GhidraInstallationFileOptions,
} from "./GhidraInstallationProperties.js";
import {
  probeGhidraJava,
  type GhidraJavaProbeFailure,
} from "./GhidraJavaProbe.js";
import {
  ghidraDiscoveryDirectoryEntries,
  selectGhidraJava,
  stableJavaHome,
  type GhidraJavaSelectionHost,
} from "./GhidraJavaSelection.js";
import type { GhidraLaunchPreparation } from "./GhidraLaunchPreparation.js";
import { NATIVE_PLATFORMS } from "./GhidraNativePlatform.js";

/** Caller-owned paths and host coordinates used for one installation probe. */
export interface GhidraInstallationOptions {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly resourceOwner: RetainedResourceScope;
  readonly signal?: AbortSignal;
  readonly installDir?: string;
  readonly javaHome?: string;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readonly launchPreparation?: GhidraLaunchPreparation;
}

interface GhidraInstallationObservation {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly applicationPropertiesPath: string | null;
  /** Parsed release identity, never inferred from the installation directory name. */
  readonly configurationDirectoryName: string | null;
  readonly nativeDecompilerPath: string | null;
  readonly nativeDecompilerHeaderFailure?: AnalysisError;
  readonly javaDiscoveryFailures?: readonly {
    readonly command: string;
    readonly failure: GhidraJavaProbeFailure;
  }[];
  readonly javaCommand: string;
  /** Java bounds parsed from application.properties; unresolved without them. */
  readonly javaRequirement: GhidraJavaRequirement;
  readonly javaProbeFailure?: GhidraJavaProbeFailure;
  /** Observed java.vm.name; omitted when the probe cannot establish VM identity. */
  readonly javaVmName?: string;
  /**
   * Observed JVM os.arch; omitted when the probe cannot establish it. Ghidra
   * selects its native decompiler directory from this value.
   */
  readonly javaOsArch?: string;
  /**
   * Observed JVM os.name; omitted when the probe cannot establish it. Ghidra
   * selects its native decompiler OS directory from the JVM OS/architecture
   * pair, so a non-host value selects an unvalidated directory.
   */
  readonly javaOsName?: string;
  readonly checks: readonly GhidraInstallationCheck[];
}

/** Bounded observation of a supported BYO Ghidra installation and JDK. */
export interface AvailableGhidraInstallation extends GhidraInstallationObservation {
  readonly status: "available";
  readonly installDir: string;
  readonly analyzeHeadlessPath: string;
  readonly applicationPropertiesPath: string;
  readonly providerVersion: string;
  readonly javaHome: string;
  readonly javaVersion: string;
}

/** Bounded observation explaining why a BYO Ghidra installation is unusable. */
export interface UnavailableGhidraInstallation extends GhidraInstallationObservation {
  readonly status: "unavailable";
  readonly installDir: string | null;
  readonly analyzeHeadlessPath: string | null;
  readonly providerVersion: string | null;
  readonly javaHome: string | null;
  readonly javaVersion: string | null;
  readonly rejection: Readonly<{
    code: ProviderRejectionCode;
    reason: string;
    remediation: string;
  }>;
}

/** Parsed available or unavailable state of one BYO Ghidra installation. */
export type GhidraInstallationInspection =
  | AvailableGhidraInstallation
  | UnavailableGhidraInstallation;

/** Host observations and owned Java prerequisite work; never launches Ghidra. */
export interface GhidraInstallationHost extends GhidraJavaSelectionHost {
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readText(
    path: string,
    options: GhidraInstallationFileOptions,
  ): string | undefined | Promise<string | undefined>;
  /**
   * Read a bounded header prefix of one executable so admission can reject a
   * tool built for another platform or architecture. An omitted seam, or an
   * unreadable file, reports the header as unknown and never rejects an
   * installation that the other checks already accept. Cancellation and
   * incomplete descriptor cleanup propagate as failures.
   */
  executableHeader?(
    path: string,
    options: GhidraInstallationFileOptions,
  ):
    | Result<GhidraExecutableHeaderProbe | undefined, AnalysisError>
    | Promise<Result<GhidraExecutableHeaderProbe | undefined, AnalysisError>>;
  /** Resolve a PATH launcher to a validated installation without executing it. */
  discoverInstallDirOnPath?(
    environment: Readonly<NodeJS.ProcessEnv>,
    platform: NodeJS.Platform,
  ): string | undefined;
}

/** Inspect an installation without importing a target or modifying Ghidra. */
export const inspectGhidraInstallation = async (
  options: GhidraInstallationOptions,
  host: GhidraInstallationHost = systemGhidraInstallationHost(),
): Promise<GhidraInstallationInspection> => {
  if (options.signal?.aborted)
    throw cancelledBy("ghidra:installation", options.signal);
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const architecture = options.architecture ?? HOST_PLATFORM.architecture;
  const coordinates = await installationCoordinates(
    options,
    platform,
    architecture,
    host,
  );
  const checks = installationChecks({
    coordinates,
    platform,
    architecture,
    javaHome: options.javaHome,
    host,
  });
  const failed = checks.find(
    (check): check is Extract<GhidraInstallationCheck, { status: "failed" }> =>
      check.status === "failed",
  );
  const javaObservation =
    coordinates.java ?? coordinates.javaProbeFailure?.properties;
  const observation = {
    platform,
    architecture,
    applicationPropertiesPath: coordinates.applicationPropertiesPath,
    configurationDirectoryName:
      coordinates.properties?.configurationDirectoryName ?? null,
    nativeDecompilerPath: coordinates.nativeDecompilerPath,
    ...(coordinates.nativeDecompilerHeader.ok
      ? {}
      : {
          nativeDecompilerHeaderFailure:
            coordinates.nativeDecompilerHeader.error,
        }),
    ...(coordinates.javaDiscoveryFailures === undefined
      ? {}
      : { javaDiscoveryFailures: coordinates.javaDiscoveryFailures }),
    javaCommand: coordinates.javaCommand,
    javaRequirement: coordinates.javaRequirement,
    ...(coordinates.javaProbeFailure === undefined
      ? {}
      : { javaProbeFailure: coordinates.javaProbeFailure }),
    ...(javaObservation?.vmName == null
      ? {}
      : { javaVmName: javaObservation.vmName }),
    ...(javaObservation?.osArch == null
      ? {}
      : { javaOsArch: javaObservation.osArch }),
    ...(javaObservation?.osName == null
      ? {}
      : { javaOsName: javaObservation.osName }),
    checks,
  };
  if (failed !== undefined)
    return {
      status: "unavailable",
      ...observation,
      installDir: coordinates.installDir,
      analyzeHeadlessPath: coordinates.analyzeHeadlessPath,
      providerVersion: coordinates.properties?.providerVersion ?? null,
      javaHome: javaObservation?.home ?? options.javaHome ?? null,
      javaVersion: javaObservation?.version ?? null,
      rejection: {
        code: failed.code,
        reason: failed.remediation,
        remediation: failed.remediation,
      },
    };
  if (options.signal?.aborted)
    throw cancelledBy("ghidra:installation", options.signal, {
      diagnostics: ghidraInstallationDiagnostics(
        availableInstallation(coordinates, observation, options.javaHome),
      ),
    });
  return availableInstallation(coordinates, observation, options.javaHome);
};

const availableInstallation = (
  coordinates: GhidraInstallationCoordinates,
  observation: GhidraInstallationObservation,
  selectedJavaHome: string | undefined,
): AvailableGhidraInstallation => {
  const providerVersion = coordinates.properties?.providerVersion;
  if (
    coordinates.installDir === null ||
    coordinates.applicationPropertiesPath === null ||
    coordinates.analyzeHeadlessPath === null ||
    providerVersion === null ||
    providerVersion === undefined ||
    coordinates.java === undefined
  )
    throw new TypeError(
      "Passing Ghidra installation checks produced incomplete coordinates",
    );
  return {
    status: "available",
    ...observation,
    installDir: coordinates.installDir,
    analyzeHeadlessPath: coordinates.analyzeHeadlessPath,
    applicationPropertiesPath: coordinates.applicationPropertiesPath,
    providerVersion,
    javaHome: stableJavaHome(
      coordinates.java.home,
      selectedJavaHome,
      observation.platform,
    ),
    javaVersion: coordinates.java.version,
  };
};

const installationCoordinates = async (
  options: GhidraInstallationOptions,
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  host: GhidraInstallationHost,
): Promise<GhidraInstallationCoordinates> => {
  const path = platform === "win32" ? win32 : posix;
  // An explicit setting remains authoritative even when malformed or stale;
  // automatic discovery is only a fallback when the caller supplied none.
  const installDir =
    options.installDir ??
    host.discoverInstallDirOnPath?.(options.environment, platform) ??
    null;
  const applicationPropertiesPath =
    installDir === null
      ? null
      : appendCallerPath(installDir, "Ghidra/application.properties", platform);
  const analyzeHeadlessPath =
    installDir === null
      ? null
      : appendCallerPath(
          installDir,
          `support/${platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless"}`,
          platform,
        );
  const decompilerPlatform = NATIVE_PLATFORMS[platform]?.[architecture];
  const decompilerExecutable =
    platform === "win32" ? "decompile.exe" : "decompile";
  const nativeDecompilerPath =
    installDir === null || decompilerPlatform === undefined
      ? null
      : ([
          appendCallerPath(
            installDir,
            `Ghidra/Features/Decompiler/os/${decompilerPlatform}/${decompilerExecutable}`,
            platform,
          ),
          appendCallerPath(
            installDir,
            `Ghidra/Features/Decompiler/build/os/${decompilerPlatform}/${decompilerExecutable}`,
            platform,
          ),
        ].find((candidate) => host.executable(candidate)) ?? null);
  const properties =
    applicationPropertiesPath === null
      ? undefined
      : await host.readText(applicationPropertiesPath, {
          resourceOwner: options.resourceOwner,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
  const nativeDecompilerHeader =
    nativeDecompilerPath === null || host.executableHeader === undefined
      ? ok(undefined)
      : await host.executableHeader(nativeDecompilerPath, {
          resourceOwner: options.resourceOwner,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
  if (
    !nativeDecompilerHeader.ok &&
    (nativeDecompilerHeader.error instanceof AnalysisCancelledError ||
      nativeDecompilerHeader.error.cleanupIncomplete)
  )
    throw nativeDecompilerHeader.error;
  const parsedProperties =
    properties === undefined
      ? undefined
      : ghidraApplicationProperties(properties);
  const javaRequirement = ghidraJavaRequirement(parsedProperties);
  // Java is a prerequisite of an existing installation. Missing application
  // properties or a relative JAVA_HOME already refuse Ghidra before Java can
  // matter, so callers such as setup and doctor must not execute a host JVM.
  const launchPreparation = options.launchPreparation;
  const javaHost: GhidraJavaSelectionHost =
    launchPreparation === undefined ||
    installDir === null ||
    applicationPropertiesPath === null
      ? host
      : {
          executable: (candidate) => host.executable(candidate),
          ...(host.directoryEntries === undefined
            ? {}
            : {
                directoryEntries: (directory) =>
                  host.directoryEntries!(directory),
              }),
          probeJava: (command, environment, probeOptions) =>
            launchPreparation.observeJava({
              platform,
              installDir,
              applicationPropertiesPath,
              command,
              environment,
              probeOptions,
              probe: () => host.probeJava(command, environment, probeOptions),
            }),
        };
  const java = await selectGhidraJava(
    {
      javaHome: options.javaHome,
      environment: options.environment,
      resourceOwner: options.resourceOwner,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      probe:
        installDir !== null &&
        properties !== undefined &&
        (options.javaHome === undefined || path.isAbsolute(options.javaHome)),
      platform,
      architecture,
      javaRequirement,
    },
    javaHost,
  );
  return {
    installDir,
    applicationPropertiesPath,
    analyzeHeadlessPath,
    nativeDecompilerPath,
    nativeDecompilerHeader,
    properties: parsedProperties,
    javaRequirement,
    ...(java.javaDiscoveryFailures.length === 0
      ? {}
      : { javaDiscoveryFailures: java.javaDiscoveryFailures }),
    javaCommand: java.javaCommand,
    java: java.java,
    javaProbeFailure: java.javaProbeFailure,
  };
};

/** Project an installation probe into caller-visible, bounded diagnostics. */
export const ghidraInstallationDiagnostics = (
  inspection: GhidraInstallationInspection,
): Readonly<Record<string, JsonValue>> => ({
  install_dir: inspection.installDir,
  analyze_headless_path: inspection.analyzeHeadlessPath,
  native_decompiler_path: inspection.nativeDecompilerPath,
  ...(inspection.nativeDecompilerHeaderFailure === undefined
    ? {}
    : {
        native_decompiler_header_failure: projectAnalysisError(
          inspection.nativeDecompilerHeaderFailure,
        ),
      }),
  application_properties_path: inspection.applicationPropertiesPath,
  provider_version: inspection.providerVersion,
  java_command: inspection.javaCommand,
  ...(inspection.javaProbeFailure === undefined
    ? {}
    : {
        java_probe_failure: {
          code: inspection.javaProbeFailure.code,
          ...(inspection.javaProbeFailure.processErrorCode === undefined
            ? {}
            : {
                process_error_code:
                  inspection.javaProbeFailure.processErrorCode,
              }),
          detail: inspection.javaProbeFailure.detail,
          ...(inspection.javaProbeFailure.cancellation === undefined
            ? {}
            : { cancellation_observed: true }),
          ...(inspection.javaProbeFailure.properties === undefined
            ? {}
            : { properties: { ...inspection.javaProbeFailure.properties } }),
          ...(inspection.javaProbeFailure.output === undefined
            ? {}
            : { output: { ...inspection.javaProbeFailure.output } }),
        },
      }),
  ...(inspection.javaDiscoveryFailures === undefined
    ? {}
    : {
        java_discovery_failures: inspection.javaDiscoveryFailures.map(
          ({ command, failure }) => ({
            command,
            code: failure.code,
            detail: failure.detail,
            ...(failure.output === undefined
              ? {}
              : { output: { ...failure.output } }),
            ...(failure.properties === undefined
              ? {}
              : { properties: { ...failure.properties } }),
            ...(failure.cancellation === undefined
              ? {}
              : { cancellation_observed: true }),
          }),
        ),
      }),
  java_home: inspection.javaHome,
  java_version: inspection.javaVersion,
  java_vm_name: inspection.javaVmName ?? null,
  java_os_arch: inspection.javaOsArch ?? null,
  java_os_name: inspection.javaOsName ?? null,
  platform: inspection.platform,
  architecture: inspection.architecture,
  checks: inspection.checks.map((check) => ({
    name: check.name,
    ok: check.status === "passed",
    code: check.status === "failed" ? check.code : null,
    detail: check.detail,
  })),
});

export const systemGhidraInstallationHost = (): GhidraInstallationHost => ({
  readText: readGhidraInstallationProperties,
  directoryEntries: ghidraDiscoveryDirectoryEntries,
  executableHeader: readGhidraExecutableHeader,
  executable: isExecutableFileSync,
  probeJava: probeGhidraJava,
  discoverInstallDirOnPath: discoverGhidraInstallationOnPath,
});
