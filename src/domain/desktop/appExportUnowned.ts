import { boundedList, describeBoundedList } from "../boundedList.js";
import { parentPath } from "../inventoryParentPath.js";
import { slashPrefixes } from "../../kernel/slashPrefixes.js";
import {
  STATE_PATH_INPUTS,
  STATE_PATH_INPUTS_MARKDOWN,
} from "./buildCapture.js";
import { versionAt, type DesktopStatePath } from "./desktopState.js";
import {
  isLockName,
  siblingLockTargets,
  runtimeFile,
  type RuntimeFileKind,
} from "./runtimeFiles.js";
import { relativeHomePath, stateDirectoryOf } from "./stateRoles.js";

const MAX_LISTED = 8;

const SHARED_PARENTS = [
  ".local/share",
  ".local/state",
  ".config",
  ".cache",
  ".local",
];

const topFolder = (file: string): string => {
  const shared = SHARED_PARENTS.find((parent) => file.startsWith(`${parent}/`));
  const rest = (
    shared === undefined ? file : file.slice(shared.length + 1)
  ).split("/");
  const [first = file] = rest;
  if (rest.length === 1) return file;
  if (shared !== undefined) return `${shared}/${first}`;
  return first.startsWith(".") ? first : parentPath(file);
};

export const unownedChangedFolders = (
  files: ReadonlyMap<string, DesktopStatePath>,
  owned: readonly string[],
  leftOut: (home: string) => boolean = () => false,
): readonly string[] => {
  const ownedPaths = new Set(owned);
  const holdingOwned = new Set(
    owned.flatMap((path) => [path, ...slashPrefixes(path)]),
  );
  const isOwned = (home: string) =>
    ownedPaths.has(home) ||
    slashPrefixes(home).some((folder) => ownedPaths.has(folder));
  const folders = new Set<string>();
  for (const [home, path] of files) {
    if (
      path.changes.length === 0 ||
      path.role === "shared_desktop" ||
      isOwned(home) ||
      leftOut(home)
    )
      continue;
    folders.add(
      [topFolder(home), parentPath(home)].find(
        (folder) => folder.length > 0 && !holdingOwned.has(folder),
      ) ?? home,
    );
  }
  return [...folders]
    .filter(
      (folder) => !slashPrefixes(folder).some((other) => folders.has(other)),
    )
    .sort();
};

export type RuntimeSeedKind = RuntimeFileKind;

export interface RuntimeSeeds {
  readonly kind: RuntimeSeedKind;
  readonly paths: readonly string[];
}

export const isLockFile = (
  file: string,
  stateDirectories: readonly string[],
  recorded: ReadonlySet<string> = new Set(),
): boolean => {
  if (isLockName(file)) return true;
  const name = file.split("/").at(-1) ?? "";
  const folder = parentPath(file);
  const besideItsFile = siblingLockTargets(file).some((locked) =>
    recorded.has(folder.length === 0 ? locked : `${folder}/${locked}`),
  );
  if (besideItsFile) return true;
  return (
    /\.(?:lock|lck)$/iu.test(name) &&
    (folder.length === 0 ||
      stateDirectories.some(
        (directory) => stateDirectoryOf(file, [directory]) === folder,
      ))
  );
};

const KINDS: readonly RuntimeSeedKind[] = ["web_storage", "cache"];
const KIND_LABELS: Readonly<Record<RuntimeSeedKind, string>> = {
  web_storage: "WebKit or Chromium storage",
  cache: "caches",
};

export const runtimeSeeds = (
  seedFiles: readonly string[],
): readonly RuntimeSeeds[] => {
  const byKind = new Map<RuntimeSeedKind, Set<string>>();
  for (const file of seedFiles) {
    const found = runtimeFile(file);
    if (found === undefined) continue;
    const paths = byKind.get(found.kind) ?? new Set();
    paths.add(found.path);
    byKind.set(found.kind, paths);
  }
  return KINDS.flatMap((kind) => {
    const paths = byKind.get(kind);
    return paths === undefined ? [] : [{ kind, paths: [...paths].sort() }];
  });
};

export const counted = (names: readonly string[]): string =>
  describeBoundedList(boundedList(names, MAX_LISTED), ", ");

const listed = (paths: readonly string[], markdown: boolean): string =>
  counted(paths.map((path) => (markdown ? `\`~/${path}\`` : `~/${path}`)));

const fromHome = (path: string, home: string): string => {
  const relative = path === home ? "" : relativeHomePath(path, home);
  return relative === null ? path : relative === "" ? "~" : `~/${relative}`;
};

export const unretainedOpenedDirectories = (
  opened: readonly string[],
  {
    home,
    contentRoots,
    stateDirectories,
  }: {
    readonly home: string;
    readonly contentRoots: readonly string[];
    readonly stateDirectories: readonly string[];
  },
): readonly string[] => {
  const retained = withinRoots(contentRoots);
  const relativeStates = stateDirectories
    .map((path) => relativeHomePath(path, home))
    .filter((path): path is string => path !== null);
  const isLock = (path: string) => {
    const relative = relativeHomePath(path, home);
    return relative !== null && isLockFile(relative, relativeStates);
  };
  return [
    ...new Set(
      opened
        .filter((path) => !isLock(path))
        .map((path) => path.slice(0, path.lastIndexOf("/")) || "/")
        .filter((folder) => !retained(folder)),
    ),
  ];
};

export const unretainedOpenedLimitation = (
  directories: readonly string[],
  home: string,
): string | undefined =>
  directories.length === 0
    ? undefined
    : `The application held files open in ${counted(directories.map((directory) => fromHome(directory, home)))}, whose starting content was not retained; name them with ${STATE_PATH_INPUTS} to retain it.`;

