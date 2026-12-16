import {
  AnalysisError,
  type AnalysisCapturedOutput,
} from "../domain/analysisErrorBase.js";
import type { HostPlatform } from "../platform/HostPlatform.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { javaScriptWorkerNeedsJobMemoryLimit } from "../process/JavaScriptWorkerMemoryLimit.js";
import { windowsProcessControlFailure } from "../windows/WindowsOwnedProcess.js";
import { inspectWindowsNativeReadiness } from "../process/WindowsAuthority.js";
import { systemWindowsNativeAuthority } from "../windows/WindowsNativeLoader.js";
import { windowsRuntimeWriteTransientFailure } from "../windows/WindowsPrivateRuntime.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import { PackagedDarwinHelperError } from "../process/packagedDarwinHelper.js";
import { DarwinProcessOwnershipInspectionError } from "../process/DarwinProcessRunTokenReader.js";
import {
  OwnedCommandFailure,
  preparationHostCapacityFailure,
} from "../process/OwnedCommand.js";
import {
  DARWIN_PROCESS_OWNERSHIP_REMEDIATION,
  LINUX_PROCESS_OWNERSHIP_REMEDIATION,
  LinuxOwnedProcessPrerequisiteError,
  prepareProcessOwnershipInspection,
} from "../process/ProcessOwnershipObservation.js";
import type { ProviderAvailability } from "../ports/AnalysisProvider.js";
import {
  processInspectionCancellationError,
  processInspectionFailure,
  retainProcessInspectionCleanup,
} from "./OwnedCommandCleanup.js";

// Provider adapters re-attribute capability errors and keep the original as cause.
const prerequisiteRefusal = (
  cause: unknown,
): LinuxOwnedProcessPrerequisiteError | undefined => {
  if (
    !(cause instanceof AnalysisCapabilityUnavailableError) ||
    cause.cleanupIncomplete
  )
    return undefined;
  for (
    let current: unknown = cause;
    current instanceof AnalysisCapabilityUnavailableError;
    current = current.cause
  )
    if (current instanceof LinuxOwnedProcessPrerequisiteError) return current;
  return undefined;
};

/**
 * The provider's command never started because owned-process preparation
 * failed first. `ownedProcessPrerequisiteAvailability` recognizes this shape.
 */
export const ownershipPreparationError = (
  providerId: string,
  operation: string,
  cause: unknown,
  capturedOutput?: AnalysisCapturedOutput,
): ProviderAdapterError => {
  const preparation = processInspectionFailure(cause);
  const darwin =
    preparation instanceof DarwinProcessOwnershipInspectionError
      ? preparation
      : undefined;
  const output = capturedOutput ?? darwin?.capturedOutput;
  return new ProviderAdapterError(providerId, operation, {
    cause,
    ...(output === undefined ? {} : { capturedOutput: output }),
    diagnostics: preparationDiagnostics(darwin),
  });
};

const preparationDiagnostics = (
  darwin?: DarwinProcessOwnershipInspectionError,
) => ({
  stage: "ownership_preparation",
  ...(darwin?.compilerOutcome === undefined
    ? {}
    : { compiler_outcome: jsonValueSchema.parse(darwin.compilerOutcome) }),
});

// Recognize only failures attributed to owned-process preparation. Cancellation
// and failed cleanup remain errors so their owner and completion are not lost.
const darwinPrerequisiteRefusal = (
  cause: unknown,
):
  | DarwinProcessOwnershipInspectionError
  | PackagedDarwinHelperError
  | undefined => {
  let current = cause;
  while (current instanceof ProviderAdapterError) {
    if (
      current.cleanupIncomplete ||
      current.diagnostics?.stage !== "ownership_preparation"
    )
      return undefined;
    current = current.cause;
  }
  if (current instanceof OwnedCommandFailure) {
    if (
      current.reason !== "process" ||
      current.cleanupOwner !== undefined ||
      current.cleanupFailure !== null ||
      current.cleanupResult !== undefined ||
      current.cancellation !== undefined
    )
      return undefined;
    current = current.preparationFailure;
  }
  if (current instanceof PackagedDarwinHelperError) return current;
  return current instanceof DarwinProcessOwnershipInspectionError &&
    preparationHostCapacityFailure(current) === undefined &&
    current.cleanupFailure === undefined &&
    current.cleanupOwner === undefined &&
    current.cancellation === undefined
    ? current
    : undefined;
};

