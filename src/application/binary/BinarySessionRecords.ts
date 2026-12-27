import type {
  EvidenceInspectionRecords,
  EvidenceMembershipSnapshot,
  EvidenceOperationInspection,
} from "../../domain/evidenceRecordSummary.js";
import { bindSnapshotReplayExecution } from "./SessionEvidenceReuse.js";
import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import { analysisProfilesEqual } from "../../domain/analysisProfile.js";
import type { AnalysisSnapshot } from "../../domain/analysisSnapshot.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { Evidence } from "../../domain/evidence.js";
import type { EvidenceBundle } from "../../domain/evidenceBundle.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { NoBinaryOpenError } from "../../domain/configurationErrors.js";
import {
  evidenceBundleForTarget,
  evidenceBundleForTargetSteps,
} from "../../domain/evidenceBundle.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import {
  EvidenceIntegrityError,
  AnalysisSnapshotMismatchError,
} from "../../domain/evidenceErrors.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { InvestigationStatistics } from "../../domain/investigationLifecycle.js";
import {
  AnalysisCapabilityUnavailableError,
  cancelledBy,
  isAborted,
  OwnerCancellation,
} from "../../domain/analysisErrorCore.js";
import type { UnknownRegistryError } from "../../domain/unknownRegistryError.js";
import type {
  RecordUnknownInput,
  ResidualUnknown,
  UnknownStatus,
  UpdateUnknownInput,
} from "../../domain/residualUnknown.js";
import type {
  EvidenceImportReceipt,
  UnknownPage,
  UnknownQuery,
} from "../investigation/InvestigationRecordPort.js";
import { err, ok, type Result } from "../../domain/result.js";
import type {
  AnalysisExecution,
  AnalysisOperation,
  ExecutionOptions,
  RetainedResourceScope,
} from "../../ports/AnalysisProvider.js";
import {
  AnalysisSnapshotCache,
  replaysOnlyFromImportedSnapshot,
} from "./AnalysisSnapshotCache.js";
import { InvestigationRecords } from "../investigation/InvestigationRecords.js";
import { overwriteExceptOpenTarget } from "./openTargetOverwrite.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  type TextWriteCancellation,
} from "../../resources/index.js";
import { bindRegularFileCleanup } from "../../process/RegularFileRead.js";
import {
  writeAnalysisSnapshot as writeSnapshotFile,
  readAnalysisSnapshot as readSnapshotFile,
} from "./AnalysisSnapshotFiles.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { workflowAnalysisProfile } from "../WorkflowAnalysisProfile.js";
import {
  hasOnlyProfilelessNativeDispatchEntries,
  profilelessSnapshotMismatch,
} from "./ProfilelessNativeWorkflowSnapshot.js";

const invalidatedSnapshot = (reason: string) =>
  new EvidenceIntegrityError(reason, {
    userMessage: `${reason}. Export session observations through export_evidence_bundle if needed. Close the active target without saving a snapshot, then reopen it before importing or saving a snapshot.`,
  });

const snapshotUnavailable = (reason: string) =>
  new AnalysisCapabilityUnavailableError(
    "rea",
    "export_analysis_snapshot",
    reason,
    {
      userMessage: `Analysis snapshot unavailable: ${reason}`,
      remediationAction:
        "Export session observations with export_evidence_bundle if needed, or call close_binary without snapshot_path to close the session.",
    },
  );

export interface ActiveAnalysisBinding {
  readonly target: BinaryTarget;
  readonly profile: AnalysisProfileCommitment | null;
  readonly profilelessWorkflowProfile?: AnalysisProfileCommitment;
}

interface SnapshotExportBinding {
  readonly target: BinaryTarget;
  readonly profile: AnalysisProfileCommitment;
}

export interface WorkflowSnapshotRecordInput {
  readonly operation: AnalysisOperation;
  readonly bindingProfile: AnalysisProfileCommitment;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly execution: Parameters<
    AnalysisSnapshotCache["recordWorkflow"]
  >[0]["execution"];
}

export abstract class BinarySessionRecords {
  readonly #records: InvestigationRecords;
  protected readonly fileResources = new ArtifactResourceScope();

  readonly resourceScope: RetainedResourceScope = {
    retain: (owner, resource) =>
      this.fileResources.retain({
        kind: "lease",
        resource,
        lease: { release: () => owner.close() },
      }),
    run: (operation) => this.fileResources.run(operation),
  };

  protected get hasPendingFileResources(): boolean {
    return this.fileResources.hasPending;
  }
  readonly #snapshot = new AnalysisSnapshotCache();
  #snapshotInvalidated = false;
  #investigationDisposed = false;
  readonly #snapshotListeners = new Set<() => void | Promise<void>>();

