import type {
  EvidenceInspectionRecords,
  EvidenceMembershipSnapshot,
  EvidenceOperationInspection,
} from "../../domain/evidenceRecordSummary.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { Evidence } from "../../domain/evidence.js";
import type { EvidenceBundle } from "../../domain/evidenceBundle.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  RecordUnknownInput,
  ResidualUnknown,
  UpdateUnknownInput,
} from "../../domain/residualUnknown.js";
import type { Result } from "../../domain/result.js";
import {
  EvidenceLedger,
  type EvidenceImportDelta,
  type EvidenceRecordDelta,
} from "./EvidenceLedger.js";
import { unknownMutationEvidence } from "./UnknownEvidence.js";
import type {
  EvidenceReader,
  EvidenceWriter,
  EvidenceUnknownWriter,
  UnknownRegistryPort,
  UnknownPage,
  UnknownQuery,
  InvestigationStatistics,
} from "./InvestigationRecordPort.js";
import {
  admitInvestigationAuthentication,
  type InvestigationRetentionPolicy,
} from "./InvestigationRetention.js";

export class InvestigationRecords
  implements
    EvidenceReader,
    EvidenceWriter,
    EvidenceUnknownWriter,
    UnknownRegistryPort
{
  readonly #evidence: EvidenceLedger;

  constructor(
    private readonly retentionPolicy: InvestigationRetentionPolicy = {},
  ) {
    this.#evidence = new EvidenceLedger(retentionPolicy);
  }

  statistics(): InvestigationStatistics {
    return this.#evidence.statistics();
  }

  admitRecoveryObservation(
    input: unknown,
    operation: string,
    additional: {
      readonly valueBytes: number;
      readonly serializedUtf16Bytes: number;
    },
  ): Result<void, AnalysisError> {
    return admitInvestigationAuthentication(
      input,
      operation,
      this.retentionPolicy,
      additional,
    );
  }

  recordEvidence(
    evidence: Evidence,
  ): Result<"added" | "duplicate", AnalysisError> {
    return this.#evidence.record(evidence);
  }

  recordEvidenceWithMetadata(
    evidence: Evidence,
  ): Result<EvidenceRecordDelta, AnalysisError> {
    return this.#evidence.recordWithMetadata(evidence);
  }

  hasEvidence(evidenceId: string): boolean {
    return this.#evidence.has(evidenceId);
  }

  evidenceById(evidenceId: string): Evidence | undefined {
    return this.#evidence.get(evidenceId);
  }

  evidenceForAnalysis(evidenceId: string): Evidence | undefined {
    return this.#evidence.forAnalysis(evidenceId);
  }

  recordsForAnalysis(): readonly Evidence[] {
    return this.#evidence.recordsForAnalysis();
  }

  exportEvidenceBundle(): EvidenceBundle {
    return this.#evidence.export();
  }

  evidenceInspectionRecords(operation?: string): EvidenceInspectionRecords {
    return this.#evidence.evidenceInspectionRecords(operation);
  }

  evidenceInspectionRecordsSteps(
    checkpoint: () => boolean,
  ): Generator<void, EvidenceInspectionRecords> {
    return this.#evidence.evidenceInspectionRecordsSteps(checkpoint);
  }

  evidenceOperationInspectionSteps(
    operation: string,
    checkpoint: () => boolean,
  ): Generator<void, EvidenceOperationInspection> {
    return this.#evidence.evidenceOperationInspectionSteps(
      operation,
      checkpoint,
    );
  }

  ownsEvidenceMembership(records: readonly Evidence[]): boolean {
    return this.#evidence.ownsEvidenceMembership(records);
  }

  captureEvidenceMembership(): EvidenceMembershipSnapshot {
    return this.#evidence.captureEvidenceMembership();
  }

  immutableEvidenceBundle(): EvidenceBundle {
    return this.#evidence.immutableBundle();
  }

  snapshotEvidenceBundle(operation: string, signal?: AbortSignal) {
    return this.#evidence.snapshotBundle(operation, signal);
  }

  checkEvidenceMerge(bundle: EvidenceBundle): Result<null, AnalysisError> {
    return this.#evidence.checkImport(bundle);
  }

  mergeEvidenceBundle(
    bundle: unknown,
  ): Result<EvidenceImportDelta, AnalysisError> {
    return this.#evidence.import(bundle);
  }

  mergeEvidenceBundleSteps(
    bundle: unknown,
  ): Generator<void, Result<EvidenceImportDelta, AnalysisError>> {
    return this.#evidence.importSteps(bundle);
  }

  clear(): void {
    this.#evidence.clear();
  }

  recordUnknown(
    input: RecordUnknownInput,
    target?: BinaryTarget,
  ): Result<ResidualUnknown, AnalysisError> {
    const admitted = admitInvestigationAuthentication(
      input,
      "record_unknown",
      this.retentionPolicy,
    );
    if (!admitted.ok) return admitted;
    return this.#evidence.recordUnknown(
      input,
      unknownMutationEvidence(target, { operation: "record_unknown", input }),
    );
  }

  recordEvidenceWithUnknown(
    evidence: Evidence,
    input: RecordUnknownInput,
  ): Result<ResidualUnknown | null, AnalysisError> {
    const admitted = admitInvestigationAuthentication(
      input,
      "record_unknown",
      this.retentionPolicy,
    );
    if (!admitted.ok) return admitted;
    return this.#evidence.recordWithUnknown(
      evidence,
      input,
      unknownMutationEvidence(undefined, {
        operation: "record_unknown",
        input,
      }),
    );
  }

  updateUnknown(
    input: UpdateUnknownInput,
    target?: BinaryTarget,
  ): Result<ResidualUnknown, AnalysisError> {
    const admitted = admitInvestigationAuthentication(
      input,
      "update_unknown",
      this.retentionPolicy,
    );
    if (!admitted.ok) return admitted;
    const evidence = unknownMutationEvidence(target, {
      operation: "update_unknown",
      input,
    });
    return this.#evidence.updateUnknown(input, evidence);
  }

  listUnknowns(
    filters: Parameters<UnknownRegistryPort["listUnknowns"]>[0] = {},
  ): ResidualUnknown[] {
    return this.#evidence.listUnknowns(filters);
  }

  listUnknownsPage(query: UnknownQuery = {}): UnknownPage {
    return this.#evidence.listUnknownsPage(query);
  }

  listUnknownsPageForRequest(
    query: UnknownQuery,
    signal: AbortSignal,
  ): Promise<Result<UnknownPage, AnalysisError>> {
    return this.#evidence.listUnknownsPageForRequest(query, signal);
  }

  listUnresolvedUnknownIds(
    prefix: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    return this.#evidence.listUnresolvedUnknownIds(prefix, signal);
  }

  verifyUnknownResolution(unknownId: string) {
    return this.#evidence.verifyUnknownResolution(unknownId);
  }
}
