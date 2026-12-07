import { isAbsolute, join, posix, resolve, win32 } from "node:path";

import { err, ok, type Result } from "../domain/result.js";
import { isQualifiedCallerPath } from "../filesystem/callerPath.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { windowsAppDataRoots } from "./MsixPackageStorage.js";

/**
 * Configuration roots that clients derive from environment variables. Each
 * function reproduces one reader's semantics for empty and relative values,
 * named after the code that owns them, so a client location states which rule
 * it follows instead of re-deriving it.
 */
export interface ClientRootContext {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<NodeJS.ProcessEnv>;
}

/**
 * `XDG_CONFIG_HOME || ~/.config`: an empty value is unset and a relative value
 * is kept, resolving against the reader's working directory. This is the
 * xdg-basedir package (OpenCode, Kilo) and VS Code's `getDefaultUserDataPath`
 * on Linux. Clients that do not document their reader also use it; it is not
 * established for them.
 */
export const xdgConfigHomeOrDefault = ({
  home,
  env,
  platform = "linux",
}: Pick<ClientRootContext, "home" | "env"> & {
  readonly platform?: NodeJS.Platform;
}): string => {
  const joinPath = platform === "win32" ? win32.join : posix.join;
  return env.XDG_CONFIG_HOME || joinPath(home, ".config");
};

/**
 * The XDG Base Directory rule: only an absolute `XDG_CONFIG_HOME` counts;
 * empty and relative values are invalid and fall back to `~/.config`. This is
 * Rust `dirs::config_dir` on Linux (Zed) and etcetera's XDG strategy (Goose).
 */
export const absoluteXdgConfigHome = ({
  home,
  env,
}: Pick<ClientRootContext, "home" | "env">): string => {
  const value = env.XDG_CONFIG_HOME;
  return value !== undefined && posix.isAbsolute(value)
    ? value
    : posix.join(home, ".config");
};

/** MCPorter's expandHome: a leading `~` path segment names the home folder. */
export const mcporterExpandHome = (
  value: string,
  home: string,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): string => {
  const pathApi = platform === "win32" ? win32 : posix;
  return value === "~"
    ? home
    : value.startsWith("~/") || value.startsWith("~\\")
      ? pathApi.join(home, value.slice(2))
      : value;
};

/**
 * MCPorter's XDG folder (`mcporterConfigCandidates`): `XDG_CONFIG_HOME` is
 * trimmed and `~`-expanded, and only an absolute result counts. Otherwise
 * MCPorter uses its legacy `~/.mcporter` folder rather than `~/.config`, so
 * there is no XDG folder and this returns `undefined`.
 */
export const mcporterXdgConfigHome = ({
  home,
  platform,
  env,
}: ClientRootContext): string | undefined => {
  const value = mcporterExpandHome(
    env.XDG_CONFIG_HOME?.trim() ?? "",
    home,
    platform,
  );
  return (platform === "win32" ? win32 : posix).isAbsolute(value)
    ? value
    : undefined;
};

/**
 * Code-OSS's `getUserDataPath` for one product's data folder (`Code` for VS
 * Code; `Cursor`, `Windsurf`, `VSCodium` or `Code - Insiders` for builds that
 * share it): non-empty `VSCODE_PORTABLE` selects portable storage, then
 * non-empty `VSCODE_APPDATA`, then the platform default. A relative result
 * resolves against `VSCODE_CWD`. Extensions such as Cline keep their global
 * storage under this directory. `VSCODE_PORTABLE` describes the portable
 * build that set it, which REA attributes only to VS Code itself.
 */
export const vscodeUserDirectory = (
  { home, platform, env }: ClientRootContext,
  dataFolder = "Code",
): string => {
  if (platform !== "win32") {
    const userData =
      env.VSCODE_PORTABLE && dataFolder === "Code"
        ? posix.join(env.VSCODE_PORTABLE, "user-data")
        : env.VSCODE_APPDATA
          ? posix.join(env.VSCODE_APPDATA, dataFolder)
          : platform === "darwin"
            ? posix.join(home, "Library", "Application Support", dataFolder)
            : posix.join(xdgConfigHomeOrDefault({ home, env }), dataFolder);
    if (posix.isAbsolute(userData))
      return posix.join(posix.resolve(userData), "User");
    return join(resolve(env.VSCODE_CWD || process.cwd(), userData), "User");
  }
  const userData =
    env.VSCODE_PORTABLE && dataFolder === "Code"
      ? join(env.VSCODE_PORTABLE, "user-data")
      : env.VSCODE_APPDATA
        ? join(env.VSCODE_APPDATA, dataFolder)
        : join(windowsAppDataRoots(home, env).roaming, dataFolder);
  // The catalog can describe Windows clients on another host; retain its
  // drive-absolute paths instead of resolving them against that host cwd.
  const absoluteUserData =
    win32.isAbsolute(userData) && !isAbsolute(userData)
      ? userData
      : isAbsolute(userData)
        ? resolve(userData)
        : resolve(env.VSCODE_CWD || process.cwd(), userData);
  return join(absoluteUserData, "User");
};

/**
 * Joins child segments using POSIX semantics for non-Windows targets when
 * `base` is already a POSIX-absolute root, and host `join` otherwise so
 * relative overrides, host temp fixtures, and Windows AppData layouts remain
 * intact.
 */
export const joinClientPath = (
  base: string,
  platform: NodeJS.Platform,
  ...segments: string[]
): string =>
  platform !== "win32" && posix.isAbsolute(base)
    ? posix.join(base, ...segments)
    : join(base, ...segments);

/** A client path REA cannot place, and the user's recovery. */
export interface ClientRootFailure {
  readonly path: string;
  readonly message: string;
}

/**
 * Why a client path still depends on where the client runs, or `undefined`
 * when it names one location. On Windows a rooted path without a drive
 * (`\\cline`, `/cline`) resolves against the client's current drive, so only
 * drive-qualified and UNC paths name one location.
 */
export const clientPathDependence = (
  path: string,
  platform: NodeJS.Platform,
): "relative" | "driveless" | undefined => {
  if (isQualifiedCallerPath(path, platform)) return undefined;
  return platform === "win32" && win32.isAbsolute(path)
    ? "driveless"
    : "relative";
};

/**
 * A client folder or file named by an environment variable that the client
 * resolves against its own working directory. Setup cannot know that
 * directory, so only a path naming one location is selected; a relative or
 * Windows drive-less one is refused rather than resolved against REA's.
 */
export const absoluteClientRoot = (
  path: string,
  variable: string,
  client: string,
  platform: NodeJS.Platform,
): Result<string, ClientRootFailure> => {
  const dependence = clientPathDependence(path, platform);
  return dependence === undefined
    ? ok(path)
    : err({
        path,
        message:
          dependence === "relative"
            ? `${variable} is relative, so the location ${client} reads depends on its working directory. Set an absolute ${variable} before configuring ${client}.`
            : `${variable} has no drive, so the location ${client} reads depends on its current drive. Set ${variable} to a path with a drive letter or a UNC path before configuring ${client}.`,
      });
};
