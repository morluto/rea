import { lstat, readlink, stat } from "node:fs/promises";
import { win32 } from "node:path";

import { err, ok, type Result } from "../domain/result.js";
import { AbortedWait, waitForAbortable } from "./AbortablePromise.js";
import { windowsPathCandidates } from "./executableSearch.js";
import { snapshotEnvironment } from "./snapshotEnvironment.js";

export type WindowsExecutableFailure =
  | { readonly kind: "missing" }
  | { readonly kind: "interrupted" }
  | { readonly kind: "invalid_extension"; readonly extension: string }
  | {
      readonly kind: "store_alias";
      readonly path: string;
      readonly target: string;
      readonly cause: unknown;
    }
  | {
      readonly kind: "inspection";
      readonly path: string;
      readonly code: string | null;
      readonly cause: unknown;
    };

const pathSegments = (path: string): readonly string[] =>
  path
    .split(/[\\/]+/u)
    .filter((segment) => segment !== "")
    .map((segment) => segment.toLowerCase());

const hasSegmentPair = (
  segments: readonly string[],
  first: string,
  second: string,
): boolean =>
  segments.some(
    (segment, index) => segment === first && segments[index + 1] === second,
  );

const isStoreAliasPath = (
  path: string,
  aliasDirectory: string | undefined,
): boolean => {
  if (aliasDirectory !== undefined)
    return (
      win32.resolve(win32.dirname(path)).toLowerCase() ===
      win32.resolve(aliasDirectory).toLowerCase()
    );
  const segments = pathSegments(path);
  return (
    segments.slice(-5, -1).join("/") ===
    "appdata/local/microsoft/windowsapps"
  );
};

const isStoreInstallPath = (path: string): boolean => {
  const segments = pathSegments(path);
  return (
    hasSegmentPair(segments, "program files", "windowsapps") ||
    hasSegmentPair(segments, "program files (x86)", "windowsapps") ||
    segments[1] === "windowsapps"
  );
};

const storeAliasTarget = async (
  candidate: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
): Promise<string | "interrupted" | undefined> => {
  try {
    const metadata = await waitForAbortable(lstat(candidate), signal);
    if (metadata instanceof AbortedWait || signal.aborted) return "interrupted";
    if (!metadata.isSymbolicLink()) return undefined;
    const linked = await waitForAbortable(readlink(candidate), signal);
    if (linked instanceof AbortedWait || signal.aborted) return "interrupted";
    const target = win32.resolve(win32.dirname(candidate), linked);
    const localAppData = snapshotEnvironment(environment, "win32").LOCALAPPDATA;
    const aliasDirectory =
      localAppData !== undefined && win32.isAbsolute(localAppData)
        ? win32.join(localAppData, "Microsoft", "WindowsApps")
        : undefined;
    const alias =
      isStoreAliasPath(target, aliasDirectory) ||
      (isStoreAliasPath(candidate, aliasDirectory) &&
        isStoreInstallPath(target));
    return alias ? target : undefined;
  } catch {
    return signal.aborted ? "interrupted" : undefined;
  }
};

/**
 * Resolve a command the way Windows users name it: a bare name against
 * PATH/PATHEXT only, and a path-qualified name (`C:\Python\python`,
 * `.venv\Scripts\python`) at that location with the same PATHEXT suffixes,
 * probing the search owner's candidates (src/process/executableSearch) in
 * order. Owned launches pass an explicit application name to
 * `CreateProcessW`, which never appends an extension itself. Never return a
 * bare name on failure: handing it to Windows would restart implicit CWD
 * lookup. Callers own the lookup deadline and translation to their operation
 * errors.
 */
export const findWindowsExecutable = async (
  executable: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  options: {
    readonly signal: AbortSignal;
    readonly cwd?: string;
    readonly allowBatch?: boolean;
    readonly relativeEntries?: "skip";
  },
): Promise<Result<string, WindowsExecutableFailure>> => {
  if (options.signal.aborted) return err({ kind: "interrupted" });
  const candidates = windowsPathCandidates(executable, environment, options);
  if (!candidates.ok) return candidates;
  let storeAlias:
    | Extract<WindowsExecutableFailure, { readonly kind: "store_alias" }>
    | undefined;
  for (const { path: candidate } of candidates.value) {
    if (options.signal.aborted) return err({ kind: "interrupted" });
    try {
      const metadata = await waitForAbortable(stat(candidate), options.signal);
      if (metadata instanceof AbortedWait || options.signal.aborted)
        return err({ kind: "interrupted" });
      if (metadata.isFile()) return ok(candidate);
    } catch (cause: unknown) {
      if (options.signal.aborted) return err({ kind: "interrupted" });
      const code =
        typeof cause === "object" && cause !== null
          ? Reflect.get(cause, "code")
          : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      if (code === "EACCES") {
        const target = await storeAliasTarget(
          candidate,
          environment,
          options.signal,
        );
        if (target === "interrupted") return err({ kind: "interrupted" });
        if (target !== undefined) {
          storeAlias ??= {
            kind: "store_alias",
            path: candidate,
            target,
            cause,
          };
          continue;
        }
      }
      return err({
        kind: "inspection",
        path: candidate,
        code: typeof code === "string" ? code : null,
        cause,
      });
    }
  }
  return err(storeAlias ?? { kind: "missing" });
};
