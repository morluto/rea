import type { Evidence } from "../../domain/evidence.js";
import type { EvidenceRecordLookup } from "../../domain/evidenceRecordSummary.js";
import type { InvestigationRecordPort } from "../investigation/InvestigationRecordPort.js";
import type { RecoveryAdmission } from "../investigation/InvestigationRetention.js";
import type { ResetInvestigationReceipt } from "../../domain/investigationLifecycle.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { AnalysisSnapshot } from "../../domain/analysisSnapshot.js";
import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import type { BinarySessionStatusOptions } from "./BinarySessionStatus.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { AnalysisCleanupRetry } from "../../domain/analysisErrorRecovery.js";
import type { Result } from "../../domain/result.js";
import type { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import type { BinarySessionOpenOptions } from "./BinarySessionOpen.js";
import type { WorkflowSnapshotRecordInput } from "./BinarySessionRecords.js";
import type { ResolvedAppBundleResourceRoot } from "../../domain/apple/bundleResourceRoot.js";
import type { binaryTargetSummary } from "./BinaryTargetSummary.js";
import type { SessionLane } from "./sessionAdmission.js";

import type {
  AnalysisExecution,
  AnalysisOperation,
  AnalysisOperationPort,
  ExecutionOptions,
  ProviderIdentity,
} from "../../ports/AnalysisProvider.js";

import type {
  ClosedWithSnapshot,
  EngineCloseReport,
} from "../../domain/engineCloseReport.js";

export type OpenSelectionReceipt =
  | {
      readonly kind: "binary";
      readonly path: string;
      readonly sha256: string;
      readonly caller_input_path?: string;
    }
  | {
      readonly kind: "resources";
      readonly path: string;
      readonly caller_path: string;
    }
  | { readonly kind: "none" };

export interface AnalysisStartReport {
  readonly state: "preparing" | "ready" | "failed";
  readonly providerId: string;
  readonly error?: AnalysisError;
}

export type BinaryOpenResult =
  | {
      readonly ok: true;
      readonly value: BinaryTarget;
      readonly analysisStart?: AnalysisStartReport;
    }
  | {
      readonly ok: false;
      readonly error: AnalysisError;
      readonly selection: OpenSelectionReceipt;
      readonly targetAtCompletion: ReturnType<
        typeof binaryTargetSummary
      > | null;
      readonly providerIdAtCompletion: string | null;
    };

export interface BinarySessionPort
  extends AnalysisOperationPort, InvestigationRecordPort, EvidenceRecordLookup {
  recordsForAnalysis(): readonly Evidence[];
  readonly admitRecoveryObservation: RecoveryAdmission;
  withReadyProviderResult<Value>(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    project: (
      execution: AnalysisExecution,
      signal: AbortSignal,
    ) => Promise<Value>,
    options?: Pick<ExecutionOptions, "signal" | "selectorOrigin">,
  ): Promise<Result<Value, AnalysisError> | undefined>;
  withAdmittedAnalysis<Value>(
    operationName: string,
    signal: AbortSignal | undefined,
    operation: (analysis: AnalysisOperationPort) => Promise<Value>,
  ): Promise<Result<Value, AnalysisError>>;
  withAdmittedExternalMutation<Value>(
    _path: string | undefined,
    signal: AbortSignal | undefined,
    operation: () => Promise<Result<Value, AnalysisError>>,
    completionFailure: (
      value: Result<Value, AnalysisError>,
      error: AnalysisError,
    ) => AnalysisError,
    operationName?: string,
    cleanupRecovery?: (
      failure: AnalysisError | undefined,
    ) => Promise<Result<null, AnalysisError>>,
  ): Promise<Result<Result<Value, AnalysisError>, AnalysisError>>;
  open(
    path: string,
    options?: Readonly<BinarySessionOpenOptions>,
  ): Promise<BinaryOpenResult>;
  openBundleResources(
    path: string,
    options?: Pick<ExecutionOptions, "signal">,
  ): Promise<Result<ResolvedAppBundleResourceRoot, AnalysisError>>;
  close(
    options?: Pick<ExecutionOptions, "progress"> & {
      readonly retainProviderDocuments?: boolean;
      readonly cleanupRetry?: AnalysisCleanupRetry;
    },
  ): Promise<Result<EngineCloseReport | null, AnalysisError>>;
  dispose(
    options?: Pick<ExecutionOptions, "progress"> & {
      readonly retainProviderDocuments?: boolean;
    },
  ): Promise<Result<null, AnalysisError>>;
  beginShutdown(): void;
  resetInvestigation(options?: {
    readonly savePath?: string;
    readonly overwrite?: boolean;
    readonly signal?: AbortSignal;
    readonly retryCleanup?: () => Promise<Result<null, AnalysisError>>;
  }): Promise<Result<ResetInvestigationReceipt, AnalysisError>>;
  closeWithSnapshot(
    path: string,
    overwrite: boolean,
    options?: Pick<ExecutionOptions, "progress" | "signal"> & {
      readonly cleanupRetry?: AnalysisCleanupRetry;
    },
  ): Promise<Result<ClosedWithSnapshot, AnalysisError>>;
  status(options?: BinarySessionStatusOptions): Promise<JsonValue>;
  activeTarget(): BinaryTarget | undefined;
  sessionLane(): SessionLane;
  createManagedBinarySession?():
    | ManagedBinarySessionPort
    | Promise<ManagedBinarySessionPort>;
  readAnalysisSnapshot(
    path: string,
    signal?: AbortSignal,
  ): Promise<Result<AnalysisSnapshot, AnalysisError>>;
  exportAnalysisSnapshot(
    ownership?: "immutable",
  ): Result<AnalysisSnapshot, AnalysisError>;
  prepareAnalysisSnapshot(
    operation: string,
    signal?: AbortSignal,
  ): Promise<Result<AnalysisSnapshot, AnalysisError>>;
  importAnalysisSnapshot(
    snapshot: AnalysisSnapshot,
  ): Result<number, AnalysisError>;
  providerIdentity(operation?: AnalysisOperation): ProviderIdentity;
  analysisProfile(
    operation?: AnalysisOperation,
  ): AnalysisProfileCommitment | undefined;
  allowsSnapshotReplay(operation: AnalysisOperation): boolean;
  recordWorkflowSnapshot(
    input: WorkflowSnapshotRecordInput,
  ): Result<null, EvidenceIntegrityError>;
  onAvailabilityChanged?(listener: () => void | Promise<void>): () => void;
  onAnalysisSnapshotChanged?(listener: () => void | Promise<void>): () => void;
}

export interface ManagedBinarySessionPort extends Pick<
  BinarySessionPort,
  "open" | "execute" | "close"
> {
  executeForDirectObservation?(
    operation: AnalysisOperation,
    parameters?: Readonly<Record<string, JsonValue>>,
    recoveryParameters?: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
}
