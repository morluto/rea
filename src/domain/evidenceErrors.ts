import {
  AnalysisError,
  type AnalysisErrorOptions,
  type AnalysisRelatedInputs,
} from "./analysisErrorBase.js";
import type { AnalysisInputIssue } from "./analysisErrorCore.js";

export interface PublishedEvidenceFile {
  readonly path: string;
  readonly bytes: number;
}

export interface PublishedEvidenceFileObservation {
  readonly path?: string;
  readonly bytes: number;
}

export class EvidenceIntegrityError extends AnalysisError {
  readonly _tag = "EvidenceIntegrityError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;
  readonly side: "left" | "right" | undefined;
  readonly issuePath: readonly (string | number)[] | undefined;
  readonly constraint: string | undefined;
  readonly remainingIssueCount: number | undefined;

  constructor(
    message: string,
    options?: AnalysisErrorOptions & {
      readonly userMessage?: string;
      readonly remediationAction?: string | undefined;
      readonly side?: "left" | "right";
      readonly issuePath?: readonly (string | number)[];
      readonly constraint?: string;
      readonly remainingIssueCount?: number;
    },
  ) {
    super(message, options);
    this.userMessage = options?.userMessage;
    this.remediationAction = options?.remediationAction;
    this.side = options?.side;
    this.issuePath = options?.issuePath;
    this.constraint = options?.constraint;
    this.remainingIssueCount = options?.remainingIssueCount;
  }
}

export const integrityError = (message: string): EvidenceIntegrityError =>
  new EvidenceIntegrityError(message, { userMessage: message });

export class AnalysisSnapshotMismatchError extends EvidenceIntegrityError {
  constructor(
    message: string,
    readonly bindingMismatch?: import("./analysisSnapshot.js").SnapshotBindingMismatch,
  ) {
    super(message);
  }
}

export class ResourceSnapshotMismatchError extends AnalysisSnapshotMismatchError {
  constructor(readonly operation: "import" | "export") {
    super(
      "Analysis snapshots do not apply to a resource-only app session because it has no executable identity or replay binding.",
    );
  }
}

export class EvidenceReferenceError extends EvidenceIntegrityError {
  readonly expected: string;
  readonly actual: string | null;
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

export type EvidenceFileDetectedKind = "analysis-snapshot" | "evidence-record";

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

export type EvidenceFileReason =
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
  | "io";

export interface HardlinkPublicationRecovery {
  readonly retry: "change_first";
  readonly remediationAction: string;
  readonly related?: AnalysisRelatedInputs;
}

export const hardlinkPublicationRecovery = (
  recovery: HardlinkPublicationRecovery,
  text: (value: string) => string = (value) => value,
): HardlinkPublicationRecovery => {
  const keep = (
    values: readonly string[] | undefined,
  ): readonly string[] | undefined => {
    const retained = values?.filter((value) => text(value) === value);
    return retained?.length ? retained : undefined;
  };
  const parameters = keep(recovery.related?.parameters);
  const operations = keep(recovery.related?.operations);
  const providers = keep(recovery.related?.providers);
  return {
    retry: recovery.retry,
    remediationAction: text(recovery.remediationAction),
    ...(parameters === undefined &&
    operations === undefined &&
    providers === undefined
      ? {}
      : {
          related: {
            ...(parameters === undefined ? {} : { parameters }),
            ...(operations === undefined ? {} : { operations }),
            ...(providers === undefined ? {} : { providers }),
          },
        }),
  };
};

export type EvidenceFileFailure =
  | {
      readonly reason: "hardlink-publication-refused";
      readonly recovery: HardlinkPublicationRecovery;
    }
  | {
      readonly reason: Exclude<
        EvidenceFileReason,
        "hardlink-publication-refused"
      >;
    };

export type EvidenceFileErrorOptions = AnalysisErrorOptions & {
  readonly path?: string;
  readonly published?: PublishedEvidenceFileObservation;
  readonly userMessage?: string;
  readonly remediationAction?: string;
  readonly contentIssues?: readonly AnalysisInputIssue[];
  readonly systemCode?: EvidenceFileSystemCode;
  readonly detectedKind?: EvidenceFileDetectedKind;
};

type EvidenceFileErrorArguments =
  | [
      operation: "write",
      reason: "hardlink-publication-refused",
      options: EvidenceFileErrorOptions & {
        readonly recovery: HardlinkPublicationRecovery;
      },
    ]
  | [
      operation: "read" | "write",
      reason: Exclude<EvidenceFileReason, "hardlink-publication-refused">,
      options?: EvidenceFileErrorOptions & { readonly recovery?: never },
    ];

export class EvidenceFileError extends AnalysisError {
  readonly _tag = "EvidenceFileError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;

  readonly operation: "read" | "write";
  readonly fileFailure: EvidenceFileFailure;
  readonly reason: EvidenceFileReason;
  readonly path: string | undefined;
  readonly published: PublishedEvidenceFileObservation | undefined;
  readonly contentIssues: readonly AnalysisInputIssue[] | undefined;
  readonly systemCode: EvidenceFileSystemCode | undefined;
  readonly detectedKind: EvidenceFileDetectedKind | undefined;

  constructor(...args: EvidenceFileErrorArguments) {
    const [operation, reason, options] = args;
    super(`Evidence bundle ${operation} failed: ${reason}`, options);
    this.operation = operation;
    this.fileFailure = Object.freeze(
      args[1] === "hardlink-publication-refused"
        ? { reason: args[1], recovery: args[2].recovery }
        : { reason: args[1] },
    );
    this.reason = this.fileFailure.reason;
    this.path = options?.path;
    this.published = options?.published;
    this.userMessage = options?.userMessage;
    this.remediationAction = options?.remediationAction;
    this.contentIssues = options?.contentIssues;
    this.systemCode = options?.systemCode;
    this.detectedKind = options?.detectedKind;
  }
}
