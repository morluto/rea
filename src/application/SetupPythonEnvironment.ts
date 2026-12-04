import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { findExecutableOnPath } from "../process/executableSearch.js";

/** An executable `uv` in one of the installer's usual directories. */
const findUvInDirectories = (
  directories: readonly string[],
  platform: NodeJS.Platform,
): string | undefined => {
  const name = platform === "win32" ? "uv.exe" : "uv";
  for (const directory of directories) {
    if (directory.length === 0 || !isAbsolute(directory)) continue;
    const candidate = absoluteCallerPath(`${directory}/${name}`);
    try {
      if (platform !== "win32") accessSync(candidate, constants.X_OK);
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile() === true)
        return candidate;
    } catch {
      // Not executable here; try the next directory.
    }
  }
  return undefined;
};

/**
 * Resolve an absolute Python executable managed or discoverable via `uv`.
 * Returns undefined when `uv` or its Python is unavailable.
 */
export const resolveUvPythonPath = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): string | undefined => {
  if (
    typeof environment.REA_PWNTOOLS_PYTHON === "string" &&
    isAbsolute(environment.REA_PWNTOOLS_PYTHON)
  ) {
    return environment.REA_PWNTOOLS_PYTHON;
  }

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
  if (uvBinary === undefined) return undefined;

  try {
    const output = execFileSync(uvBinary, ["python", "find"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env: environment as NodeJS.ProcessEnv,
    }).trim();
    if (output.length > 0 && isAbsolute(output)) {
      accessSync(output, constants.X_OK);
      return output;
    }
  } catch {
    // uv not working or no python installed under uv.
  }

  return undefined;
};
