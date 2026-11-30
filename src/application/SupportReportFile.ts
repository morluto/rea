import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import type { SupportReport } from "../domain/supportReport.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";

/** Format a redacted support report as canonical pretty-printed UTF-8 JSON. */
export const serializeSupportReport = (report: SupportReport): string =>
  `${JSON.stringify(report, null, 2)}\n`;

/** Receipt returned after exclusively writing a new support report file. */
export interface WrittenSupportReportFile {
  readonly path: string;
  readonly bytes: number;
}

const errnoCode = (cause: unknown): string | undefined =>
  isRecord(cause) && typeof cause.code === "string" ? cause.code : undefined;

/**
 * Write a serialized redacted support report to a new file without overwriting
 * existing files or following a destination symbolic link.
 */
export const writeSupportReportFile = async (
  outputPath: string,
  serialized: string,
  cwd: string = process.cwd(),
): Promise<WrittenSupportReportFile> => {
  const resolved = absoluteCallerPath(outputPath, { cwd });
  const bytes = Buffer.from(serialized, "utf8");
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);

  let owned: OwnedFileHandle | undefined;
  try {
    owned = new OwnedFileHandle(await open(resolved, flags, 0o600));
    await owned.handle.writeFile(bytes);
    await owned.handle.sync();
  } catch (cause: unknown) {
    if (owned !== undefined) {
      try {
        await owned.close();
      } catch {
        // Keep the primary open/write error for the caller.
      }
    }
    const code = errnoCode(cause);
    if (code === "EEXIST") {
      throw new AnalysisInputError(
        "Support report output file already exists. Choose a new file path.",
        {
          cause,
          diagnostics: { reason: "output_exists" },
          remediationAction:
            "Choose a new output file path that does not exist.",
        },
      );
    }
    if (code === "ELOOP") {
      throw new AnalysisInputError(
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
      throw new AnalysisInputError(
        "Support report output path points to a directory. Choose a file path.",
        {
          cause,
          diagnostics: { reason: "output_directory" },
          remediationAction: "Provide a file path rather than a directory.",
        },
      );
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new AnalysisInputError(
        "Support report output parent directory does not exist.",
        {
          cause,
          diagnostics: { reason: "output_parent_missing" },
          remediationAction:
            "Create the parent directory or choose an existing directory.",
        },
      );
    }
    throw new AnalysisInputError(
      `Could not write support report file: ${errorMessage(cause)}`,
      { cause, diagnostics: { reason: "output_write_failed" } },
    );
  }

  await owned.close();
  return { path: resolved, bytes: bytes.byteLength };
};
