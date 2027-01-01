import { slashPrefixes } from "../../kernel/slashPrefixes.js";
import { groupByNonNullKey } from "../appendToMapList.js";
import type {
  DesktopApplicationCapture,
  DesktopStateChange,
} from "./desktopCapture.js";
import type { DesktopStatePath } from "./desktopState.js";
import { isWithinAny } from "./desktopStateDiff.js";
import { isLockName } from "./runtimeFiles.js";
import { SQLITE_SIDECARS } from "./stateFormats.js";

export type DesktopStateReason = DesktopStatePath["reasons"][number];

export type DesktopStateRole = DesktopStatePath["role"];

const SHARED_DESKTOP_PATHS = [
  ".cache",
  ".config/dconf",
  ".config/xfce4",
  ".config/gtk-3.0",
  ".config/gtk-4.0",
  ".config/pulse",
  ".local/share/recently-used.xbel",
  ".local/share/gvfs-metadata",
  ".Xauthority",
  ".ICEauthority",
];

const DESKTOP_TRASH = ".local/share/Trash";

export const applicationNames = (
  capture: DesktopApplicationCapture,
): ReadonlySet<string> => {
  const { application, session } = capture;
  const entryId = application.desktop_entry?.id ?? null;
  return new Set(
    [
      application.package.name?.split(":")[0],
      application.executable.path.split("/").at(-1),
      entryId?.split(".").at(-1),
      application.desktop_entry?.startup_wm_class,
      session.window_match?.class,
      session.window_match?.instance,
    ]
      .filter(
        (name): name is string => typeof name === "string" && name.length > 0,
      )
      .map((name) => name.toLowerCase()),
  );
};

export const isApplicationDconfGroup = (
  group: string,
  names: ReadonlySet<string>,
): boolean =>
  group
    .toLowerCase()
    .split("/")
    .some((segment) => names.has(segment));

export const relativeHomePath = (path: string, home: string): string | null =>
  path.startsWith(`${home}/`) ? path.slice(home.length + 1) : null;

const hiddenTail = (path: string): string | null => {
  const index = path.indexOf("/.");
  return index < 0 ? null : path.slice(index + 1);
};

export const stateDirectoryOf = (
  path: string,
  directories: readonly string[],
): string | undefined => {
  for (const directory of directories) {
    const parent = directory.slice(0, directory.lastIndexOf("/") + 1);
    if (!path.startsWith(parent)) continue;
    const folder = path.slice(parent.length).split("/")[0] ?? "";
    const name = directory.slice(parent.length).toLowerCase();
    const own = folder.toLowerCase();
    if (
      folder.length > 0 &&
      (own === name ||
        (own.startsWith(name) &&
          /^-?\d+(?:\.\d+)*$/u.test(own.slice(name.length))))
    )
      return `${parent}${folder}`;
  }
  return undefined;
};

export interface DesktopRoleFacts {
  readonly home: string;
  readonly stateDirectories: readonly string[];
  readonly stateTails: readonly string[];
  readonly selectedRoots: readonly string[];
  readonly selections: readonly {
    readonly path: string;
    readonly physical: string;
  }[];
  readonly namedInTitle: (path: string) => boolean;
  readonly openedFiles: ReadonlySet<string>;
  readonly sqliteSidecars?: ReadonlySet<string>;
}

const sqliteSidecarRoots = (
  roots: readonly string[],
  selected: ReadonlySet<string>,
): ReadonlySet<string> => {
  const present = new Set(roots);
  return new Set(
    roots.filter(
      (root) =>
        !selected.has(root) &&
        SQLITE_SIDECARS.some(
          ({ suffix }) =>
            root.endsWith(suffix) && present.has(root.slice(0, -suffix.length)),
        ),
    ),
  );
};

