import type { CapabilityAvailabilityProbes } from "../application/CapabilityAvailability.js";
import { runtimeNativeMatchingAllowance } from "../config/runtimeAnalysisSettings.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import { ProcessCaptureResourceScope } from "../process/capture/ProcessCaptureLifecycle.js";
import { ProcessCaptureError } from "../process/capture/ProcessCaptureError.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import type { Logger } from "pino";
import type { ProviderAvailability } from "../ports/AnalysisProvider.js";
import { registerServiceTools } from "./serviceToolBindings.js";
import type { SessionLifecycleOptions } from "./sessionLifecycle.js";
import type { SessionStatusToolOptions } from "./sessionStatusTool.js";
import { sessionAvailabilityPolicy } from "./sessionAvailabilityPolicy.js";
import {
  type AvailabilityPolicy,
  UNCONFIGURED_JADX_REMEDIATION,
} from "../application/CapabilityInventory.js";
import { withAdmittedAnalysis } from "./analysisAdmission.js";
import { errorMessage } from "../kernel/errorMessage.js";
import type { ArtifactPathInspectionDependencies } from "../application/artifacts/ArtifactPathInspection.js";

interface LifecycleToolRegistration
  extends SessionStatusToolOptions, SessionLifecycleOptions {}

const registerLifecycleTools = (
  registration: LifecycleToolRegistration,
): void => {
  registerServiceTools(
    registration.server,
    { sessionLifecycle: registration, sessionStatus: registration },
    { logger: registration.logger },
  );
};

export interface SessionToolOptions extends Partial<CapabilityAvailabilityProbes> {
  readonly artifactResources: ArtifactResourceScope;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly platform: NodeJS.Platform;
  readonly startedAt?: string;
  /** Retry retained ADB UI cleanup at the reset boundary; see SessionLifecycleOptions. */
  readonly reconcileRetainedAdbUi?: (
    operation: string,
  ) => Promise<Result<null, AnalysisError>>;
  readonly availabilityPolicy?: () => AvailabilityPolicy;
  readonly createArtifactPathInspection?: () => Promise<ArtifactPathInspectionDependencies>;
}

export const registerSessionTools = (
  server: EvidenceMcpServer,
  session: BinarySessionPort,
  logger: Logger,
  options: SessionToolOptions,
): void => {
  const processResources = new ProcessCaptureResourceScope();
  registerLifecycleTools({
    ...options,
    server,
    session,
    logger,
    startedAt: options.startedAt ?? new Date().toISOString(),
    availabilityPolicy: sessionAvailabilityPolicy(
      options.availabilityPolicy,
      {},
      options.platform,
    ),
    androidAnalysisAvailability:
      options.androidAnalysisAvailability ?? missingAndroidAvailability,
    closeProcessResources: async () => {
      try {
        await processResources.retryCleanup();
        return ok(null);
      } catch (cause: unknown) {
        if (cause instanceof AnalysisError) return err(cause);
        return err(
          new ProcessCaptureError(
            "process capture cleanup remains incomplete",
            {
              cause,
              reason: "cleanup_incomplete",
              cleanup: {
                reason: "process capture cleanup remains incomplete",
                resources: ["process_capture_resources"],
              },
              executionFailure:
                cause instanceof Error
                  ? cause.message || cause.name
                  : String(cause),
            },
          ),
        );
      }
    },
  });
  server.registerCloseHook(() => processResources.close(), {
    failureMessage: "REA session cleanup failed",
    alwaysAggregate: true,
  });
  server.registerTransportCloseHook(() => {
    void processResources.close().catch((cause: unknown) => {
      logger.error(
        { error: errorMessage(cause) },
        "Process capture cleanup failed during server shutdown",
      );
    });
  });
  registerServiceTools(
    server,
    {
      binaryTarget: session,
      analysisContext: {},
      processCapture: {
        session,
        environment: options.environment,
        platform: options.platform,
        resources: processResources,
      },
      sessionDerived: {
        session,
        resources: options.artifactResources,
        createArtifactPathInspection: options.createArtifactPathInspection,
      },
      sessionRecords: { session, resources: options.artifactResources },
    },
    {
      logger,
      recordEvidence: (evidence) => session.recordEvidence(evidence),
      evidenceById: (id) => session.evidenceById(id),
      withAdmittedAnalysis: withAdmittedAnalysis({ kind: "session", session }),
    },
  );
  registerServiceTools(
    server,
    {
      nativeFunctionMatching: {
        session,
        allowance: runtimeNativeMatchingAllowance(
          options.environment,
          server.analysisSettings?.read,
        ),
      },
    },
    {
      logger,
      recordEvidence: (evidence) => session.recordEvidence(evidence),
      withAdmittedAnalysis: withAdmittedAnalysis({ kind: "session", session }),
    },
  );
};

const missingAndroidAvailability = async (): Promise<ProviderAvailability> => ({
  status: "unavailable",
  code: "not_configured",
  reason: "No Android JADX analysis provider is configured.",
  remediation: UNCONFIGURED_JADX_REMEDIATION,
  diagnostics: { configured: false },
});
