import { isRegularFileSync } from "../filesystem/regularFileProbe.js";
import { stat } from "node:fs/promises";
import { win32 } from "node:path";
import { err, ok, type Result } from "../domain/result.js";
import {
  windowsPathCandidates,
  type WindowsPathSearchFailure,
} from "../process/executableSearch.js";

export interface WindowsExecutableLookup {
  readonly cwd?: string;
  readonly isFile?: (path: string) => boolean;
}

export const isWindowsPathLike = (executable: string): boolean =>
  win32.isAbsolute(executable) ||
  executable.includes("/") ||
  executable.includes("\\") ||
  win32.parse(executable).root !== "";

export const resolveWindowsProviderExecutable = (
  executable: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  lookup: WindowsExecutableLookup = {},
): Result<
  string,
  { readonly kind: "not_found" } | WindowsPathSearchFailure
> => {
  const cwd = lookup.cwd ?? process.cwd();
  if (isWindowsPathLike(executable)) return ok(win32.resolve(cwd, executable));

  const candidates = windowsPathCandidates(executable, environment, {
    cwd,
    relativeEntries: "skip",
  });
  if (!candidates.ok) return candidates;
  for (const { path } of candidates.value)
    if ((lookup.isFile ?? isRegularFileSync)(path)) return ok(path);
  return err({ kind: "not_found" });
};

const EXECUTABLE_SCAN_DEADLINE_MS = 5_000;

export type ProviderExecutableLookupFailure =
  | { readonly kind: "not_found" }
  | { readonly kind: "expired" }
  | WindowsPathSearchFailure;

export const resolveWindowsProviderExecutableBounded = async (
  executable: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  budgetMs = EXECUTABLE_SCAN_DEADLINE_MS,
): Promise<Result<string, ProviderExecutableLookupFailure>> => {
  const cwd = process.cwd();
  if (isWindowsPathLike(executable)) return ok(win32.resolve(cwd, executable));
  const candidates = windowsPathCandidates(executable, environment, {
    cwd,
    relativeEntries: "skip",
  });
  if (!candidates.ok) return candidates;
  const began = performance.now();
  for (const { path } of candidates.value) {
    const budget = budgetMs - (performance.now() - began);
    if (budget <= 0) return err({ kind: "expired" });
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), budget);
    });
    let usable: boolean | "expired";
    try {
      usable = await Promise.race([
        (async () => {
          try {
            return (await stat(path)).isFile();
          } catch {
            return false;
          }
        })(),
        expired,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (usable === "expired") return err({ kind: "expired" });
    if (usable) return ok(path);
  }
  return err({ kind: "not_found" });
};

export const resolveProviderExecutable = (
  executable: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): Result<string, ProviderExecutableLookupFailure> => {
  if (platform !== "win32") return ok(executable);
  return resolveWindowsProviderExecutable(executable, environment);
};