export const roleFacts = (
  capture: DesktopApplicationCapture,
): DesktopRoleFacts => {
  const { application, session, state, host } = capture;
  const named = application.state_directories.map((entry) => entry.path);
  const directories = new Set([...named, ...(state.state_directories ?? [])]);
  const stateDirectories = [...directories];
  const stateTails = named
    .map(hiddenTail)
    .filter((tail): tail is string => tail !== null);
  const tails = new Set(stateTails);
  const selections = [...(state.selected_paths ?? [])].sort(
    (left, right) => right.physical.length - left.physical.length,
  );
  const selected = new Set(
    selections.flatMap(({ path, physical }) => [path, physical]),
  );
  const sqliteSidecars = sqliteSidecarRoots(state.content_roots, selected);
  return {
    home: host.home,
    stateDirectories,
    stateTails,
    sqliteSidecars,
    selectedRoots: state.content_roots.filter((root) => {
      const relative = relativeHomePath(root, host.home);
      return (
        !sqliteSidecars.has(root) &&
        (selected.has(root) ||
          (!directories.has(root) &&
            (relative === null || !tails.has(relative))))
      );
    }),
    selections,
    namedInTitle: titleMatcher(
      host.home,
      session.windows
        .filter((window) => window.application)
        .flatMap((window) => window.titles),
      selections,
    ),
    openedFiles: new Set(session.opened_files.map((file) => file.path)),
  };
};

const FILENAME_CHARACTER = /[\p{L}\p{M}\p{N}._~-]/u;

const FILENAME_RUNS = new RegExp(`${FILENAME_CHARACTER.source}+`, "gu");
const LEADING_PART = new RegExp(`^${FILENAME_RUNS.source}`, "u");
const MIN_BARE_NAME = 3;
const MIN_INDEXED_TITLES = 32;
const MIN_INDEXED_PATHS = 32;
const MAX_INDEXED_PARTS = 16_384;
const MAX_TITLES_PER_PART = 2;

interface TitleIndex {
  readonly parts: ReadonlyMap<string, readonly string[] | null>;
  readonly bareTitles: ReadonlyMap<string, readonly string[]>;
}

const indexTitles = (titles: readonly string[]): TitleIndex | undefined => {
  const parts = new Map<string, readonly string[] | null>();
  const bareTitles = new Map<string, readonly string[]>();
  for (const title of titles) {
    const single = [title];
    for (const match of title.matchAll(FILENAME_RUNS)) {
      const part = match[0];
      if (
        title[match.index - 1] !== "/" &&
        title[match.index + part.length] !== "/"
      )
        bareTitles.set(part, single);
      const previous = parts.get(part);
      if (previous === null || previous?.at(-1) === title) continue;
      if (previous === undefined) parts.set(part, single);
      else
        parts.set(
          part,
          previous.length < MAX_TITLES_PER_PART ? [...previous, title] : null,
        );
      if (parts.size > MAX_INDEXED_PARTS) return undefined;
    }
  }
  return { parts, bareTitles };
};

const NEVER_NAMED = [".cache", ".config/dconf"];

const spelledIn = (title: string, spelling: string): boolean => {
  for (
    let at = title.indexOf(spelling);
    at >= 0;
    at = title.indexOf(spelling, at + 1)
  ) {
    const end = at + spelling.length;
    const before = Array.from(title.slice(Math.max(0, at - 2), at)).at(-1);
    const after = Array.from(title.slice(end, end + 2))[0];
    if (
      (before === undefined || !FILENAME_CHARACTER.test(before)) &&
      (after === undefined || !FILENAME_CHARACTER.test(after)) &&
      after !== "/" &&
      (before !== "/" || spelling.startsWith("/"))
    )
      return true;
  }
  return false;
};

const candidateTitles = (
  name: string,
  path: string,
  { parts, bareTitles }: TitleIndex,
) => {
  let spelling = name;
  const first = LEADING_PART.exec(name)?.[0];
  if (first !== undefined) {
    const matches = parts.get(first);
    if (matches === undefined || matches?.length === 1) return matches;
    const bare = bareTitles.get(first);
    if (bare === undefined || name.length < MIN_BARE_NAME) spelling = path;
    else if (first === name) return bare;
  }
  for (const part of spelling.match(FILENAME_RUNS) ?? []) {
    const matches = parts.get(part);
    if (matches !== null) return matches;
  }
  return null;
};

