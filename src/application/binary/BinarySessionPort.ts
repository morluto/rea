import type { Evidence } from "../../domain/evidence.js";
import type { EvidenceInspectionRecords } from "../../domain/evidenceRecordSummary.js";
import type { EspFlashSelection } from "../../domain/firmware/espFlashLocation.js";
import type { InvestigationRecordPort } from "../investigation/InvestigationRecordPort.js";
import type { RecoveryAdmission } from "../investigation/InvestigationRetention.js";
import type { ResetInvestigationReceipt } from "../../domain/investigationLifecycle.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { NativeLoadSelection } from "../../domain/rawBinary.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { AnalysisSnapshot } from "../../domain/analysisSnapshot.js";
import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import type { AnalysisProviderSelector } from "../../domain/providerSelection.js";
import type { AnalysisProviderCandidateStatus } from "./AnalysisProviderRegistry.js";
import type { BinarySessionDetail } from "../../contracts/sessionStatusContract.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { AnalysisCleanupRetry } from "../../domain/analysisErrorRecovery.js";
import type { Result } from "../../domain/result.js";
import type { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import type { AnalysisSnapshotLoader } from "./BinarySessionOpen.js";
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

/** Selection observed at the end of one serialized open attempt. */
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

/** A failure retains its original error and both selection receipts. */
export type BinaryOpenResult =
  | { readonly ok: true; readonly value: BinaryTarget }
  | {
      readonly ok: false;
      readonly error: AnalysisError;
      readonly selection: OpenSelectionReceipt;
      readonly targetAtCompletion: ReturnType<
        typeof binaryTargetSummary
      > | null;
      readonly providerIdAtCompletion: string | null;
    };

/** Target lifecycle used by CLI and MCP without exposing a concrete provider. */
export interface BinarySessionStatusOptions {
  readonly signal?: AbortSignal;
  readonly detail?: BinarySessionDetail;
  readonly refreshCandidates?: boolean;
}

export interface BinarySessionStatusSnapshot {
  readonly status: JsonValue;
  /** Selection-time facts for operation advice, including in summary mode. */
  readonly pendingProviderCandidates: readonly AnalysisProviderCandidateStatus[];
}

export interface BinarySessionPort
  extends AnalysisOperationPort, InvestigationRecordPort {
  retainedEvidenceCount(): number;
  /** Borrow the current immutable Evidence records without constructing a bundle. */
  recordsForAnalysis(): readonly Evidence[];
  evidenceInspectionRecords(): EvidenceInspectionRecords;
  readonly admitRecoveryObservation: RecoveryAdmission;
  /** Execute only against a positively ready, already-created provider client. */
  executeIfProviderReady(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: Pick<ExecutionOptions, "signal" | "selectorOrigin">,
  ): Promise<Result<AnalysisExecution, AnalysisError> | undefined>;
  /** Hold the active target binding through a complete composed operation. */
  withAdmittedAnalysis<Value>(
    operationName: string,
    signal: AbortSignal | undefined,
    operation: (analysis: AnalysisOperationPort) => Promise<Value>,
  ): Promise<Result<Value, AnalysisError>>;
  /** Serialize an external mutation and retire any active target afterward. */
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
    options?: {
      readonly signal?: AbortSignal;
      readonly targetKind?: BinaryTarget["kind"];
      readonly loadSelection?: NativeLoadSelection;
      readonly espFlash?: EspFlashSelection;
      readonly snapshot?: AnalysisSnapshot;
      readonly loadSnapshot?: AnalysisSnapshotLoader;
      readonly providerId?: AnalysisProviderSelector;
    },
  ): Promise<BinaryOpenResult>;
  /** Open a resource-only app root without selecting or inventing an executable target. */
  openBundleResources(
    path: string,
    options?: Pick<ExecutionOptions, "signal">,
  ): Promise<Result<ResolvedAppBundleResourceRoot, AnalysisError>>;
  /**
   * `cleanupRetry` names the caller's same-session retry; the session binds it
   * to a failed close only while it retains that cleanup for the next close.
   */
  close(
    options?: Pick<ExecutionOptions, "progress"> & {
      readonly retainProviderDocuments?: boolean;
      readonly cleanupRetry?: AnalysisCleanupRetry;
    },
  ): Promise<Result<EngineCloseReport | null, AnalysisError>>;
  /** Seal runtime acquisition and release investigation state after successful cleanup. */
  dispose(
    options?: Pick<ExecutionOptions, "progress"> & {
      readonly retainProviderDocuments?: boolean;
    },
  ): Promise<Result<null, AnalysisError>>;
  /** Seal future acquisition/admission while previously admitted work drains. */
  beginShutdown(): void;
  /** Drain work, optionally checkpoint, and clear records without closing the active engine. */
  resetInvestigation(options?: {
    readonly savePath?: string;
    readonly overwrite?: boolean;
    readonly signal?: AbortSignal;
    /** Adapter-owned cleanup joins the drained transaction before clearing records. */
    readonly retryCleanup?: () => Promise<Result<null, AnalysisError>>;
  }): Promise<Result<ResetInvestigationReceipt, AnalysisError>>;
  /** Save a snapshot and close while excluding later provider requests. */
  closeWithSnapshot(
    path: string,
    overwrite: boolean,
    options?: Pick<ExecutionOptions, "progress"> & {
      readonly cleanupRetry?: AnalysisCleanupRetry;
    },
  ): Promise<Result<ClosedWithSnapshot, AnalysisError>>;
  /** Default complete detail; summary omits provider diagnostics and candidate capabilities. */
  status(options?: BinarySessionStatusOptions): Promise<JsonValue>;
  statusSnapshot(
    options?: BinarySessionStatusOptions,
  ): Promise<BinarySessionStatusSnapshot>;
  activeTarget(): BinaryTarget | undefined;
  /** What the session holds now, as session admission reads it. */
  sessionLane(): SessionLane;
  /** Create an isolated session over this session's auxiliary providers. */
  createManagedBinarySession?():
    | ManagedBinarySessionPort
    | Promise<ManagedBinarySessionPort>;
  /** Read a snapshot with failed descriptors retained for session cleanup retry. */
  readAnalysisSnapshot(
    path: string,
    signal?: AbortSignal,
  ): Promise<Result<AnalysisSnapshot, AnalysisError>>;
  exportAnalysisSnapshot(): Result<AnalysisSnapshot, AnalysisError>;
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

/** Narrow session interface required for one-shot managed provider execution. */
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
