import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

import {
  absoluteCallerPath,
  appendCallerPath,
  isQualifiedCallerPath,
} from "../filesystem/callerPath.js";
import { err, ok, type Result } from "../domain/result.js";
import { snapshotEnvironment } from "./snapshotEnvironment.js";

export interface PathSearchCandidate {
  readonly path: string;
  readonly relativeEntry: boolean;
}

export interface PosixPathSearchCandidate extends PathSearchCandidate {
  readonly entry: string;
  readonly unresolved?: { readonly cause: unknown };
}

export type RelativePathEntries =
  | { readonly relativeEntries: "skip" }
  | {
      readonly relativeEntries: "resolve";
      readonly workingDirectory?: string | (() => string);
      readonly unreadableWorkingDirectory?: "skip" | "as-written";
    };

export function* posixPathCandidates(
  commands: string | readonly string[],
  searchPath: string,
  selection: RelativePathEntries,
): Generator<PosixPathSearchCandidate, void, undefined> {
  for (const directory of searchPath.split(posix.delimiter)) {
    const relativeEntry = !posix.isAbsolute(directory);
    if (relativeEntry && selection.relativeEntries === "skip") continue;
    const read =
      relativeEntry && selection.relativeEntries === "resolve"
        ? readWorkingDirectory(selection.workingDirectory)
        : undefined;
    const names = typeof commands === "string" ? [commands] : commands;
    if (read !== undefined && !read.ok) {
      if (
        selection.relativeEntries === "resolve" &&
        selection.unreadableWorkingDirectory === "as-written"
      )
        for (const command of names)
          yield {
            path: appendCallerPath(
              directory === "" ? "." : directory,
              command,
              "linux",
            ),
            relativeEntry,
            entry: directory,
            unresolved: { cause: read.cause },
          };
      continue;
    }
    for (const command of names)
      yield {
        path: absoluteCallerPath(
          appendCallerPath(directory, command, "linux"),
          {
            ...(read === undefined ? {} : { cwd: read.directory }),
            platform: "linux",
          },
        ),
        relativeEntry,
        entry: directory,
      };
  }
}

const readWorkingDirectory = (
  selected: string | (() => string) | undefined,
):
  | { readonly ok: true; readonly directory: string }
  | { readonly ok: false; readonly cause: unknown } => {
  if (typeof selected === "string") return { ok: true, directory: selected };
  try {
    return {
      ok: true,
      directory: selected === undefined ? process.cwd() : selected(),
    };
  } catch (cause: unknown) {
    return { ok: false, cause };
  }
};

const currentDirectory = (): string | undefined => {
  try {
    return process.cwd();
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

const windowsPathEntries = (value: string): readonly string[] => {
  const entries: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '"' && (quoted || index === start)) quoted = !quoted;
    else if (value[index] === ";" && !quoted) {
      entries.push(value.slice(start, index));
      start = index + 1;
    }
  }
  entries.push(value.slice(start));
  return entries.flatMap((entry) => {
    if (entry === "") return [];
    if (entry.startsWith('"') && entry.endsWith('"') && entry.length >= 2)
      return entry.length === 2 ? [] : [entry.slice(1, -1)];
    return entry.includes('"') ? [] : [entry];
  });
};

const WINDOWS_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([".com", ".exe"]);

const WINDOWS_BATCH_EXTENSIONS: ReadonlySet<string> = new Set([".bat", ".cmd"]);

export interface WindowsPathSearchFailure {
  readonly kind: "invalid_extension";
  readonly extension: string;
}

export const windowsPathCandidates = (
  commands: string | readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
  search: {
    readonly cwd?: string;
    readonly allowBatch?: boolean;
    readonly relativeEntries?: "skip";
  } = {},
): Result<Iterable<PathSearchCandidate>, WindowsPathSearchFailure> => {
  const selected = snapshotEnvironment(environment, "win32");
  const listed = typeof commands === "string" ? [commands] : commands;
  const extensions = (selected.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((extension) => extension !== "");
  const namedExtension = (command: string): string | undefined => {
    const extension = win32.extname(command).toLowerCase();
    return extension !== "" &&
      (extension === "." ||
        WINDOWS_IMAGE_EXTENSIONS.has(extension) ||
        WINDOWS_BATCH_EXTENSIONS.has(extension) ||
        extensions.some((listed) => listed.toLowerCase() === extension))
      ? extension
      : undefined;
  };
  const invalid = listed.every(
    (command) => namedExtension(command) !== undefined,
  )
    ? undefined
    : extensions.find(
        (extension) =>
          !extension.startsWith(".") || /[\\/:\0]/u.test(extension),
      );
  if (invalid !== undefined)
    return err({ kind: "invalid_extension", extension: invalid });
  const runnable = (extension: string): boolean => {
    const lower = extension.toLowerCase();
    return (
      WINDOWS_IMAGE_EXTENSIONS.has(lower) ||
      (search.allowBatch === true && WINDOWS_BATCH_EXTENSIONS.has(lower))
    );
  };
  const spelled = (command: string): string[] => {
    const explicit = namedExtension(command);
    if (explicit !== undefined) return runnable(explicit) ? [command] : [];
    return extensions
      .filter(runnable)
      .map((extension) => `${command}${extension}`);
  };
  const qualified = (command: string): boolean =>
    /[\\/]/u.test(command) || win32.parse(command).root !== "";
  const located = listed.filter(qualified).flatMap(spelled);
  const names = listed
    .filter((command) => !qualified(command))
    .flatMap(spelled);
  const entries = windowsPathEntries(selected.PATH ?? "");
  return ok({
    *[Symbol.iterator]() {
      for (const name of located) {
        const workingDirectory = isQualifiedCallerPath(name, "win32")
          ? name
          : (search.cwd ?? currentDirectory());
        if (workingDirectory === undefined) continue;
        yield {
          path: win32.resolve(workingDirectory, name),
          relativeEntry: false,
        };
      }
      if (names.length === 0) return;
      for (const directory of entries) {
        const relativeEntry = !isQualifiedCallerPath(directory, "win32");
        if (relativeEntry && search.relativeEntries === "skip") continue;
        const workingDirectory = relativeEntry
          ? (search.cwd ?? currentDirectory())
          : directory;
        if (workingDirectory === undefined) continue;
        for (const name of names)
          yield {
            path: win32.resolve(workingDirectory, directory, name),
            relativeEntry,
          };
      }
    },
  });
};

/**
 * The first executable file a bare command names on `environment`'s PATH, in
 * launcher search order. Entries that depend on the working directory are
 * skipped, and an invalid Windows PATHEXT finds nothing. Windows searches only
 * `.com` and `.exe` images, so the result can be launched directly.
 */
export const findExecutableOnPath = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string | undefined => {
  let candidates: Iterable<PathSearchCandidate> = [];
  if (platform === "win32") {
    const search = windowsPathCandidates(command, environment, {
      relativeEntries: "skip",
    });
    if (search.ok) candidates = search.value;
  } else {
    candidates = posixPathCandidates(command, environment.PATH ?? "", {
      relativeEntries: "skip",
    });
  }
  for (const { path } of candidates) {
    try {
      if (platform !== "win32") accessSync(path, constants.X_OK);
      if (statSync(path, { throwIfNoEntry: false })?.isFile() === true)
        return path;
    } catch {
      // Not executable here; the launcher would try the next entry.
    }
  }
  return undefined;
};