export const heldOpenLimitation = (
  directories: readonly string[],
  home: string,
  seedFiles: readonly { readonly seed: string; readonly source: string }[],
): string | undefined => {
  if (directories.length === 0) return undefined;
  const held = withinRoots(directories);
  const there = seedFiles
    .filter((file) => held(file.source))
    .map((file) => file.seed);
  return `The application held files open in ${counted(directories.map((directory) => fromHome(directory, home)))}, whose content from before the capture was not retained: a file there is seeded only when the capture retained it, such as one written during the capture; the seed holds ${there.length === 0 ? "none" : listed(there, false)} from there.`;
};

export const leftOutLocksLimitation = (
  locks: readonly string[],
): string | undefined =>
  locks.length === 0
    ? undefined
    : `Left out of the seed: lock files the app holds while it runs, since a copied one makes the app find its profile or document in use and can keep it from starting: ${listed(locks, false)}. data/reset restores the seed without them.`;

export const unreadDconfLimitation = (
  databases: ReadonlyMap<string, DesktopStatePath>,
  seed: number,
): string | undefined => {
  const unread = [...databases].flatMap(([home, path]) => {
    const version = versionAt(path, seed);
    return version?.present === true &&
      version.checkpoint_index > 0 &&
      version.view_error !== null
      ? [
          {
            home,
            error: version.view_error,
            kind: version.view_failure?.kind,
            retained: version.sha256 !== null,
          },
        ]
      : [];
  });
  if (unread.length === 0) return undefined;
  const names = listed(
    unread.map(({ home }) => home),
    false,
  );
  const errors = [...new Set(unread.map(({ error }) => error))].join("; ");
  const recovery = new Set(
    unread.map(({ kind, retained }) => {
      if (!retained)
        return "Capture again with the changed dconf database retained.";
      switch (kind) {
        case "descriptor-unavailable":
          return "Export on Linux with readable /proc file descriptors to recover these settings.";
        case "not-installed":
          return "Export again where dconf-cli is installed, or with REA_DCONF_COMMAND naming dconf.";
        default:
          return "Review the reported dconf read failure before exporting again.";
      }
    }),
  );
  return `${names} changed by the seed checkpoint but could not be read (${errors}), so the app's settings stored in dconf, if any, are not seeded. ${[...recovery].join(" ")}`;
};

export const trashedFiles = (
  files: ReadonlyMap<string, DesktopStatePath>,
  seed: number,
): readonly string[] =>
  [...files]
    .filter(
      ([, path]) =>
        path.reasons.includes("desktop_trash") &&
        versionAt(path, seed)?.present === true,
    )
    .map(([home]) => home)
    .sort();

export const leftOutFiles = (
  files: ReadonlyMap<string, DesktopStatePath>,
  stateDirectories: readonly string[],
  selectedFiles: readonly string[] = [],
) => {
  const recorded = new Set(files.keys());
  const selected = new Set(selectedFiles);
  const besideRecordedFile = (home: string) => {
    const folder = parentPath(home);
    return siblingLockTargets(home).some((locked) =>
      recorded.has(folder.length === 0 ? locked : `${folder}/${locked}`),
    );
  };
  const isLeftOut = (home: string) => {
    if (!isLockFile(home, stateDirectories, recorded) || selected.has(home))
      return false;
    return besideRecordedFile(home) || files.get(home)?.role !== "document";
  };
  return isLeftOut;
};

export const unownedFoldersLimitation = (
  folders: readonly string[],
): string | undefined =>
  folders.length === 0
    ? undefined
    : `${String(folders.length)} file(s) or folder(s) under the home changed during the capture, which the bundle neither owns nor seeds, so the app starts without what it saved there, such as settings a first-run dialog writes: ${listed(folders, false)}. To own them, capture again naming them with ${STATE_PATH_INPUTS}.`;

export const runtimeSeedsLimitation = (
  seeds: readonly RuntimeSeeds[],
): string | undefined =>
  seeds.length === 0
    ? undefined
    : `The seed holds files the app keeps for its own running, seeded as captured: ${seeds.map(({ kind, paths }) => `${KIND_LABELS[kind]} ${listed(paths, false)}`).join("; ")}. A stale one can change how the app starts.`;

export const unownedReadmeNotes = (
  folders: readonly string[],
  seeds: readonly RuntimeSeeds[],
  locks: readonly string[],
): string =>
  [
    ...(folders.length === 0
      ? []
      : [
          `- Neither owned nor seeded, so the app starts without what it saved there: these files or folders, which changed
  during the capture, ${listed(folders, true)}.
  To own them, capture again naming them with ${STATE_PATH_INPUTS_MARKDOWN}.`,
        ]),
    ...(seeds.length === 0
      ? []
      : [
          `- Seeded as captured, though the app keeps them for its own running, so a stale one can change how it starts:
  ${seeds.map(({ kind, paths }) => `${KIND_LABELS[kind]} ${listed(paths, true)}`).join("; ")}.`,
        ]),
    ...(locks.length === 0
      ? []
      : [
          `- Left out of the seed: lock files the app holds while it runs, since a copied one can make it find its profile or document
  in use and keep it from starting: ${listed(locks, true)}.`,
        ]),
  ]
    .map((line) => `\n${line}`)
    .join("");

/** Index exact roots and both spellings of slash boundaries for repeated containment queries. */
export const withinRoots = (roots: readonly string[]) => {
  const exact = new Set(roots);
  return (path: string) =>
    exact.has(path) ||
    slashPrefixes(path).some(
      (prefix) => exact.has(prefix) || exact.has(prefix + "/"),
    );
};
