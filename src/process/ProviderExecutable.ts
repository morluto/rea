import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";

import { err, ok, type Result } from "../domain/result.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
  type WindowsPathSearchFailure,
} from "./executableSearch.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";

export type ProviderExecutableLookupFailure =
  | { readonly kind: "not_found" }
  | { readonly kind: "expired" }
  | WindowsPathSearchFailure;

const DEFAULT_POSIX_SEARCH_PATH = "/usr/local/bin:/usr/bin:/bin";
const PATH_SEARCH_DEADLINE_MS = 5_000;

export type BoundedProviderExecutableLookup = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
) => Promise<Result<string, ProviderExecutableLookupFailure>>;

export const resolveWindowsProviderExecutableBounded = async (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
): Promise<Result<string, ProviderExecutableLookupFailure>> => {
  if (signal?.aborted) return err({ kind: "expired" });
  if (win32.isAbsolute(command) || /[\\/]/u.test(command))
    return ok(win32.resolve(process.cwd(), command));
  const candidates = windowsPathCandidates(command, environment);
  if (!candidates.ok) return candidates;
  const started = performance.now();
  for (const candidate of candidates.value) {
    const budget = PATH_SEARCH_DEADLINE_MS - (performance.now() - started);
    if (budget <= 0) return err({ kind: "expired" });
    const usable = await probeWithDeadline(candidate.path, budget, signal);
    if (usable === "expired" || usable === "cancelled")
      return err({ kind: "expired" });
    if (usable) return ok(candidate.path);
  }
  return err({ kind: "not_found" });
};

export const resolvePosixProviderExecutableBounded: BoundedProviderExecutableLookup =
  async (
    command: string,
    environment: Readonly<NodeJS.ProcessEnv>,
    signal?: AbortSignal,
    platform: NodeJS.Platform = HOST_PLATFORM.platform,
  ) => {
    if (signal?.aborted) return err({ kind: "expired" });
    if (posix.isAbsolute(command) || command.includes("/"))
      return ok(absoluteCallerPath(command, { platform }));
    const searchPath = environment.PATH ?? DEFAULT_POSIX_SEARCH_PATH;
    const started = performance.now();
    for (const candidate of posixPathCandidates(command, searchPath, {
      relativeEntries: "skip",
    })) {
      const budget = PATH_SEARCH_DEADLINE_MS - (performance.now() - started);
      if (budget <= 0) return err({ kind: "expired" });
      const usable = await probeWithDeadline(
        candidate.path,
        budget,
        signal,
        fsConstants.X_OK,
      );
      if (usable === "expired" || usable === "cancelled")
        return err({ kind: "expired" });
      if (usable) return ok(candidate.path);
    }
    return err({ kind: "not_found" });
  };

const probeWithDeadline = async (
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
  mode?: number,
): Promise<boolean | "expired" | "cancelled"> => {
  if (signal?.aborted) return "cancelled";
  const probe = (async () => {
    try {
      await (mode === undefined ? access(path) : access(path, mode));
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  })();
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean | "expired" | "cancelled") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish("cancelled");
    const timer = setTimeout(() => finish("expired"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    void probe.then(
      (value) => finish(value),
      () => finish(false),
    );
  });
};
