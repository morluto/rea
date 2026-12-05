import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  ghidraSelectionEnvironmentShape,
  parseEnvironment,
} from "../config/environment.js";
import { analysisClientFailureForOperation } from "../providers/AnalysisClientFailure.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import type {
  DoctorProviderCheck,
  DoctorProviderInspection,
} from "../ports/DoctorProviderInspection.js";
import {
  admitGhidraInstallation,
  EXISTING_PROJECT_WINDOWS_REMEDIATION,
  EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
} from "./GhidraAdmission.js";
import {
  inspectGhidraInstallation,
  type GhidraInstallationInspection,
} from "./GhidraInstallation.js";
import type { GhidraInstallationCheck } from "./GhidraInstallationChecks.js";
import {
  discoverCompatibleGhidraJavaCandidates,
  type GhidraJavaCandidate,
} from "./GhidraJavaCandidates.js";
import {
  GHIDRA_RESTRICTED_TEMP_REMEDIATION,
  probeGhidraTemporaryDirectory,
  type GhidraTemporaryDirectoryProbe,
} from "./GhidraTemporaryDirectory.js";

/** Client settings consulted by this readiness probe. */
export const GHIDRA_DOCTOR_SETTINGS = [
  "GHIDRA_INSTALL_DIR",
  "JAVA_HOME",
  "PATH",
  ...Object.keys(ghidraSelectionEnvironmentShape),
] as const;

/** Project installation and runtime-authority facts into the doctor contract. */
export const projectGhidraDoctorInspection = (
  inspection: GhidraInstallationInspection,
  temporaryDirectory?: GhidraTemporaryDirectoryProbe,
  selection: { readonly existingProject: boolean } = { existingProject: false },
  javaCandidates: readonly GhidraJavaCandidate[] = [],
): DoctorProviderInspection => {
  const admission = admitGhidraInstallation(inspection, selection);
  const existingProjectRefused =
    !admission.admitted &&
    admission.refusal.kind === "existing_project_unsupported_host";
  // Native authority is reported once the installation itself is usable.
  const readiness =
    inspection.status === "available" ? admission.windowsNative : undefined;
  const temporaryDirectoryUnavailable = temporaryDirectory?.ok === false;
  return {
    id: "ghidra",
    configured: inspection.installDir !== null,
    available: admission.admitted && !temporaryDirectoryUnavailable,
    providerVersion: inspection.providerVersion,
    registrationEnvironment:
      inspection.status === "available"
        ? {
            GHIDRA_INSTALL_DIR: inspection.installDir,
            JAVA_HOME: inspection.javaHome,
          }
        : {},
    checks: [
      ...selectedChecks(inspection).map((check) =>
        projectCheck(check, inspection, javaCandidates),
      ),
      ...(readiness !== undefined
        ? [
            readiness.available
              ? {
                  name: "native_authority",
                  ok: true as const,
                  code: null,
                  detail:
                    "Verified Windows native Job Object, private DACL, and reparse-safe handle controls; local NTFS/ReFS only.",
                  remediation: null,
                  classification: "healthy" as const,
                }
              : {
                  name: "native_authority",
                  ok: false as const,
                  code: readiness.code,
                  detail: readiness.reason,
                  remediation: readiness.remediation,
                  classification:
                    readiness.code === "runtime_unavailable"
                      ? ("runtime_failure" as const)
                      : readiness.code === "runtime_missing"
                        ? ("missing_dependency" as const)
                        : ("unsupported_host" as const),
                },
          ]
        : []),
      ...(temporaryDirectory === undefined
        ? []
        : [temporaryDirectoryCheck(temporaryDirectory)]),
      ...(existingProjectRefused
        ? [
            {
              name: "existing_project",
              ok: false as const,
              code: "unsupported_host",
              detail: EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
              remediation: EXISTING_PROJECT_WINDOWS_REMEDIATION,
              classification: "unsupported_host" as const,
            },
          ]
        : []),
    ],
  };
};