const namedInTitles = (
  path: string,
  home: string,
  titles: readonly string[],
  index: TitleIndex | undefined,
): boolean => {
  const relative = relativeHomePath(path, home);
  if (relative !== null && isWithinAny(relative, NEVER_NAMED)) return false;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const candidates =
    index === undefined ? null : candidateTitles(name, relative ?? path, index);
  if (candidates === undefined) return false;
  const matches = (title: string) =>
    title.includes(name) &&
    ((name.length >= MIN_BARE_NAME && spelledIn(title, name)) ||
      (relative !== null && spelledIn(title, `~/${relative}`)) ||
      spelledIn(title, path));
  return (candidates ?? titles).some(matches);
};

const selectedSpelling = (
  path: string,
  { path: selected, physical }: DesktopRoleFacts["selections"][number],
): string => {
  const suffix = path.slice(physical.length);
  return suffix.startsWith("/")
    ? selected.replace(/\/+$/u, "") + suffix
    : selected + suffix;
};

export const titleMatcher = (
  home: string,
  observedTitles: readonly string[],
  selections: DesktopRoleFacts["selections"],
) => {
  if (observedTitles.length === 0) return () => false;
  const titles = [...new Set(observedTitles)];
  let lookups = 0;
  let index: TitleIndex | undefined;
  const aliases = groupByNonNullKey(selections, ({ path, physical }) =>
    path === physical ? null : physical,
  );
  return (path: string): boolean => {
    lookups += 1;
    if (lookups === MIN_INDEXED_PATHS && titles.length >= MIN_INDEXED_TITLES)
      index = indexTitles(titles);
    if (namedInTitles(path, home, titles, index)) return true;
    if (aliases.size === 0) return false;
    return [path, ...slashPrefixes(path)].some((prefix) =>
      aliases
        .get(prefix)
        ?.some((selection) =>
          namedInTitles(selectedSpelling(path, selection), home, titles, index),
        ),
    );
  };
};

export const stateReasons = (
  facts: DesktopRoleFacts,
  path: string,
  changes: readonly DesktopStateChange[],
  dconfApplicationKeys: boolean,
): readonly DesktopStateReason[] => {
  const relative = relativeHomePath(path, facts.home);
  const reasons: DesktopStateReason[] = [];
  if (
    changes.some((change) => change.in_state_directory) ||
    stateDirectoryOf(path, facts.stateDirectories) !== undefined ||
    (relative !== null &&
      stateDirectoryOf(relative, facts.stateTails) !== undefined)
  )
    reasons.push("state_directory");
  if (
    changes.some((change) => change.opened_by_application) ||
    facts.openedFiles.has(path)
  )
    reasons.push("opened_by_application");
  if (facts.namedInTitle(path)) reasons.push("named_in_window_title");
  if (isWithinAny(path, facts.selectedRoots)) reasons.push("selected_path");
  if (dconfApplicationKeys) reasons.push("dconf_application_keys");
  if (relative !== null && isWithinAny(relative, SHARED_DESKTOP_PATHS))
    reasons.push("desktop_service");
  if (relative !== null && isWithinAny(relative, [DESKTOP_TRASH]))
    reasons.push("desktop_trash");
  return reasons;
};

export const selectedHomePath = (
  facts: DesktopRoleFacts,
  path: string,
): string | null => {
  const selection = facts.selections.find(({ physical }) =>
    isWithinAny(path, [physical]),
  );
  return (
    (selection === undefined
      ? null
      : relativeHomePath(selectedSpelling(path, selection), facts.home)) ??
    relativeHomePath(path, facts.home)
  );
};

export const stateRole = (
  reasons: readonly DesktopStateReason[],
  selectedAs: string | null = null,
): DesktopStateRole => {
  if (reasons.includes("desktop_trash")) return "shared_desktop";
  const shared = reasons.includes("desktop_service");
  if (
    reasons.includes("dconf_application_keys") ||
    (reasons.includes("state_directory") && !shared)
  )
    return "application_state";
  if (reasons.includes("named_in_window_title")) return "document";
  if (reasons.includes("selected_path"))
    return selectedAs !== null &&
      (selectedAs.startsWith(".") || isLockName(selectedAs))
      ? "application_state"
      : "document";
  if (reasons.includes("opened_by_application") && !shared)
    return "application_state";
  if (shared) return "shared_desktop";
  return "unrelated";
};