  constructor(records: InvestigationRecords = new InvestigationRecords()) {
    this.#records = records;
  }

  onAnalysisSnapshotChanged(listener: () => void | Promise<void>): () => void {
    this.#snapshotListeners.add(listener);
    return () => this.#snapshotListeners.delete(listener);
  }

  recordEvidence(
    evidence: Evidence,
  ): Result<"added" | "duplicate", AnalysisError> {
    if (this.#investigationDisposed)
      return err(cancelledBy("record_evidence", OwnerCancellation.ownerClosed));
    const recorded = this.#records.recordEvidenceWithMetadata(evidence);
    if (!recorded.ok) return recorded;
    this.#snapshot.refreshEvidenceMetadata(recorded.value.replacements);
    if (
      recorded.value.disposition === "added" ||
      recorded.value.replacements.length > 0
    )
      this.#emitSnapshotChanged();
    return ok(recorded.value.disposition);
  }

  admitRecoveryObservation(
    input: unknown,
    operation: string,
    additional: {
      readonly valueBytes: number;
      readonly serializedUtf16Bytes: number;
    },
  ): Result<void, AnalysisError> {
    return this.#records.admitRecoveryObservation(input, operation, additional);
  }

  hasEvidence(evidenceId: string): boolean {
    return this.#records.hasEvidence(evidenceId);
  }

  evidenceById(evidenceId: string): Evidence | undefined {
    return this.#records.evidenceById(evidenceId);
  }

  evidenceForAnalysis(evidenceId: string): Evidence | undefined {
    return this.#records.evidenceForAnalysis(evidenceId);
  }

  recordsForAnalysis(): readonly Evidence[] {
    return this.#records.recordsForAnalysis();
  }

  exportEvidenceBundle(): EvidenceBundle {
    return this.#records.exportEvidenceBundle();
  }

  evidenceInspectionRecords(operation?: string): EvidenceInspectionRecords {
    return this.#records.evidenceInspectionRecords(operation);
  }

  evidenceInspectionRecordsSteps(
    checkpoint: () => boolean,
  ): Generator<void, EvidenceInspectionRecords> {
    return this.#records.evidenceInspectionRecordsSteps(checkpoint);
  }

  evidenceOperationInspectionSteps(
    operation: string,
    checkpoint: () => boolean,
  ): Generator<void, EvidenceOperationInspection> {
    return this.#records.evidenceOperationInspectionSteps(
      operation,
      checkpoint,
    );
  }

  captureEvidenceMembership(): EvidenceMembershipSnapshot {
    return this.#records.captureEvidenceMembership();
  }

  ownsEvidenceMembership(records: readonly Evidence[]): boolean {
    return this.#records.ownsEvidenceMembership(records);
  }

  immutableEvidenceBundle(): EvidenceBundle {
    return this.#records.immutableEvidenceBundle();
  }

  snapshotEvidenceBundle(operation: string, signal?: AbortSignal) {
    return this.#records.snapshotEvidenceBundle(operation, signal);
  }

  readAnalysisSnapshot(path: string, signal?: AbortSignal) {
    return readSnapshotFile(path, signal, this.fileResources);
  }

  writeAnalysisSnapshot(
    snapshot: AnalysisSnapshot,
    path: string,
    overwrite: boolean,
    cancellation?: TextWriteCancellation,
  ): Promise<
    Result<{ readonly path: string; readonly bytes: number }, AnalysisError>
  > {
    return writeSnapshotFile(
      snapshot,
      path,
      overwriteExceptOpenTarget(
        overwrite,
        this.activeAnalysisBinding()?.target,
      ),
      this.fileResources,
      { recovery: { operation: "close_binary" }, cancellation },
    );
  }

  async closeFileResources(): Promise<Result<null, AnalysisError>> {
    try {
      await this.fileResources.retryCleanup();
      return ok(null);
    } catch (cause: unknown) {
      const observation = ArtifactReaderFailure.cleanupObservation(
        cause,
        "analysis session files",
      );
      const error = new ProviderCleanupError(
        "rea",
        observation.resources,
        { reason: observation.reason },
        { cause, operation: "close_binary" },
      );
      bindRegularFileCleanup(cause, error);
      return err(error);
    }
  }