/** Report the REA-process write probe without claiming child-process access. */
const temporaryDirectoryCheck = (
  probe: GhidraTemporaryDirectoryProbe,
): DoctorProviderCheck =>
  probe.ok
    ? {
        name: "temp_directory",
        ok: true,
        code: null,
        detail: `REA created and deleted a file under the Ghidra session root ${probe.directory}, where session runtimes are created. This does not test writes by Ghidra's child JVM.`,
        remediation: null,
        classification: "healthy",
      }
    : {
        name: "temp_directory",
        ok: false,
        code: "temp_directory_unwritable",
        detail: `REA could not ${probe.stage === "write" ? "write" : "clean up"} a probe file under the Ghidra session root ${probe.directory}, where session runtimes are created${probe.code === undefined ? "" : ` (${probe.code})`}: ${probe.message}${probe.retainedPath === undefined ? "" : `. The probe file ${probe.retainedPath} remains; REA retains its cleanup and retries removal when doctor finishes.`}`,
        remediation: GHIDRA_RESTRICTED_TEMP_REMEDIATION,
        classification: "runtime_failure",
        details: {
          directory: probe.directory,
          stage: probe.stage,
          ...(probe.code === undefined ? {} : { system_code: probe.code }),
          ...(probe.retainedPath === undefined
            ? {}
            : { retained_path: probe.retainedPath }),
        },
      };

/** Inspect the process-configured BYO Ghidra installation for `rea doctor`. */
export const inspectSystemGhidraProvider = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  resourceOwner: RetainedResourceScope,
  signal?: AbortSignal,
  /** The host whose installation is inspected; defaults to the running host. */
  platform?: NodeJS.Platform,
): Promise<DoctorProviderInspection> => {
  try {
    const installation = await inspectGhidraInstallation({
      environment,
      resourceOwner,
      ...(platform === undefined ? {} : { platform }),
      ...(signal === undefined ? {} : { signal }),
      ...(environment.GHIDRA_INSTALL_DIR === undefined
        ? {}
        : { installDir: environment.GHIDRA_INSTALL_DIR }),
      ...(environment.JAVA_HOME === undefined
        ? {}
        : { javaHome: environment.JAVA_HOME }),
    });
    // The restricted-host denial reported for #7075 is Windows-specific.
    const temporaryDirectory =
      installation.status === "available" && installation.platform === "win32"
        ? await probeGhidraTemporaryDirectory(resourceOwner)
        : undefined;
    const javaCandidates = javaRemediationApplies(installation)
      ? await discoverCompatibleGhidraJavaCandidates(installation, {
          environment,
          resourceOwner,
          ...(signal === undefined ? {} : { signal }),
        })
      : [];
    const inspection = projectGhidraDoctorInspection(
      installation,
      temporaryDirectory,
      {
        existingProject: environment.REA_GHIDRA_PROJECT_PATH !== undefined,
      },
      javaCandidates,
    );
    const project = parseEnvironment(
      Object.fromEntries(
        Object.keys(ghidraSelectionEnvironmentShape).map((key) => [
          key,
          environment[key],
        ]),
      ),
    );
    if (project.ok) return inspection;
    const constraint = project.error.settings
      .map(({ setting, constraint }) => `${setting}: ${constraint}`)
      .join("; ");
    return {
      ...inspection,
      available: false,
      checks: [
        ...inspection.checks,
        {
          name: "existing_project_configuration",
          ok: false,
          code: "invalid_configuration",
          classification: "config_drift",
          detail: constraint,
          remediation: `Fix the selected Ghidra settings before analysis. ${constraint}`,
        },
      ],
    };
  } catch (cause: unknown) {
    throw analysisClientFailureForOperation(cause, "ghidra", "doctor");
  }
};

/**
 * Search for other JDKs only when doctor reports the Java check from a probe
 * that ran: configuration passed, so a JVM was launched, and Java failed.
 */
