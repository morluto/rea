import type { Stats } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { access as accessPath, stat as statPath } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";

import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
} from "./executableSearch.js";
import { fileDeadline } from "./FileDeadline.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";

export type ExecutableLookup =
  | {
      readonly status: "found";
      readonly path: string;
      readonly selectedPath?: string;
    }
  | {
      readonly status: "denied";
      readonly path: string;
      readonly code: "EACCES" | "EPERM";
      readonly cause: unknown;
    }
  | {
      readonly status: "missing";
      readonly checked: readonly string[];
      readonly selectedPath?: string;
      readonly stoppedAt?: {
        readonly candidate: string;
        readonly code?: string;
      };
      readonly deniedAt?: {
        readonly candidate: string;
        readonly reason: "permission" | "not-regular-file";
      };
    }
  | { readonly status: "no-working-directory"; readonly cause: unknown }
  | { readonly status: "invalid-search-extension"; readonly extension: string }
  | {
      readonly status: "interrupted";
      readonly by: "cancellation" | "deadline";
      readonly candidate: string;
    };

type DeniedReason = "permission" | "not-regular-file";

export interface ExecutableLookupBounds {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stat?: (path: string) => Promise<Stats>;
  readonly access?: (path: string, mode: number) => Promise<void>;
  readonly platform?: NodeJS.Platform;
}

export const lookupExecutable = async (
  command: string,
  workingDirectory: () => string,
  searchEnvironment: Readonly<NodeJS.ProcessEnv>,
  bounds: ExecutableLookupBounds = {},
): Promise<ExecutableLookup> => {
  const {
    signal,
    timeoutMs,
    stat = statPath,
    access = accessPath,
    platform = HOST_PLATFORM.platform,
  } = bounds;
  const pathMax = PATH_MAX[platform];
  let cwd: string | undefined;
  const readCwd = (): string => (cwd ??= workingDirectory());
  const located = (path: string): string =>
    platform !== "win32" && isAbsolute(path)
      ? absoluteCallerPath(path)
      : absoluteCallerPath(path, { cwd: readCwd() });
  const explicit =
    isAbsolute(command) ||
    command.includes("/") ||
    (sep === "\\" && command.includes("\\"));
  const deadline = fileDeadline(signal, timeoutMs);
  try {
    const checked: string[] = [];
    let selectedPath: string | undefined;
    let deniedAt:
      | { readonly candidate: string; readonly reason: DeniedReason }
      | undefined;
    const deny = (candidate: string, reason: DeniedReason): void => {
      if (!explicit) deniedAt ??= { candidate, reason };
    };
    const movedPast = (candidate: string, code: string | undefined): void => {
      checked.push(`${candidate}${systemErrorSuffix(code)}`);
      if (code === "EACCES") deny(candidate, "permission");
    };
    const missing = (stoppedAt?: {
      readonly candidate: string;
      readonly code: string | undefined;
    }): ExecutableLookup => ({
      status: "missing",
      checked,
      ...(selectedPath === undefined ? {} : { selectedPath }),
      ...(deniedAt === undefined ? {} : { deniedAt }),
      ...(stoppedAt === undefined
        ? {}
        : {
            stoppedAt: {
              candidate: stoppedAt.candidate,
              ...(stoppedAt.code === undefined ? {} : { code: stoppedAt.code }),
            },
          }),
    });
    for (const search of searchCandidates(
      command,
      explicit,
      searchEnvironment,
      readCwd,
      located,
      platform,
    )) {
      if ("invalidExtension" in search)
        return {
          status: "invalid-search-extension",
          extension: search.invalidExtension,
        };
      const { candidate, entry, unnamed } = search;
      if (candidate === undefined)
        return { status: "no-working-directory", cause: unnamed.cause };
      const by = deadline.ended;
      if (by !== undefined) return { status: "interrupted", by, candidate };
      const entryBytes = Buffer.byteLength(entry);
      if (!explicit && pathMax !== undefined && entryBytes >= pathMax) {
        checked.push(`a PATH entry of ${entryBytes} bytes (skipped)`);
        continue;
      }
      if (explicit) selectedPath = candidate;
      const metadata = await deadline.run(() => stat(candidate));
      if (metadata.status === "interrupted") return { ...metadata, candidate };
      if (metadata.status === "rejected") {
        const code = reportedSystemCode(metadata.cause);
        if (explicit && (code === "EACCES" || code === "EPERM"))
          return {
            status: "denied",
            path: candidate,
            code,
            cause: metadata.cause,
          };
        movedPast(candidate, code);
        if (searchMovesPast(code)) continue;
        return missing({ candidate, code });
      }
      if (!metadata.value.isFile()) {
        checked.push(`${candidate} (not a regular file)`);
        deny(candidate, "not-regular-file");
        continue;
      }
      const executable = await deadline.run(() =>
        access(candidate, fsConstants.X_OK),
      );
      if (executable.status === "interrupted")
        return { ...executable, candidate };
      if (executable.status === "fulfilled")
        return unnamed === undefined
          ? {
              status: "found",
              path: candidate,
              ...(selectedPath === undefined ? {} : { selectedPath }),
            }
          : { status: "no-working-directory", cause: unnamed.cause };
      const code = reportedSystemCode(executable.cause);
      movedPast(candidate, code);
      if (!searchMovesPast(code)) return missing({ candidate, code });
    }
    return missing();
  } finally {
    deadline.release();
  }
};

function* searchCandidates(
  command: string,
  explicit: boolean,
  searchEnvironment: Readonly<NodeJS.ProcessEnv>,
  readCwd: () => string,
  located: (path: string) => string,
  platform: NodeJS.Platform,
): Generator<
  | {
      readonly candidate: string;
      readonly entry: string;
      readonly unnamed?: { readonly cause: unknown };
    }
  | {
      readonly candidate: undefined;
      readonly entry: string;
      readonly unnamed: { readonly cause: unknown };
    }
  | { readonly invalidExtension: string }
> {
  if (explicit) {
    try {
      yield { candidate: located(command), entry: command };
    } catch (cause) {
      yield { candidate: undefined, entry: command, unnamed: { cause } };
    }
    return;
  }
  if (platform === "win32") {
    let workingDirectory: string;
    try {
      workingDirectory = readCwd();
    } catch (cause) {
      yield { candidate: undefined, entry: "", unnamed: { cause } };
      return;
    }
    const search = windowsPathCandidates(command, searchEnvironment, {
      cwd: workingDirectory,
    });
    if (!search.ok) {
      yield { invalidExtension: search.error.extension };
      return;
    }
    for (const { path } of search.value) yield { candidate: path, entry: path };
    return;
  }
  for (const { path, entry, unresolved } of posixPathCandidates(
    command,
    searchEnvironment.PATH ?? "/usr/bin:/bin",
    {
      relativeEntries: "resolve",
      workingDirectory: readCwd,
      unreadableWorkingDirectory: "as-written",
    },
  ))
    yield {
      candidate: path,
      entry,
      ...(unresolved === undefined ? {} : { unnamed: unresolved }),
    };
}

export const searchMovesPast = (code: string | undefined): boolean =>
  code === "ENOENT" || code === "ENOTDIR" || code === "EACCES";

export const searchesDiffer = (code: string | undefined): boolean =>
  code === "ESTALE" || code === "ENODEV";

const PATH_MAX: Partial<Record<NodeJS.Platform, number>> = {
  linux: 4096,
  darwin: 1024,
};

const systemErrorSuffix = (code: string | undefined): string =>
  code === undefined ? "" : ` (${code})`;