  importEvidenceBundle(
    bundle: unknown,
  ): Result<EvidenceImportReceipt, AnalysisError>;
  importEvidenceBundle(
    bundle: unknown,
    signal: AbortSignal | undefined,
  ):
    | Result<EvidenceImportReceipt, AnalysisError>
    | Promise<Result<EvidenceImportReceipt, AnalysisError>>;
  importEvidenceBundle(
    bundle: unknown,
    signal?: AbortSignal,
  ):
    | Result<EvidenceImportReceipt, AnalysisError>
    | Promise<Result<EvidenceImportReceipt, AnalysisError>> {
    if (this.#investigationDisposed)
      return err(
        cancelledBy("import_evidence_bundle", OwnerCancellation.ownerClosed),
      );
    return signal === undefined
      ? this.#completeEvidenceImport(this.#records.mergeEvidenceBundle(bundle))
      : this.#importEvidenceBundleForRequest(bundle, signal);
  }

  async #importEvidenceBundleForRequest(
    bundle: unknown,
    signal: AbortSignal,
  ): Promise<Result<EvidenceImportReceipt, AnalysisError>> {
    const steps = this.#records.mergeEvidenceBundleSteps(bundle);
    try {
      while (!signal.aborted && !this.#investigationDisposed) {
        const step = steps.next();
        if (step.done) return this.#completeEvidenceImport(step.value);
        await dispatchQueuedInterrupts();
      }
      return err(
        cancelledBy(
          "import_evidence_bundle",
          signal.aborted ? signal : OwnerCancellation.ownerClosed,
        ),
      );
    } finally {
      steps.return(undefined as never);
    }
  }

