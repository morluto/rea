import { lstat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";

import type { DesktopApplicationInventory } from "../../domain/desktop/desktopCapture.js";
import { isWithinAny } from "../../domain/desktop/desktopStateDiff.js";
import { SQLITE_SIDECARS } from "../../domain/desktop/stateFormats.js";
import type { WindowMatching } from "../../ports/DesktopApplicationSession.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import { canonicalCallerPath } from "../../filesystem/canonicalCallerPath.js";
import type { CheckpointScope } from "./DesktopCheckpointRecorder.js";

const unique = (paths: readonly string[]) => [...new Set(paths)];

const unresolvedStateDirectory = (cause: unknown): boolean => {
  const code = (cause as NodeJS.ErrnoException).code;
  return (
    code === "ENOENT" ||
    code === "EACCES" ||
    code === "EPERM" ||
    code === "ENOTDIR" ||
    code === "ELOOP"
  );
};

const canonicalStateDirectory = async (path: string): Promise<string> => {
  try {
    return await canonicalCallerPath(path);
  } catch (cause: unknown) {
    if (!unresolvedStateDirectory(cause)) throw cause;
    return absoluteCallerPath(path);
  }
};

const pathKind = async (path: string): Promise<"file" | "directory"> =>
  (await lstat(path).then(
    (stats) => stats.isDirectory(),
    (cause: unknown) => {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw cause;
    },
  ))
    ? "directory"
    : "file";

export interface SelectedPath {
  readonly path: string;
  readonly physical: string;
  readonly kind: "file" | "directory";
}

export interface CaptureScope {
  readonly scope: CheckpointScope;
  readonly selectedPaths: readonly SelectedPath[];
  readonly broadArguments: readonly string[];
}

const SCOPE_PATH_CONCURRENCY = 16;

const mapBounded = async <T, U>(
  items: readonly T[],
  fn: (item: T) => Promise<U>,
): Promise<U[]> => {
  if (items.length <= 1) return Promise.all(items.map(fn));
  const results = new Array<U>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(SCOPE_PATH_CONCURRENCY, items.length) },
      worker,
    ),
  );
  return results;
};

export const captureScope = async (
  request: {
    readonly arguments: readonly string[];
    readonly statePaths: readonly string[];
    readonly excludes: readonly string[];
    readonly maxEntries: number;
  },
  inventory: DesktopApplicationInventory,
  home: string,
  output: string,
): Promise<CaptureScope> => {
  const canonical = (paths: readonly string[]) =>
    mapBounded(paths, (path) => canonicalCallerPath(path));
  const named = (paths: readonly string[]) =>
    mapBounded(paths, async (path) => ({
      path: absoluteCallerPath(path),
      physical: await canonicalCallerPath(path),
    }));
  const stateDirectories = await mapBounded(
    inventory.state_directories,
    (entry) => canonicalStateDirectory(entry.path),
  );
  const argumentPaths = await named(
    request.arguments.filter((value) => isAbsolute(value)),
  );
  const broadArguments = unique(
    argumentPaths
      .map(({ physical }) => physical)
      .filter((path) => isWithinAny(home, [path])),
  );
  const broad = new Set(broadArguments);
  const selectedPaths = await mapBounded(
    [
      ...new Map(
        [
          ...(await named(request.statePaths)),
          ...argumentPaths.filter(
            ({ physical }) => !broad.has(physical),
          ),
        ].map((entry) => [entry.path, entry]),
      ).values(),
    ],
    async (entry) => ({
      ...entry,
      kind: await pathKind(entry.physical),
    }),
  );
  const selected = unique(selectedPaths.map(({ physical }) => physical));
  const contentRoots = unique([
    ...stateDirectories,
    ...selected,
    ...selectedPaths.flatMap(({ physical, kind }) =>
      kind === "directory"
        ? []
        : SQLITE_SIDECARS.map(({ suffix }) => `${physical}${suffix}`),
    ),
  ]);
  return {
    scope: {
      roots: unique([
        home,
        ...contentRoots.filter((path) => !isWithinAny(path, [home])),
      ]),
      contentRoots,
      stateDirectories,
      excluded: unique([output, ...(await canonical(request.excludes))]),
      maxEntries: request.maxEntries,
    },
    selectedPaths,
    broadArguments,
  };
};

export const applicationWindowMatching = (
  inventory: DesktopApplicationInventory,
): WindowMatching => {
  const flatpak = inventory.package.kind === "flatpak";
  const executable = basename(inventory.executable.path);
  return {
    names: new Set(
      [
        inventory.desktop_entry?.startup_wm_class,
        flatpak && executable === "flatpak" ? null : executable,
        inventory.desktop_entry?.id,
        inventory.desktop_entry?.id?.split(".").at(-1),
        flatpak ? inventory.package.name : null,
      ]
        .filter(
          (name): name is string => typeof name === "string" && name.length > 0,
        )
        .map((name) => name.toLowerCase()),
    ),
    byPid: !flatpak,
  };
};
