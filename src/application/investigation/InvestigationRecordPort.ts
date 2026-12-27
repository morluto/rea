import type { Evidence } from "../../domain/evidence.js";
import type { EvidenceBundle } from "../../domain/evidenceBundle.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import type { UnknownRegistryError } from "../../domain/unknownRegistryError.js";
import type {
  RecordUnknownInput,
  ResidualUnknown,
  UnknownStatus,
  UpdateUnknownInput,
} from "../../domain/residualUnknown.js";
import type { Result } from "../../domain/result.js";

export interface EvidenceReader {
  hasEvidence(evidenceId: string): boolean;
  evidenceById(evidenceId: string): Evidence | undefined;
  evidenceForAnalysis(evidenceId: string): Evidence | undefined;
  immutableEvidenceBundle(): EvidenceBundle;
  exportEvidenceBundle(): EvidenceBundle;
}

export interface EvidenceWriter {
  recordEvidence(
    evidence: Evidence,
  ): Result<"added" | "duplicate", AnalysisError>;
}

export interface EvidenceUnknownWriter {
  recordEvidenceWithUnknown(
    evidence: Evidence,
    input: RecordUnknownInput,
  ): Result<ResidualUnknown | null, AnalysisError>;
}

export type UnknownPage = {
  readonly items: ResidualUnknown[];
  readonly total: number;
  readonly offset: number;
  readonly next_offset: number | null;
};

export interface UnknownQuery {
  readonly status?: UnknownStatus;
  readonly severity?: ResidualUnknown["severity"];
  readonly domain?: string;
  readonly offset?: number;
  readonly limit?: number;
}

export interface UnknownRegistryPort {
  recordUnknown(
    input: RecordUnknownInput,
  ): Result<ResidualUnknown, AnalysisError>;
  updateUnknown(
    input: UpdateUnknownInput,
  ): Result<ResidualUnknown, AnalysisError>;
  listUnknowns(
    filters?: Pick<UnknownQuery, "status" | "severity" | "domain">,
  ): ResidualUnknown[];
  listUnknownsPage(query?: UnknownQuery): UnknownPage;
  listUnknownsPageForRequest(
    query: UnknownQuery,
    signal: AbortSignal,
  ): Promise<Result<UnknownPage, AnalysisError>>;
  listUnresolvedUnknownIds(
    prefix: string,
    signal?: AbortSignal,
  ): Promise<string[]>;
  verifyUnknownResolution(unknownId: string): Result<
    {
      readonly valid: boolean;
      readonly truthVerified: boolean;
      readonly unknown: ResidualUnknown;
    },
    UnknownRegistryError
  >;
}

export interface EvidenceImportReceipt {
  readonly recordsAdded: number;
  readonly unknownsAdded: number;
  readonly totalRecords: number;
}

export interface InvestigationStatistics {
  readonly evidenceRecords: number;
  readonly unknownRevisions: number;
  readonly unknownHeads: number;
  readonly retainedRepresentationBytes: number;
  readonly maximumRepresentationBytes: number;
}

export interface InvestigationRecordPort
  extends
    EvidenceReader,
    EvidenceWriter,
    EvidenceUnknownWriter,
    UnknownRegistryPort {
  snapshotEvidenceBundle(
    operation: string,
    signal?: AbortSignal,
  ): Promise<Result<EvidenceBundle, AnalysisCancelledError>>;
  importEvidenceBundle(
    bundle: unknown,
  ): Result<EvidenceImportReceipt, AnalysisError>;
  importEvidenceBundle(
    bundle: unknown,
    signal: AbortSignal | undefined,
  ):
    | Result<EvidenceImportReceipt, AnalysisError>
    | Promise<Result<EvidenceImportReceipt, AnalysisError>>;
}
