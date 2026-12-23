import {
  projectArtifactIntegrityDetails,
  type ArtifactIntegrityDetails,
} from "./artifactIntegrity.js";
import {
  AnalysisError,
  type AnalysisErrorOptions,
  type ExclusiveLimitOrRemediation,
} from "./analysisErrorBase.js";
import type { ArtifactReaderLimitFact } from "./artifactReaderLimits.js";
import type { FixedAllowance } from "./fixedAllowanceRemediation.js";
import type { LimitRef } from "./parseFailure.js";

export type ArtifactLimitBoundary = "file-size" | "capacity" | "memory";

export interface ArtifactAdmissionLimit {
  readonly kind: "asar-header" | "asar-listing";
  readonly requiredBytes?: number;
  readonly maximumBytes: number;
  readonly source: "default" | "setting" | "runtime";
}

export const ARTIFACT_INTEGRITY_CHECKS = [
  "foreign-entry",
  "entry-metadata",
  "container-identity",
  "admitted-identity",
  "unpacked-entry-identity",
  "member-identity",
  "image-checksum",
  "read-coverage",
  "declared-size",
  "reader-ownership",
  "declared-digest",
  "layout-consistency",
  "reconstruction",
  "inventory-node",
  "output-readback",
  "output-lifecycle",
  "traversal-coverage",
] as const;
export type ArtifactIntegrityCheck = (typeof ARTIFACT_INTEGRITY_CHECKS)[number];

const INTEGRITY_CHECK_MEANS_CHANGED = {
  "foreign-entry": false,
  "entry-metadata": false,
  "container-identity": true,
  "admitted-identity": false,
  "unpacked-entry-identity": true,
  "member-identity": true,
  "image-checksum": false,
  "read-coverage": true,
  "declared-size": false,
  "reader-ownership": false,
  "declared-digest": false,
  "layout-consistency": false,
  reconstruction: false,
  "inventory-node": false,
  "output-readback": false,
  "output-lifecycle": false,
  "traversal-coverage": true,
} as const satisfies Readonly<Record<ArtifactIntegrityCheck, boolean>>;

export const integrityCheckMeansChanged = (
  check: ArtifactIntegrityCheck | undefined,
): boolean => check !== undefined && INTEGRITY_CHECK_MEANS_CHANGED[check];

export class ArtifactOperationError extends AnalysisError {
  readonly _tag = "ArtifactOperationError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;
  readonly admission: ArtifactAdmissionLimit | undefined;
  readonly boundary: ArtifactLimitBoundary | undefined;
  readonly readerLimit: ArtifactReaderLimitFact | undefined;
  readonly parserLimit: LimitRef | undefined;
  readonly fixedAllowance: FixedAllowance | undefined;
  readonly integrityCheck: ArtifactIntegrityCheck | undefined;

  constructor(
    readonly operation: string,
    readonly reason:
      | "limit"
      | "cancelled"
      | "integrity"
      | "path"
      | "unavailable"
      | "io",
    readonly artifactDetails?: ArtifactIntegrityDetails,
    readonly detail?: string,
    options?: ExclusiveLimitOrRemediation & {
      readonly userMessage?: string;
      readonly admission?: ArtifactAdmissionLimit;
      readonly boundary?: ArtifactLimitBoundary;
      readonly readerLimit?: ArtifactReaderLimitFact;
      readonly parserLimit?: LimitRef;
      readonly fixedAllowance?: FixedAllowance;
      readonly integrityCheck?: ArtifactIntegrityCheck;
    },
  ) {
    super(artifactFailureMessage(operation, reason, artifactDetails), options);
    this.admission = options?.admission;
    this.boundary = options?.boundary;
    this.readerLimit = options?.readerLimit;
    this.parserLimit = options?.parserLimit;
    this.fixedAllowance = options?.fixedAllowance;
    this.integrityCheck = options?.integrityCheck;
    this.remediationAction = options?.remediationAction;
    this.userMessage =
      options?.userMessage ??
      (options?.admission === undefined ? undefined : detail);
  }
}

const artifactFailureMessage = (
  operation: string,
  reason: string,
  details?: ArtifactIntegrityDetails,
): string => {
  const message = `Artifact ${operation} failed: ${reason}`;
  if (details === undefined) return message;
  const { logical_path, ...facts } = projectArtifactIntegrityDetails(details);
  const description = Object.entries(facts)
    .map(([key, value]) => `${key}=${String(value ?? "unavailable")}`)
    .join(", ");
  return `${message} at ${logical_path} (${description})`;
};
