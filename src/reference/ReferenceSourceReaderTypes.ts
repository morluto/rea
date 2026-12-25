import type { Result } from "../domain/result.js";
import type { AnalysisCleanupObservation } from "../domain/analysisErrorBase.js";

export type ReferenceSourceEntryKind =
  | "file"
  | "directory"
  | "symlink"
  | "other";

export type ReferenceSourceExclusionKind = ReferenceSourceEntryKind | "unknown";

export interface ReferenceSourceReaderOptions {
  readonly signal?: AbortSignal;
  readonly beforeDirectory?: (
    path: string,
  ) => Promise<ReferenceSourceResult<undefined>>;
  readonly shouldExclude?: (
    path: string,
    kind: ReferenceSourceExclusionKind,
  ) => boolean;
}

export type ReferenceSourceFailureCode =
  | "cancelled"
  | "changed"
  | "io"
  | "symlink"
  | "unsupported";

export type ReferenceSourceEntry =
  | {
      readonly status: "read";
      readonly kind: "file";
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly size: number;
    }
  | {
      readonly status: "read";
      readonly kind: "directory";
      readonly path: string;
    }
  | {
      readonly status: "read";
      readonly kind: "symlink";
      readonly path: string;
      readonly target: string;
      readonly targetState: "internal" | "external" | "missing";
    }
  | {
      readonly status: "failed";
      readonly kind: "file" | "directory" | "symlink" | "other" | "unknown";
      readonly path: string;
      readonly code: ReferenceSourceFailureCode;
      readonly message: string;
      readonly localDiagnostic?: string;
      readonly size?: number;
    };

export interface ReferenceSourceRootFailure {
  readonly code: ReferenceSourceFailureCode;
  readonly message: string;
}

export interface ReferenceSourceRead {
  readonly root: string;
  readonly rootFailure?: ReferenceSourceRootFailure;
  readonly entries: readonly ReferenceSourceEntry[];
  readonly bytesRead: number;
  readonly limitations: readonly string[];
}

export interface ReferenceSourceReaderError {
  readonly tag: "reference-source-reader";
  readonly code: "cancelled" | "invalid-root" | "io" | "unsupported";
  readonly message: string;
  readonly remediationAction?: string;
  readonly cleanup?: AnalysisCleanupObservation;
  readonly secondaryCancellation?: { readonly cause: unknown };
  readonly partial?: ReferenceSourceRead;
  readonly cause?: unknown;
}

export type ReferenceSourceResult<T> = Result<T, ReferenceSourceReaderError>;
