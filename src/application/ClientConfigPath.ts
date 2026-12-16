import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { systemWindowsNativeAuthority } from "../windows/WindowsNativeLoader.js";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";

interface ClientConfigPathStats {
  readonly uid?: number;
  isFile?(): boolean;
  isSymbolicLink(): boolean;
}

interface ClientConfigPathFileSystem {
  lstat(path: string): Promise<ClientConfigPathStats>;
  realpath?(path: string): Promise<string>;
}

const systemFileSystem: ClientConfigPathFileSystem = { lstat, realpath };

/**
 * Windows has no process.getuid, so ownership there comes from the bundled
 * native authority (#19466). An unavailable authority or a failed native
 * lookup stays unverified (undefined); callers refuse, never admit.
 */
const systemWindowsOwnerChecker = (path: string): boolean | undefined => {
  const loaded = systemWindowsNativeAuthority();
  if (!loaded.available) return undefined;
  try {
    const observed: unknown = loaded.authority.call(
      "config_path_owner_is_current_user",
      [path],
    );
    return (
      typeof observed === "object" &&
      observed !== null &&
      "owned" in observed &&
      observed.owned === true
    );
  } catch {
    return undefined;
  }
};

/**
 * Resolve one stable transaction path for a configuration file.
 * An existing user-owned config symlink resolves to its target file.
 * Parent-directory aliases resolve for regular and missing files, so a
 * directory symlink and its real directory share one queue key. Missing
 * paths stay eligible for first-run creation.
 */
export const resolveClientConfigTransactionPath = async (
  requestedPath: string,
  fileSystem: ClientConfigPathFileSystem = systemFileSystem,
  windowsOwnerChecker?: (path: string) => boolean | undefined,
): Promise<string | undefined> => {
  const isOwnedByCurrentUser = windowsOwnerChecker ?? systemWindowsOwnerChecker;
  let requestedStats: ClientConfigPathStats | undefined;
  try {
    requestedStats = await fileSystem.lstat(requestedPath);
  } catch (cause: unknown) {
    if (!isEnoentError(cause)) return undefined;
  }
  if (requestedStats?.isSymbolicLink() === true)
    return resolveOwnedConfigSymlink(
      requestedPath,
      requestedStats,
      fileSystem,
      isOwnedByCurrentUser,
    );
  return canonicalRegularConfigPath(requestedPath, fileSystem);
};

const resolveOwnedConfigSymlink = async (
  requestedPath: string,
  requestedStats: ClientConfigPathStats,
  fileSystem: ClientConfigPathFileSystem,
  isOwnedByCurrentUser: (path: string) => boolean | undefined,
): Promise<string | undefined> => {
  if (fileSystem.realpath === undefined) return undefined;

  // Windows has no process.getuid. Its owner check is a native fallback that
  // asks the bundled windows authority; POSIX keeps the UID comparison.
  const currentUid =
    typeof process.getuid === "function" ? process.getuid() : undefined;
  const ownedByCurrentUser = (path: string, uid: number | undefined): boolean =>
    currentUid === undefined
      ? isOwnedByCurrentUser(path) === true
      : uid === currentUid;
  if (
    !ownedByCurrentUser(requestedPath, requestedStats.uid) ||
    fileSystem.realpath === undefined
  )
    return undefined;

  try {
    const canonicalPath = await fileSystem.realpath(requestedPath);
    const targetStats = await fileSystem.lstat(canonicalPath);
    return targetStats.isFile?.() === true &&
      ownedByCurrentUser(canonicalPath, targetStats.uid)
      ? canonicalPath
      : undefined;
  } catch (cause: unknown) {
    // best-effort cleanup: unreadable or vanishing config paths mean no registration.
    void cause;
    return undefined;
  }
};

/**
 * Resolve parent-directory aliases, including when the file or an intermediate
 * directory is absent. A realpath failure keeps the requested spelling.
 */
const canonicalRegularConfigPath = async (
  requestedPath: string,
  fileSystem: ClientConfigPathFileSystem,
): Promise<string | undefined> => {
  if (fileSystem.realpath === undefined) return requestedPath;
  let ancestor = absoluteCallerPath(requestedPath);
  const directoryRequired =
    HOST_PLATFORM.platform !== "win32" && ancestor.endsWith("/");
  const missing: string[] = [];
  while (true) {
    try {
      const canonical = join(await fileSystem.realpath(ancestor), ...missing);
      // Reconstructing missing children must retain the caller's directory
      // requirement; otherwise a missing `config.json/` becomes a writable file.
      return directoryRequired && !canonical.endsWith("/")
        ? `${canonical}/`
        : canonical;
    } catch (cause: unknown) {
      if (!isMissingPathError(cause) || dirname(ancestor) === ancestor)
        return requestedPath;
      // An absent directory before '..' cannot establish the selected parent.
      if (basename(ancestor) === "..") return undefined;
      missing.unshift(basename(ancestor));
      ancestor = dirname(ancestor);
    }
  }
};

/** Only ENOENT means a missing entry can qualify for first-run configuration. */
export const isEnoentError = (cause: unknown): boolean =>
  systemCodeFromError(cause) === "ENOENT";
