import type { AnalysisErrorOptions } from "./analysisErrorBase.js";
import { BinaryTargetError } from "./configurationErrors.js";

export type TargetFilesystemStage = "resolve" | "read";

export interface TargetFilesystemContext {
  readonly stage?: TargetFilesystemStage;
  readonly windowsDrivePath?: string | undefined;
}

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

export const classifyBinaryTargetFilesystemFailure = (
  path: string,
  cause: unknown,
  { stage = "read", windowsDrivePath }: TargetFilesystemContext = {},
): BinaryTargetError | undefined => {
  const busy =
    stage === "read" ? classifyBusyTargetRead(path, cause) : undefined;
  if (busy !== undefined) return busy;
  if (!(cause instanceof Error)) return undefined;
  const code = filesystemErrorCode(cause);
  if (code === undefined) return undefined;
  if (code === "ENOENT" || code === "ENOTDIR")
    return new BinaryTargetError(
      path,
      `target does not exist or a path component is not a directory: ${cause.message}`,
      {
        cause,
        ...(windowsDrivePath === undefined
          ? {}
          : {
              remediationAction: `If you meant a Windows drive path, retry with ${JSON.stringify(windowsDrivePath)}. Otherwise check that the selected path exists and its parent is a directory.`,
            }),
      },
    );
  return new BinaryTargetError(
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
