import type { JavaScriptMemberMutationAllowance } from "../domain/javascript/javascriptSemanticWorkAllowance.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
  AnalysisCleanupObservation,
} from "../domain/analysisErrorBase.js";
import type { ReferenceSourcePolicy } from "../domain/referenceSourcePolicy.js";
import type { ReferenceSourceRead } from "../reference/ReferenceSourceReaderTypes.js";

/** Typed expected failure returned by historical-source imports. */
export interface ReferenceSourceImportError {
  readonly tag: "reference-source-import";
  readonly code: "cancelled" | "invalid-root" | "unsupported" | "io" | "parse";
  readonly message: string;
  readonly remediationAction?: string;
  readonly cleanup?: AnalysisCleanupObservation;
  readonly partial?: ReferenceSourceRead;
  readonly cause?: unknown;
  readonly secondaryCancellation?: { readonly cause: unknown };
}

export const referenceSourceImportFailure = (
  code: ReferenceSourceImportError["code"],
  message: string,
): ReferenceSourceImportError => ({
  tag: "reference-source-import",
  code,
  message,
});

export const cancelledReferenceSourceImport = (
  cause: unknown,
  partial?: ReferenceSourceRead,
): ReferenceSourceImportError => ({
  ...referenceSourceImportFailure(
    "cancelled",
    "Reference source import cancelled",
  ),
  cause,
  ...(partial === undefined ? {} : { partial }),
});

const IMPORT_FAILURE_GUIDANCE = {
  cancelled:
    "Reference source import was cancelled. Start it again when ready.",
  "invalid-root":
    "Reference source directory could not be opened. Check that the path exists, is readable, and points to a directory.",
  unsupported:
    "Safe no-follow file opens are unavailable on this host. Import the source tree with REA on Linux (including WSL) or macOS.",
  io: "Reference source files could not be read. Check directory permissions and try again.",
  parse:
    "Reference source could not be indexed. Check that the source tree is readable, then try again.",
} satisfies Record<ReferenceSourceImportError["code"], string>;

/** Preserve import failure semantics for shared execution and cleanup owners. */
export const referenceSourceImportAnalysisError = (
  error: ReferenceSourceImportError,
): AnalysisError => {
  const guidance =
    error.remediationAction ?? IMPORT_FAILURE_GUIDANCE[error.code];
  const message = `${error.message} ${guidance}`;
  const partial = error.partial;
  const options: AnalysisErrorOptions = {
    cause: error.cause,
    ...(error.cleanup === undefined ? {} : { cleanup: error.cleanup }),
    diagnostics: {
      reference_source_code: error.code,
      ...(partial === undefined
        ? {}
        : {
            partial: {
              root: partial.root,
              ...(partial.rootFailure === undefined
                ? {}
                : { rootFailure: { ...partial.rootFailure } }),
              entries: partial.entries.map((entry) =>
                entry.status === "read" && entry.kind === "file"
                  ? { ...entry, bytes: Array.from(entry.bytes) }
                  : { ...entry },
              ),
              bytesRead: partial.bytesRead,
              limitations: [...partial.limitations],
            },
          }),
    },
  };
  let primary: AnalysisError;
  switch (error.code) {
    case "cancelled": {
      const { cause: reason, ...rest } = options;
      primary = cancelledBy("import_reference_source", carriedReason(reason), {
        ...rest,
        userMessage: message,
      });
      break;
    }
    case "invalid-root":
      primary = new AnalysisInputError(
        "import_reference_source",
        {
          ...options,
          userMessage: message,
          ...(error.remediationAction === undefined
            ? {}
            : { remediationAction: error.remediationAction }),
        },
        [{ path: ["root"], reason: "invalid_value", message: error.message }],
      );
      break;
    case "unsupported":
      primary = new AnalysisCapabilityUnavailableError(
        "filesystem",
        "import_reference_source",
        error.message,
        { ...options, userMessage: message, remediationAction: guidance },
      );
      break;
    case "io":
    case "parse":
      primary = new AnalysisOutputError(
        "import_reference_source",
        error.message,
        {
          ...options,
          userMessage: message,
          remediationAction: guidance,
        },
      );
      break;
  }
  return error.secondaryCancellation === undefined
    ? primary
    : analysisErrorWithCancellation(
        primary,
        cancelledBy(
          "import_reference_source",
          carriedReason(error.secondaryCancellation.cause),
        ),
      );
};

/** Import a caller-selected local source tree as historical reference. */
export interface ReferenceSourceImportOptions {
  readonly root: string;
  readonly signal?: AbortSignal;
  readonly caller: string;
  readonly policy: ReferenceSourcePolicy;
  readonly importer?: string;
  readonly importerVersion?: string | null;
  readonly excludePaths?: readonly string[];
  /** Accepted member-mutation work allowance; absent means the default. */
  readonly memberMutationAllowance?: JavaScriptMemberMutationAllowance;
}

export const DEFAULT_REFERENCE_SOURCE_IGNORE_PATTERNS = [
  // The last matching rule supplies provenance, so directories must match ".git/" last.
  ".git",
  ".git/",
  ".git/hooks/",
  "node_modules/",
  "dist/",
  "build/",
  "coverage/",
  "htmlcov/",
  ".coverage",
  "*.log",
] as const;
