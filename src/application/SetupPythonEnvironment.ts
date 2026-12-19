import { execFileSync } from "node:child_process";
import {
  absoluteCallerPath,
  isQualifiedCallerPath,
} from "../filesystem/callerPath.js";
import {
  isExecutableFileSync,
  isRegularFileSync,
} from "../filesystem/regularFileProbe.js";
import { err, ok, type Result } from "../domain/result.js";
import { timerDurationMsSchema } from "../domain/analysisResourceLimits.js";
import { DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS } from "./SetupTypes.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { findExecutableOnPath } from "../process/executableSearch.js";

/** Validate a caller-selected executable without running it or changing its path. */
export const validateSetupPythonExecutable = (
  path: string,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): Result<void, { readonly reason: "invalid_path" | "unavailable" }> => {
  if (!isQualifiedCallerPath(path, platform))
    return err({ reason: "invalid_path" });
  // Windows has no POSIX execute-bit check; the consumer owns interpreter launch.
  const available =
    platform === "win32" ? isRegularFileSync(path) : isExecutableFileSync(path);
  return available ? ok(undefined) : err({ reason: "unavailable" });
};

/** An executable `uv` in one of the installer's usual directories. */
const findUvInDirectories = (
  directories: readonly string[],
  platform: NodeJS.Platform,
): string | undefined => {
  const name = platform === "win32" ? "uv.exe" : "uv";
  for (const directory of directories) {
    if (!isQualifiedCallerPath(directory, platform)) continue;
    const candidate = absoluteCallerPath(directory + "/" + name, { platform });
    if (validateSetupPythonExecutable(candidate, platform).ok) return candidate;
  }
  return undefined;
};

export type UvPythonDiscoveryFailure =
  | { readonly kind: "unavailable" }
  | { readonly kind: "invalid_timeout" }
  | { readonly kind: "timeout"; readonly timeoutMs: number };

/**
 * Resolve an absolute Python executable managed or discoverable via `uv`.
 * Preserve an unavailable interpreter separately from a lookup deadline.
 */
export const resolveUvPythonPath = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  timeoutMs = DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS,
): Result<string, UvPythonDiscoveryFailure> => {
  // Only an explicit uv choice calls discovery; a prior none choice may be replaced.
  const selected = environment.REA_PWNTOOLS_PYTHON;
  if (selected !== undefined && selected !== "")
    return validateSetupPythonExecutable(selected, platform).ok
      ? ok(selected)
      : err({ kind: "unavailable" });

  const timeout = timerDurationMsSchema.safeParse(timeoutMs);
  if (!timeout.success) return err({ kind: "invalid_timeout" });

  const userProfile = environment.USERPROFILE ?? environment.HOME ?? "";
  const fallbacks =
    platform === "win32"
      ? [
          `${userProfile}\\.local\\bin`,
          `${environment.APPDATA ?? ""}\\uv`,
          `${userProfile}\\.cargo\\bin`,
        ]
      : [`${userProfile}/.local/bin`, `${userProfile}/.cargo/bin`];

  const uvBinary =
    findExecutableOnPath("uv", environment, platform) ??
    findUvInDirectories(fallbacks, platform);
  if (uvBinary === undefined) return err({ kind: "unavailable" });

  try {
    const output = execFileSync(uvBinary, ["python", "find"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      killSignal: "SIGKILL",
      timeout: timeout.data,
      env: environment as NodeJS.ProcessEnv,
    }).trim();
    if (validateSetupPythonExecutable(output, platform).ok) return ok(output);
  } catch (cause: unknown) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ETIMEDOUT"
    )
      return err({ kind: "timeout", timeoutMs: timeout.data });
  }

  return err({ kind: "unavailable" });
};