const javaRemediationApplies = (
  inspection: GhidraInstallationInspection,
): boolean => {
  const status = (name: GhidraInstallationCheck["name"]) =>
    inspection.checks.find((check) => check.name === name)?.status;
  return (
    status("configuration") === "passed" &&
    status("java") === "failed" &&
    inspection.javaRequirement.unresolved === null
  );
};

const selectedChecks = (
  inspection: GhidraInstallationInspection,
): readonly GhidraInstallationCheck[] => {
  const byName = new Map(
    inspection.checks.map((candidate) => [candidate.name, candidate]),
  );
  const configuration = byName.get("configuration");
  if (configuration === undefined) return [];
  if (configuration.status === "failed") return [configuration];
  const installation = byName.get("installation");
  return [
    configuration,
    byName.get("platform"),
    byName.get("architecture"),
    installation,
    ...(installation?.status === "passed"
      ? [
          byName.get("version"),
          byName.get("headless"),
          byName.get("native_decompiler"),
        ]
      : []),
    byName.get("java"),
  ].filter((candidate): candidate is GhidraInstallationCheck =>
    Boolean(candidate),
  );
};

/**
 * Name the verified JDKs when discovery found any; they replace the generic
 * selection advice, which only describes how to find one.
 */
const formatJavaRemediation = (
  base: string,
  candidates: readonly GhidraJavaCandidate[],
): string =>
  candidates.length === 0
    ? base
    : `Set JAVA_HOME to a compatible installed JDK before starting REA: ${candidates
        .map((candidate) => `${candidate.home} (JDK ${candidate.version})`)
        .join(", ")}.`;

const projectCheck = (
  check: GhidraInstallationCheck,
  inspection: GhidraInstallationInspection,
  javaCandidates: readonly GhidraJavaCandidate[],
): DoctorProviderCheck =>
  check.status === "failed"
    ? {
        ...checkFacts(check, inspection, javaCandidates),
        ok: false,
        code: check.code,
        remediation:
          check.name === "java"
            ? formatJavaRemediation(check.remediation, javaCandidates)
            : check.remediation,
        classification:
          check.name === "platform" || check.name === "architecture"
            ? "unsupported_host"
            : check.name === "java" && check.code === "runtime_missing"
              ? "missing_dependency"
              : check.name === "java" && check.code === "runtime_unavailable"
                ? "runtime_failure"
                : inspection.installDir !== null
                  ? "config_drift"
                  : "missing_analysis_engine",
      }
    : {
        ...checkFacts(check, inspection, []),
        ok: true,
        code: null,
        remediation: null,
        classification: "healthy",
      };

/** The observation and diagnostic details a check reports either way. */
const checkFacts = (
  check: GhidraInstallationCheck,
  {
    javaProbeFailure: javaFailure,
    nativeDecompilerHeaderFailure: headerFailure,
  }: GhidraInstallationInspection,
  javaCandidates: readonly GhidraJavaCandidate[],
) => ({
  name: check.name,
  detail: check.detail,
  ...(check.name === "java" &&
  (javaFailure?.output !== undefined || javaCandidates.length > 0)
    ? {
        details: {
          ...(javaFailure?.output === undefined
            ? {}
            : {
                output: { ...javaFailure.output },
                ...(javaFailure.processErrorCode === undefined
                  ? {}
                  : { process_error_code: javaFailure.processErrorCode }),
                ...(javaFailure.properties === undefined
                  ? {}
                  : { properties: { ...javaFailure.properties } }),
              }),
          ...(javaCandidates.length === 0
            ? {}
            : {
                compatible_jdks: javaCandidates.map((candidate) => ({
                  home: candidate.home,
                  version: candidate.version,
                  major: candidate.major,
                })),
              }),
        },
      }
    : {}),
  ...(check.name === "native_decompiler" && headerFailure !== undefined
    ? { details: { header_failure: projectAnalysisError(headerFailure) } }
    : {}),
});
