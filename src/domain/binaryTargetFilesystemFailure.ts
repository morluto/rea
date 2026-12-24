import type { AnalysisErrorOptions } from "./analysisErrorBase.js";
import { BinaryTargetError } from "./configurationErrors.js";

export type TargetFilesystemStage = "resolve" | "read";

export const classifyBinaryTargetFilesystemFailure = (
  path: string,
  cause: unknown,
): BinaryTargetError | undefined =>
  classifyTargetFilesystemFailure(path, cause, "read");

export const classifyBusyTargetRead = (
  path: string,
  cause: unknown,
  options: AnalysisErrorOptions = {},
): BinaryTargetError | undefined =>
  cause instanceof Error && filesystemErrorCode(cause) === "EBUSY"
    ? new BinaryTargetError(path, "The selected file is busy (EBUSY).", {
        ...options,
        cause,
        constraint: "target_in_use",
      })
    : undefined;

export const classifyTargetFilesystemFailure = (
  path: string,
  cause: unknown,
  stage: TargetFilesystemStage,
): BinaryTargetError | undefined => {
  const busy =
    stage === "read" ? classifyBusyTargetRead(path, cause) : undefined;
  if (busy !== undefined) return busy;
  if (!(cause instanceof Error)) return undefined;
  const code = filesystemErrorCode(cause);
  return code === undefined
    ? undefined
    : new BinaryTargetError(
        path,
        targetFailureReason(code, cause.message, stage),
        { cause },
      );
};

const filesystemErrorCode = (cause: Error): string | undefined => {
  const code: unknown = Reflect.get(cause, "code");
  return typeof code === "string" ? code : undefined;
};

const targetFailureReason = (
  code: string,
  detail: string,
  stage: TargetFilesystemStage,
): string => {
  switch (code) {
    case "ENOENT":
    case "ENOTDIR":
      return `target does not exist or a path component is not a directory: ${detail}`;
    case "EACCES":
    case "EPERM":
      return `permission denied while reading target: ${detail}`;
    case "EISDIR":
      return `target is a directory, not a readable file: ${detail}`;
    case "ENOTFILE":
      return "target is not a regular file";
    case "ELOOP":
      return stage === "resolve"
        ? `target path could not be resolved: too many symbolic links or a symbolic link loop: ${detail}`
        : `target changed while being opened: ${detail}`;
    default:
      return `target could not be read (${code}): ${detail}`;
  }
};
