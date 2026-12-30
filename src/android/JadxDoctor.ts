import type { HostPlatform } from "../platform/HostPlatform.js";
import type {
  RetainedResourceScope,
  ProviderAvailability,
} from "../ports/AnalysisProvider.js";
import type {
  DoctorProviderCheck,
  DoctorProviderInspection,
} from "../ports/DoctorProviderInspection.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  inspectJadxAvailability,
  JADX_FAILURE_KINDS,
  jadxFailureClassification,
  type JadxFailureKind,
} from "./JadxConfiguration.js";
import { JADX_JAR_CONFIGURATION_REMEDIATION } from "./JadxRelease.js";

export const JADX_DOCTOR_SETTINGS = [
  "REA_JADX_MCP_JAR",
  "JAVA_HOME",
  "PATH",
  "REA_JADX_HEAP_MIB",
  "REA_JADX_ACTIVE_PROCESSOR_COUNT",
  "REA_JADX_OPERATION_TIMEOUT_MS",
] as const;

export const inspectJadxProvider = async (
  environment: Readonly<Record<string, string | undefined>>,
  resourceOwner: RetainedResourceScope,
  host: HostPlatform,
  signal?: AbortSignal,
): Promise<DoctorProviderInspection> => {
  const configured = environment.REA_JADX_MCP_JAR !== undefined;
  const availability = await inspectJadxAvailability(environment, {
    host,
    resourceOwner,
    signal,
  });
  const jarPath =
    availability.status === "available" &&
    typeof availability.diagnostics["jar_path"] === "string"
      ? availability.diagnostics["jar_path"]
      : undefined;
  const available =
    availability.status === "available" && jarPath !== undefined;
  const configuredJar = environment.REA_JADX_MCP_JAR;
  return {
    id: "jadx",
    configured,
    available,
    providerVersion: null,
    registrationEnvironment:
      jarPath === undefined || configuredJar === undefined
        ? {}
        : {
            REA_JADX_MCP_JAR: configuredJar,
            ...optionalEntry("JAVA_HOME", environment.JAVA_HOME),
            ...optionalEntry(
              "REA_JADX_HEAP_MIB",
              environment.REA_JADX_HEAP_MIB,
            ),
            ...optionalEntry(
              "REA_JADX_ACTIVE_PROCESSOR_COUNT",
              environment.REA_JADX_ACTIVE_PROCESSOR_COUNT,
            ),
            ...optionalEntry(
              "REA_JADX_OPERATION_TIMEOUT_MS",
              environment.REA_JADX_OPERATION_TIMEOUT_MS,
            ),
          },
    checks: [configurationCheck(configured, availability, jarPath)],
  };
};

const optionalEntry = (
  name: string,
  value: string | undefined,
): Record<string, string> => (value === undefined ? {} : { [name]: value });

const configurationCheck = (
  configured: boolean,
  availability: ProviderAvailability,
  jarPath: string | undefined,
): DoctorProviderCheck => {
  const code = availability.status === "unavailable" ? availability.code : null;
  if (availability.status === "available" && jarPath !== undefined) {
    const operationTimeout = availability.diagnostics["operation_timeout_ms"];
    return {
      name: "configuration",
      ok: true,
      code: null,
      detail: `JADX MCP bridge JAR validated at ${jarPath}; its path is recorded for agent registrations. This checks configuration, not whether a selected APK fits in the worker's memory.`,
      remediation: null,
      classification: "healthy",
      ...(typeof operationTimeout === "number"
        ? { details: { operation_timeout_ms: operationTimeout } }
        : {}),
    };
  }
  const kind =
    availability.status === "unavailable"
      ? asFailureKind(availability.diagnostics["failure_kind"])
      : null;
  return {
    name: "configuration",
    ok: false,
    code,
    detail:
      availability.status === "available"
        ? "Validated JADX configuration reported no JAR path."
        : availability.reason,
    remediation:
      availability.status === "available"
        ? JADX_JAR_CONFIGURATION_REMEDIATION
        : availability.remediation,
    classification:
      availability.status === "unavailable" &&
      availability.diagnostics["process_observation_failure"] !== undefined
        ? "runtime_failure"
        : jadxFailureClassification(kind, configured),
    ...(kind === "java_probe" && availability.status === "unavailable"
      ? { details: probeDetails(availability.diagnostics) }
      : kind !== null &&
          kind.startsWith("windows_native_") &&
          availability.status === "unavailable"
        ? { details: windowsNativeFailureDetails(availability.diagnostics) }
        : {}),
  };
};

const windowsNativeFailureDetails = (
  diagnostics: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> => {
  const details: Record<string, JsonValue> = {};
  for (const key of ["failure_stage", "remediation"] as const) {
    const value = diagnostics[key];
    if (value !== undefined) details[key] = value;
  }
  return details;
};

const asFailureKind = (value: JsonValue | undefined): JadxFailureKind | null =>
  typeof value === "string" &&
  (JADX_FAILURE_KINDS as readonly string[]).includes(value)
    ? (value as JadxFailureKind)
    : null;

const probeDetails = (
  diagnostics: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> => {
  const details: Record<string, JsonValue> = {};
  for (const key of [
    "java_executable",
    "failure",
    "output_truncated",
    "exit_code",
    "process_error_code",
    "process_observation_failure",
    "signal",
    "killed",
    "output_limit_bytes",
    "deadline_ms",
    "jdk_compiler",
    "java_major",
  ] as const) {
    const value = diagnostics[key];
    if (value !== undefined) details[key] = value;
  }
  return details;
};
