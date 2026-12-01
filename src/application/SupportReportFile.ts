import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  AnalysisInputError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { SupportReport } from "../domain/supportReport.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  AnalysisCleanupLeaseGroup,
  ArtifactFileCancelled,
  ArtifactFileCleanupFailure,
  ArtifactReaderFailure,
  bindArtifactFileCleanup,
  withArtifactFileHandle,
  type ArtifactResourceScope,
} from "../resources/index.js";

/** Format a redacted support report as canonical pretty-printed UTF-8 JSON. */
export const serializeSupportReport = (report: SupportReport): string =>
  `${JSON.stringify(report, null, 2)}\n`;

/** Receipt returned after exclusively writing a new support report file. */
export interface WrittenSupportReportFile {
  readonly path: string;
  readonly bytes: number;
}

/** Lifecycle controls for writing a support report file. */
export interface WriteSupportReportFileOptions {
  /** Scope retaining a failed file-handle close for subsequent cleanup retry. */
  readonly resources: ArtifactResourceScope;
  readonly cwd?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** File opener seam used by tests to exercise write and close failures. */
  readonly openFile?:
    | ((path: string, flags: number, mode: number) => Promise<FileHandle>)
    | undefined;
}

const errnoCode = (cause: unknown): string | undefined =>
  isRecord(cause) && typeof cause.code === "string" ? cause.code : undefined;

const classifySupportReportFileError = (cause: unknown): AnalysisInputError => {
  const code = errnoCode(cause);
  if (code === "EEXIST") {
    return new AnalysisInputError(
      "Support report output file already exists. Choose a new file path.",
      {
        cause,
        diagnostics: { reason: "output_exists" },
        remediationAction: "Choose a new output file path that does not exist.",
      },
    );
  }
  if (code === "ELOOP") {
    return new AnalysisInputError(
      "Support report output path must not be a symbolic link.",
      {
        cause,
        diagnostics: { reason: "output_symlink" },
        remediationAction:
          "Choose a regular file path that is not a symbolic link.",
      },
    );
  }
  if (code === "EISDIR") {
    return new AnalysisInputError(
      "Support report output path points to a directory. Choose a file path.",
      {
        cause,
        diagnostics: { reason: "output_directory" },
        remediationAction: "Provide a file path rather than a directory.",
      },
    );
  }
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new AnalysisInputError(
      "Support report output parent directory does not exist.",
      {
        cause,
        diagnostics: { reason: "output_parent_missing" },
        remediationAction:
          "Create the parent directory or choose an existing directory.",
      },
    );
  }
  return new AnalysisInputError(
    `Could not write support report file: ${errorMessage(cause)}`,
    { cause, diagnostics: { reason: "output_write_failed" } },
  );
};

const projectSupportReportCleanupFailure = (
  cause: ArtifactFileCleanupFailure,
  resolved: string,
  byteLength: number,
): AnalysisError => {
  const { fileCleanupFailure, cleanupLease } = cause;
  const cleanupError = new ProviderCleanupError(
    "rea",
    [resolved],
    {
      reason: errorMessage(fileCleanupFailure.cleanupCause),
      ...(fileCleanupFailure.outcome.kind === "completed"
        ? { written_path: resolved, written_bytes: byteLength }
        : {}),
    },
    {
      cause: fileCleanupFailure.cleanupCause,
      operation: "support_report",
    },
  );
  new AnalysisCleanupLeaseGroup(cleanupError, [cleanupLease]);

  if (fileCleanupFailure.outcome.kind === "failed") {
    const rawPrimary = fileCleanupFailure.outcome.cause;
    const primaryError =
      rawPrimary instanceof AnalysisError
        ? rawPrimary
        : rawPrimary instanceof ArtifactReaderFailure &&
            rawPrimary.reason === "cancelled"
          ? cancelledBy("support_report", carriedReason(rawPrimary.cause))
          : classifySupportReportFileError(rawPrimary);
    return analysisErrorWithCleanupDependencies(
      primaryError,
      cleanupError,
      "support_report",
    );
  }

  if (fileCleanupFailure.completionCancellation !== undefined) {
    const cancellation = cancelledBy(
      "support_report",
      carriedReason(fileCleanupFailure.completionCancellation.reason),
      {
        diagnostics: {
          written_path: resolved,
          written_bytes: byteLength,
        },
      },
    );
    return analysisErrorWithCleanupDependencies(
      cancellation,
      cleanupError,
      "support_report",
    );
  }

  return cleanupError;
};

/**
 * Write a serialized redacted support report to a new file without overwriting
 * existing files or following a destination symbolic link.
 */
export const writeSupportReportFile = async (
  outputPath: string,
  serialized: string,
  options: WriteSupportReportFileOptions,
): Promise<WrittenSupportReportFile> => {
  const resolved = absoluteCallerPath(outputPath, {
    cwd: options.cwd ?? process.cwd(),
  });
  const bytes = Buffer.from(serialized, "utf8");
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  const openFile = options.openFile ?? open;

  const executeWrite = async (): Promise<WrittenSupportReportFile> => {
    if (options.signal?.aborted)
      throw cancelledBy("support_report", options.signal);

    let handle: FileHandle;
    try {
      handle = await openFile(resolved, flags, 0o600);
    } catch (cause: unknown) {
      throw classifySupportReportFileError(cause);
    }

    const owned = new OwnedFileHandle(handle);
    try {
      return await withArtifactFileHandle(
        resolved,
        owned,
        options.resources,
        options.signal,
        async (file) => {
          await file.writeFile(bytes);
          await file.sync();
          return { path: resolved, bytes: bytes.byteLength };
        },
      );
    } catch (cause: unknown) {
      if (cause instanceof ArtifactFileCleanupFailure)
        throw projectSupportReportCleanupFailure(
          cause,
          resolved,
          bytes.byteLength,
        );
      if (cause instanceof ArtifactFileCancelled)
        throw cancelledBy(
          "support_report",
          carriedReason(cause.fileCancellation.reason),
          {
            diagnostics: {
              written_path: resolved,
              written_bytes: bytes.byteLength,
            },
          },
        );
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.reason === "cancelled"
      )
        throw cancelledBy("support_report", carriedReason(cause.cause));
      throw classifySupportReportFileError(cause);
    }
  };

  try {
    return await options.resources.run(executeWrite);
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) throw cause;
    if (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined) {
      const failure = new ProviderCleanupError(
        "rea",
        cause.cleanup.resources,
        { reason: cause.cleanup.reason },
        { cause, operation: "support_report" },
      );
      bindArtifactFileCleanup(cause, failure);
      throw failure;
    }
    throw cause;
  }
};