  #completeEvidenceImport(
    imported: ReturnType<InvestigationRecords["mergeEvidenceBundle"]>,
  ): Result<EvidenceImportReceipt, AnalysisError> {
    if (!imported.ok) return imported;
    this.#snapshot.refreshEvidenceMetadata(imported.value.replacements);
    if (imported.value.changed) this.#emitSnapshotChanged();
    return ok({
      recordsAdded: imported.value.recordsAdded,
      unknownsAdded: imported.value.unknownsAdded,
      totalRecords: this.#records.statistics().evidenceRecords,
    });
  }

  protected abstract activeAnalysisBinding(): ActiveAnalysisBinding | undefined;

  exportAnalysisSnapshot(
    ownership?: "immutable",
  ): Result<AnalysisSnapshot, AnalysisError> {
    const binding = this.snapshotExportBinding();
    if (!binding.ok) return binding;
    const { target, profile } = binding.value;
    const evidence = evidenceBundleForTarget(
      this.immutableEvidenceBundle(),
      target.sha256,
      "immutable",
    );
    return this.#snapshot.export(target, profile, evidence, ownership);
  }

  async prepareAnalysisSnapshot(
    operation: string,
    signal?: AbortSignal,
  ): Promise<Result<AnalysisSnapshot, AnalysisError>> {
    const binding = this.snapshotExportBinding();
    if (!binding.ok) return binding;
    const evidence = await this.snapshotEvidenceBundle(operation, signal);
    if (!evidence.ok) return evidence;
    const { target, profile } = binding.value;
    const steps = evidenceBundleForTargetSteps(
      evidence.value,
      target.sha256,
      "immutable",
      signal !== undefined,
    );
    try {
      while (!isAborted(signal)) {
        const step = steps.next();
        if (step.done) {
          if (isAborted(signal)) break;
          return this.#snapshot.export(
            target,
            profile,
            step.value,
            "immutable",
          );
        }
        await dispatchQueuedInterrupts();
      }
      return err(cancelledBy(operation, signal));
    } finally {
      steps.return(undefined as never);
    }
  }

  protected snapshotExportBinding(): Result<
    SnapshotExportBinding,
    AnalysisError
  > {
    const active = this.activeAnalysisBinding();
    if (this.#snapshotInvalidated)
      return err(
        invalidatedSnapshot(
          "Analysis snapshots are unavailable because analysis metadata may have changed",
        ),
      );
    const target = active?.target;
    const profile =
      active?.profile ?? active?.profilelessWorkflowProfile ?? undefined;
    if (target !== undefined && profile === undefined)
      return err(
        snapshotUnavailable(
          "The active target has no provider analysis profile for a snapshot.",
        ),
      );
    if (
      active?.profile === null &&
      (target === undefined ||
        profile === undefined ||
        !this.#snapshot.matches(target, profile) ||
        this.#snapshot.entries().length !== 0 ||
        !hasOnlyProfilelessNativeDispatchEntries(
          this.#snapshot.workflowEntries(),
          profile,
        ))
    )
      return err(
        snapshotUnavailable(
          "The active session does not have a supported snapshot binding with replayable workflow observations for this target.",
        ),
      );
    if (target === undefined || profile === undefined)
      return err(new NoBinaryOpenError());
    return ok({ target, profile });
  }

  protected checkSnapshotEvidence(
    snapshot: AnalysisSnapshot,
  ): Result<null, AnalysisError> {
    return this.#records.checkEvidenceMerge(snapshot.evidence_bundle);
  }

  importAnalysisSnapshot(
    snapshot: AnalysisSnapshot,
  ): Result<number, AnalysisError> {
    if (this.#investigationDisposed)
      return err(
        cancelledBy("import_analysis_snapshot", OwnerCancellation.ownerClosed),
      );
    const active = this.activeAnalysisBinding();
    if (active !== undefined && this.#snapshotInvalidated)
      return err(
        invalidatedSnapshot(
          "Analysis snapshots cannot be imported because analysis metadata may have changed",
        ),
      );
    const profile = active?.profile ?? active?.profilelessWorkflowProfile;
    if (active?.profile === null) {
      const mismatch = profilelessSnapshotMismatch(
        snapshot,
        active.target,
        profile,
      );
      if (mismatch !== undefined)
        return err(
          new AnalysisSnapshotMismatchError(
            "Analysis snapshot is not bound to the active native dispatch reader",
            mismatch,
          ),
        );
    }
    const imported = this.#snapshot.import(
      snapshot,
      active === undefined
        ? undefined
        : profile === undefined
          ? undefined
          : { target: active.target, profile },
      (bundle) => {
        const imported = this.#records.mergeEvidenceBundle(bundle);
        if (!imported.ok) return imported;
        this.#snapshot.refreshEvidenceMetadata(imported.value.replacements);
        return ok(imported.value.recordsAdded);
      },
    );
    if (imported.ok) this.#emitSnapshotChanged();
    return imported;
  }

  protected snapshotMismatch(
    target: BinaryTarget,
    profile: AnalysisProfileCommitment | null,
  ) {
    return this.#snapshot.mismatch(target, profile ?? undefined);
  }

  protected selectSnapshot(
    target: BinaryTarget,
    profile: AnalysisProfileCommitment,
  ): void {
    this.#snapshot.select(target, profile);
    this.#emitSnapshotChanged();
  }

  protected lookupSnapshot(
    target: BinaryTarget,
    profile: AnalysisProfileCommitment,
    operation: AnalysisOperation,
    parameters: Readonly<
      Record<string, import("../../domain/jsonValue.js").JsonValue>
    >,
    context?: ExecutionOptions["snapshotContext"],
  ): AnalysisExecution | undefined {
    if (this.#snapshotInvalidated) return undefined;
    if (
      !this.#snapshot.holdsImportedSnapshot &&
      replaysOnlyFromImportedSnapshot(operation, parameters, context)
    )
      return undefined;
    const replay = this.#snapshot.lookup(
      target,
      profile,
      operation,
      parameters,
      (id) => this.evidenceForAnalysis(id),
    );
    if (replay?.evidenceId === undefined) return replay;
    const source = this.evidenceForAnalysis(replay.evidenceId);
    return source === undefined
      ? replay
      : bindSnapshotReplayExecution(replay, source);
  }

  protected snapshotRecordingRefusal(
    input: Parameters<AnalysisSnapshotCache["recordingRefusal"]>[0],
  ): string | undefined {
    return this.#snapshotInvalidated
      ? "a metadata write in this session invalidated its snapshot"
      : this.#snapshot.recordingRefusal(input);
  }

  protected recordSnapshot(
    input: Parameters<AnalysisSnapshotCache["record"]>[0],
  ): void {
    if (this.#snapshotInvalidated) return;
    this.#snapshot.record(input, (id) => this.evidenceForAnalysis(id));
    this.#emitSnapshotChanged();
  }

  recordWorkflowSnapshot(
    input: WorkflowSnapshotRecordInput,
  ): Result<null, EvidenceIntegrityError> {
    const active = this.activeAnalysisBinding();
    if (active === undefined)
      return err(
        new EvidenceIntegrityError(
          "Workflow snapshot entries require an active concrete provider profile",
        ),
      );
    if (this.#snapshotInvalidated) return ok(null);
    const profile = active.profile ?? active.profilelessWorkflowProfile;
    if (
      profile === undefined ||
      !analysisProfilesEqual(profile, input.bindingProfile) ||
      !analysisProfilesEqual(
        input.execution.analysisProfile,
        workflowAnalysisProfile(profile, input.operation),
      ) ||
      (active.profile === null &&
        input.operation !== "inspect_native_dispatch_metadata")
    )
      return err(
        new EvidenceIntegrityError(
          "Workflow snapshot entry does not match the active reader profile",
        ),
      );
    try {
      this.#snapshot.recordWorkflow({
        target: active.target,
        profile,
        ...input,
      });
      this.#emitSnapshotChanged();
      return ok(null);
    } catch (cause: unknown) {
      return err(
        new EvidenceIntegrityError(
          cause instanceof Error
            ? cause.message
            : "Workflow snapshot entry validation failed",
          { cause },
        ),
      );
    }
  }

  protected invalidateSnapshot(): void {
    this.#snapshot.clear();
    this.#snapshotInvalidated = true;
    this.#emitSnapshotChanged();
  }

  protected resetSnapshotInvalidation(): void {
    if (!this.#snapshotInvalidated) return;
    this.#snapshot.clear();
    this.#snapshotInvalidated = false;
    this.#emitSnapshotChanged();
  }

  protected clearSnapshot(): void {
    this.#snapshot.clear();
    this.#emitSnapshotChanged();
  }

  protected clearEngineRecords(): void {
    this.#snapshot.clear();
    this.#snapshotInvalidated = false;
    this.#emitSnapshotChanged();
  }

  protected clearInvestigationRecords(): void {
    this.#records.clear();
    this.clearSnapshot();
  }

  protected disposeInvestigationRecords(): void {
    this.#investigationDisposed = true;
    this.clearInvestigationRecords();
  }

  investigationStatistics(): InvestigationStatistics {
    const statistics = this.#records.statistics();
    return {
      evidence_records: statistics.evidenceRecords,
      unknown_revisions: statistics.unknownRevisions,
      unknown_heads: statistics.unknownHeads,
      retained_representation_bytes: statistics.retainedRepresentationBytes,
      maximum_representation_bytes: statistics.maximumRepresentationBytes,
      persistence: "memory",
    };
  }

  #emitSnapshotChanged(): void {
    for (const listener of this.#snapshotListeners) {
      try {
        const notification = listener();
        if (notification !== undefined)
          void notification.catch((cause: unknown) => {
            // best-effort cleanup: async observer notifications must not reject unhandled.
            void cause;
          });
      } catch (cause: unknown) {
        // External resource observers are best-effort; one callback must not
        // make a committed evidence mutation appear to fail.
        void cause;
      }
    }
  }

  recordUnknown(
    input: RecordUnknownInput,
  ): Result<ResidualUnknown, AnalysisError> {
    if (this.#investigationDisposed)
      return err(cancelledBy("record_unknown", OwnerCancellation.ownerClosed));
    const target = this.activeAnalysisBinding()?.target;
    const recorded = this.#records.recordUnknown(input, target);
    if (recorded.ok) this.#emitSnapshotChanged();
    return recorded;
  }

  recordEvidenceWithUnknown(
    evidence: Evidence,
    input: RecordUnknownInput,
  ): Result<ResidualUnknown | null, AnalysisError> {
    if (this.#investigationDisposed)
      return err(
        cancelledBy(
          "record_evidence_with_unknown",
          OwnerCancellation.ownerClosed,
        ),
      );
    const recorded = this.#records.recordEvidenceWithUnknown(evidence, input);
    if (recorded.ok) this.#emitSnapshotChanged();
    return recorded;
  }

  updateUnknown(
    input: UpdateUnknownInput,
  ): Result<ResidualUnknown, AnalysisError> {
    if (this.#investigationDisposed)
      return err(cancelledBy("update_unknown", OwnerCancellation.ownerClosed));
    const target = this.activeAnalysisBinding()?.target;
    const updated = this.#records.updateUnknown(input, target);
    if (updated.ok) this.#emitSnapshotChanged();
    return updated;
  }

  listUnknowns(
    filters: {
      readonly status?: UnknownStatus;
      readonly severity?: ResidualUnknown["severity"];
      readonly domain?: string;
    } = {},
  ): ResidualUnknown[] {
    return this.#records.listUnknowns(filters);
  }

  listUnknownsPage(query: UnknownQuery = {}): UnknownPage {
    return this.#records.listUnknownsPage(query);
  }

  listUnknownsPageForRequest(
    query: UnknownQuery,
    signal: AbortSignal,
  ): Promise<Result<UnknownPage, AnalysisError>> {
    return this.#records.listUnknownsPageForRequest(query, signal);
  }

  listUnresolvedUnknownIds(
    prefix: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    return this.#records.listUnresolvedUnknownIds(prefix, signal);
  }

  verifyUnknownResolution(unknownId: string): Result<
    {
      readonly valid: boolean;
      readonly truthVerified: boolean;
      readonly unknown: ResidualUnknown;
    },
    UnknownRegistryError
  > {
    return this.#records.verifyUnknownResolution(unknownId);
  }
}