/** Keep package repair separate from compiler recovery and evidence. */
export const darwinOwnershipPrerequisite = (cause: unknown) => {
  const refusal = darwinPrerequisiteRefusal(cause);
  if (refusal === undefined) return undefined;
  if (refusal instanceof PackagedDarwinHelperError)
    return {
      reason: refusal.message,
      details: {
        userMessage: refusal.message,
        remediationAction: refusal.remediation,
        diagnostics: preparationDiagnostics(),
      },
    };
  return {
    reason: `${refusal.message}. ${DARWIN_PROCESS_OWNERSHIP_REMEDIATION}`,
    details: {
      userMessage: refusal.message,
      remediationAction: DARWIN_PROCESS_OWNERSHIP_REMEDIATION,
      capturedOutput: refusal.capturedOutput,
      diagnostics: preparationDiagnostics(refusal),
    },
  };
};

/**
 * Refusal facts a provider's availability keeps: why admission failed and
 * which `ps` ran (see `LinuxOwnedProcessPrerequisiteError`).
 */
const PREREQUISITE_DIAGNOSTIC_KEYS = [
  "admission_code",
  "system_code",
  "ps_command",
  "ps_source",
] as const;

/** A host prerequisite gap is the probed provider's unavailability, not a probe failure. */
export const ownedProcessPrerequisiteAvailability = (
  cause: unknown,
): ProviderAvailability | undefined => {
  const refusal = prerequisiteRefusal(cause);
  if (refusal !== undefined) {
    const remediation =
      refusal.remediationAction ?? LINUX_PROCESS_OWNERSHIP_REMEDIATION;
    return {
      status: "unavailable",
      code: "runtime_unavailable",
      reason: `${refusal.reason}. ${remediation}`,
      remediation,
      diagnostics: {
        stage: "ownership_preparation",
        prerequisite_provider_id: refusal.providerId,
        prerequisite_operation: refusal.operation,
        ...Object.fromEntries(
          PREREQUISITE_DIAGNOSTIC_KEYS.flatMap((key) => {
            const value = refusal.diagnostics?.[key];
            return value === undefined ? [] : [[key, value]];
          }),
        ),
      },
    };
  }
  const darwin = darwinOwnershipPrerequisite(cause);
  if (darwin === undefined) return undefined;
  return {
    status: "unavailable",
    code: "runtime_unavailable",
    reason: darwin.reason,
    remediation: darwin.details.remediationAction,
    diagnostics: darwin.details.diagnostics,
  };
};

/** Check the worker's actual admission prerequisites without launching an analysis. */
export const inspectOwnedProcessPrerequisites = async (
  host: HostPlatform,
  resources: ArtifactResourceScope,
  signal: AbortSignal,
  operation: string,
): Promise<ProviderAvailability | undefined> => {
  if (host.platform === "win32") {
    const loaded = systemWindowsNativeAuthority(host);
    if (loaded.available) {
      // The JavaScript worker exchanges frames over stdin and stages source
      // bytes in its owned runtime, even for a single source file.
      const failure =
        windowsProcessControlFailure(loaded.authority, {
          protocolStdin: true,
          jobMemoryLimit: javaScriptWorkerNeedsJobMemoryLimit(),
        }) ?? windowsRuntimeWriteTransientFailure(loaded.authority);
      if (failure === undefined) return undefined;
      return {
        status: "unavailable",
        code: "runtime_missing",
        reason: failure.message,
        remediation: failure.remediationAction ?? failure.message,
        diagnostics: {
          stage: "ownership_preparation",
          missing_control: failure.control,
        },
      };
    }
    const readiness = inspectWindowsNativeReadiness(host.platform, loaded);
    if (readiness.available) return undefined;
    return {
      status: "unavailable",
      code: readiness.code,
      reason: readiness.reason,
      remediation: readiness.remediation,
      diagnostics: {
        stage: "ownership_preparation",
        failure_stage: readiness.failureStage,
      },
    };
  }
  if (host.platform !== "darwin" && host.platform !== "linux") return undefined;
  return resources.track(async () => {
    try {
      await prepareProcessOwnershipInspection(signal, "discovery");
      return undefined;
    } catch (cause: unknown) {
      const refusal = ownedProcessPrerequisiteAvailability(cause);
      if (refusal !== undefined) return refusal;
      const primary =
        processInspectionCancellationError(cause, operation) ??
        (cause instanceof AnalysisError
          ? cause
          : ownershipPreparationError("process-ownership", operation, cause));
      throw retainProcessInspectionCleanup(
        cause,
        primary,
        resources,
        operation,
      );
    }
  });
};
