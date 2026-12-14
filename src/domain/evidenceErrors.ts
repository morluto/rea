import {
  AnalysisError,
  type AnalysisErrorOptions,
} from "./analysisErrorBase.js";
import type { AnalysisInputIssue } from "./analysisErrorCore.js";

/** Receipt retained when publication succeeded but staging cleanup did not. */
export interface PublishedEvidenceFile {
  readonly path: string;
  readonly bytes: number;
}

/** Publication completion survives an explicitly excluded path identity. */
export interface PublishedEvidenceFileObservation {
  readonly path?: string;
  readonly bytes: number;
}

/** Evidence identity, schema, or bundle manifests failed integrity checks. */
export class EvidenceIntegrityError extends AnalysisError {
  readonly _tag = "EvidenceIntegrityError";
  override readonly userMessage: string | undefined;
  /** For a two-sided comparison input, the side whose Evidence failed. */
  readonly side: "left" | "right" | undefined;
  /** The first failing location inside that Evidence or its result, when schema-located. */
  readonly issuePath: readonly (string | number)[] | undefined;
  /** The constraint a schema refinement named on that first issue. */
  readonly constraint: string | undefined;
  /** Schema issues after the first, which the message only summarizes. */
  readonly remainingIssueCount: number | undefined;

  constructor(
    message: string,
    options?: AnalysisErrorOptions & {
      readonly userMessage?: string;
      readonly side?: "left" | "right";
      readonly issuePath?: readonly (string | number)[];
      readonly constraint?: string;
      readonly remainingIssueCount?: number;
    },
  ) {
    super(message, options);
    this.userMessage = options?.userMessage;
    this.side = options?.side;
    this.issuePath = options?.issuePath;
    this.constraint = options?.constraint;
    this.remainingIssueCount = options?.remainingIssueCount;
  }
}

/** Publish the same integrity diagnostic to the caller. */
export const integrityError = (message: string): EvidenceIntegrityError =>
  new EvidenceIntegrityError(message, { userMessage: message });

/** A valid snapshot belongs to a different target, provider, or analysis profile. */
export class AnalysisSnapshotMismatchError extends EvidenceIntegrityError {
  constructor(
    message: string,
    readonly bindingMismatch?: import("./analysisSnapshot.js").SnapshotBindingMismatch,
  ) {
    super(message);
  }
}

/** A resource session cannot import or export a binary analysis snapshot. */
export class ResourceSnapshotMismatchError extends AnalysisSnapshotMismatchError {
  constructor(readonly operation: "import" | "export") {
    super(
      "Analysis snapshots do not apply to a resource-only app session because it has no executable identity or replay binding.",
    );
  }
}

/** A session Evidence reference is missing or has the wrong semantic identity. */
export class EvidenceReferenceError extends EvidenceIntegrityError {
  readonly expected: string;
  readonly actual: string | null;
  /** Set when the consuming workflow requires retained closure. */
  readonly referenceScope: "retained-closure" | undefined;

  constructor(
    readonly evidenceId: string,
    readonly reason:
      | "missing"
      | "wrong_operation"
      | "wrong_predicate"
      | "identity_mismatch",
    options: AnalysisErrorOptions & {
      readonly expected: string;
      readonly actual: string | null;
      readonly referenceScope?: "retained-closure" | undefined;
    },
  ) {
    super(`Evidence reference ${reason}: ${evidenceId}`, options);
    this.expected = options.expected;
    this.actual = options.actual;
    this.referenceScope = options.referenceScope;
  }
}

/** Evidence bundle filesystem access failed within the configured policy. */
/** A recognized file kind supplied where a different Evidence input is required. */
export type EvidenceFileDetectedKind = "analysis-snapshot" | "evidence-record";

/** Recovery offered by a caller that exposes an explicit overwrite choice. */
export interface EvidencePublicationRecovery {
  readonly operation: string;
}

export type EvidenceFileSystemCode =
  | "EFBIG"
  | "ENOSPC"
  | "EDQUOT"
  | "EPERM"
  | "ENOTSUP"
  | "EOPNOTSUPP"
  | "ENOSYS"
  | "EXDEV";

export class EvidenceFileError extends AnalysisError {
  readonly _tag = "EvidenceFileError";
  override readonly userMessage: string | undefined;

  /** Caller-selected path that failed, resolved against the working directory. */
  readonly path: string | undefined;
  /** Present only when a write committed before cleanup failed. */
  readonly published: PublishedEvidenceFileObservation | undefined;
  /** Schema issues relative to the selected file's JSON root, never the request envelope. */
  readonly contentIssues: readonly AnalysisInputIssue[] | undefined;
  readonly systemCode: EvidenceFileSystemCode | undefined;
  readonly overwriteRecovery: EvidencePublicationRecovery | undefined;
  /** For `wrong-kind`: the recognized kind the file holds instead, when known. */
  readonly detectedKind: EvidenceFileDetectedKind | undefined;

  constructor(
    readonly operation: "read" | "write",
    readonly reason:
      | "not-file"
      | "exists"
      | "destination-changed"
      | "wrong-kind"
      | "invalid-json"
      | "missing"
      | "path-limit"
      | "storage-limit"
      | "hardlink-publication-refused"
      | "symlink-traversal"
      | "io",
    options?: AnalysisErrorOptions & {
      readonly path?: string;
      readonly published?: PublishedEvidenceFileObservation;
      readonly userMessage?: string;
      readonly contentIssues?: readonly AnalysisInputIssue[];
      readonly systemCode?: EvidenceFileSystemCode;
      readonly overwriteRecovery?: EvidencePublicationRecovery;
      readonly detectedKind?: EvidenceFileDetectedKind;
    },
  ) {
    super(`Evidence bundle ${operation} failed: ${reason}`, options);
    this.path = options?.path;
    this.published = options?.published;
    this.userMessage = options?.userMessage;
    this.contentIssues = options?.contentIssues;
    this.systemCode = options?.systemCode;
    this.overwriteRecovery = options?.overwriteRecovery;
    this.detectedKind = options?.detectedKind;
  }
}
