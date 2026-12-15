import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import type {
  DoctorFailureClassification,
  DoctorProviderCheck,
  DoctorProviderInspection,
} from "../ports/DoctorProviderInspection.js";
import { AscProvider } from "./AscProvider.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";

/** Caller settings read by the optional Python/core readiness probe. */
export const ASC_DOCTOR_SETTINGS = [
  "REA_ASC_PYTHON",
  "REA_ASC_OPERATION_TIMEOUT_MS",
  "REA_ASC_MAX_APK_BYTES",
  "REA_ASC_MAX_DEX_BYTES",
  "REA_ASC_MAX_OUTPUT_BYTES",
] as const;

/** Optional Python/core discovery never opens a target or installs a dependency. */
export const inspectAscProvider = async (
  environment: Readonly<Record<string, string | undefined>>,
  resourceOwner: RetainedResourceScope,
  host: HostPlatform = HOST_PLATFORM,
  signal?: AbortSignal,
): Promise<DoctorProviderInspection> => {
  const provider = new AscProvider(environment, undefined, host);
  const close = async () => {
    try {
      await provider.close();
    } catch (cause: unknown) {
      resourceOwner.retain(provider, "asc:prerequisites");
      throw cause;
    }
  };
  const availability = await provider.inspectAvailability(signal).then(
    async (value) => {
      await close();
      return value;
    },
    async (failure: unknown) => {
      try {
        await close();
      } catch (cleanup: unknown) {
        if (
          failure instanceof AnalysisError &&
          cleanup instanceof AnalysisError
        )
          throw analysisErrorWithCleanupDependencies(
            failure,
            cleanup,
            "doctor",
          );
        throw new AggregateError(
          [failure, cleanup],
          "ASC discovery and cleanup failed",
          { cause: failure },
        );
      }
      throw failure;
    },
  );
  const available = availability.status === "available";
  const classification = (
    code: typeof availability.code,
  ): DoctorFailureClassification =>
    code === "unsupported_host"
      ? "unsupported_host"
      : code === "open_options_invalid"
        ? "config_drift"
        : code === "runtime_unavailable" || code === "version_unresolved"
          ? "runtime_failure"
          : "missing_dependency";
  const check: DoctorProviderCheck =
    availability.status === "available"
      ? {
          name: "configuration",
          ok: true,
          code: null,
          detail:
            "Selected Python imports the required DroidASC core interfaces; this does not qualify APK capacity or JADX-equivalent class identities.",
          remediation: null,
          classification: "healthy",
          details: availability.diagnostics,
        }
      : {
          name: "configuration",
          ok: false,
          code: availability.code,
          detail: availability.reason,
          remediation: availability.remediation,
          classification: classification(availability.code),
          details: availability.diagnostics,
        };
  return {
    id: "asc",
    configured: environment.REA_ASC_PYTHON !== undefined,
    available,
    providerVersion: null,
    // Do not persist PYTHONPATH or any other ambient Python environment.
    registrationEnvironment: available
      ? Object.fromEntries(
          [
            "REA_ASC_PYTHON",
            "REA_ASC_OPERATION_TIMEOUT_MS",
            "REA_ASC_MAX_APK_BYTES",
            "REA_ASC_MAX_DEX_BYTES",
            "REA_ASC_MAX_OUTPUT_BYTES",
          ].flatMap((key) =>
            environment[key] === undefined ? [] : [[key, environment[key]!]],
          ),
        )
      : {},
    checks: [check],
  };
};
