import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { hostDescriptorPressure } from "./hostDescriptorPressure.js";

const STORAGE_EXHAUSTION_CODES: ReadonlySet<string> = new Set([
  "ENOSPC",
  "EDQUOT",
]);

const systemPath = (cause: unknown): string | null =>
  cause instanceof Error && "path" in cause && typeof cause.path === "string"
    ? cause.path
    : null;

export const privateWorkspaceFailure = (
  providerId: string,
  operation: string,
  cause: unknown,
  workspacePath: string | null,
): AnalysisError => {
  const code = systemCodeFromError(cause) ?? null;
  const path = systemPath(cause) ?? workspacePath;
  const pressure = hostDescriptorPressure(operation, cause, {
    workspace_path: workspacePath,
    path,
  });
  if (pressure !== undefined) return pressure;
  const reason = errorMessage(cause);
  if (code !== null && (STORAGE_EXHAUSTION_CODES.has(code) || code === "EFBIG"))
    return new AnalysisResourceConstraintError(
      operation,
      "file-size",
      `Private analysis workspace failed (${code}): ${reason}`,
      { workspace_path: workspacePath, path, system_code: code },
      {
        cause,
        ...(STORAGE_EXHAUSTION_CODES.has(code)
          ? {
              remediationAction:
                "Free disk space or quota on the filesystem holding details.reported_limits.path (the host temporary directory, TMPDIR), then retry.",
            }
          : {}),
      },
    );
  return new ProviderAdapterError(providerId, operation, {
    cause,
    userMessage: `Cannot prepare the private analysis workspace${code === null ? "" : ` (${code})`}: ${reason}`,
    remediationAction:
      "Review details.diagnostics.system_code and details.diagnostics.path. Make the host temporary directory (TMPDIR) an existing directory this user can create files in on a writable filesystem, then retry.",
    diagnostics: {
      stage: "workspace",
      workspace_path: workspacePath,
      path,
      system_code: code,
      reason,
    },
  });
};
