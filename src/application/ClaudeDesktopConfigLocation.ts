import { lstatSync, opendirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { err, ok, type Result } from "../domain/result.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import {
  windowsAppDataRoots,
  type MsixPackageView,
} from "../filesystem/MsixPackageStorage.js";
import { errorMessage } from "../kernel/errorMessage.js";

const CONFIG_FILE = "claude_desktop_config.json";

const PROCESS_VIEW_PROBES = 8;

const ROAMING_DIRECTORY_LIMIT = 64;
const ROAMING_DEPTH_LIMIT = 4;
const ROAMING_ENTRY_LIMIT = 1024;
const PROBES_PER_DIRECTORY = 2;

const CLAUDE_DESKTOP_PACKAGES = [
  {
    family: "Claude_pzs8sxrjxfjjc",
    readsPackageStorage: true,
  },
  {
    family: "AnthropicPBC.Claude_fnn82j28hfe8t",
    readsPackageStorage: false,
  },
] as const;

type ClaudeDesktopPackage = (typeof CLAUDE_DESKTOP_PACKAGES)[number];

const claudeDesktopPackage = (
  family: string,
): ClaudeDesktopPackage | undefined =>
  CLAUDE_DESKTOP_PACKAGES.find(
    (known) => known.family.toLowerCase() === family.toLowerCase(),
  );

const dataDirectory = (local: string, known: ClaudeDesktopPackage): string =>
  join(local, "Claude-Data", known.family.toLowerCase());

const CLAUDE_PACKAGE_FAMILY =
  /^(?:AnthropicPBC\.)?Claude_[0-9a-hjkmnp-tv-z]{13}$/iu;

export interface ClaudeDesktopLocation {
  readonly configPath: string;
  readonly markerPath: string;
  readonly msixPackage?: MsixPackageView;
}

export interface ClaudeDesktopLocationFailure {
  readonly path: string;
  readonly message: string;
  readonly msixPackage?: MsixPackageView;
}

export interface ClaudeDesktopLocationFileSystem {
  readonly readdir: (path: string, limit?: number) => readonly string[];
  readonly lstat: (path: string) => {
    isFile(): boolean;
    isDirectory(): boolean;
  };
  readonly realpath: (path: string) => string;
}

const readNames = (path: string, limit: number): string[] => {
  const directory = opendirSync(path);
  const names: string[] = [];
  try {
    while (names.length < limit) {
      const entry = directory.readSync();
      if (entry === null) break;
      names.push(entry.name);
    }
  } finally {
    directory.closeSync();
  }
  return names;
};

const systemFileSystem: ClaudeDesktopLocationFileSystem = {
  readdir: (path, limit) =>
    limit === undefined ? readdirSync(path) : readNames(path, limit),
  lstat: (path) => lstatSync(path),
  realpath: (path) => realpathSync.native(path),
};

export const resolveWindowsClaudeDesktopLocation = (
  home: string,
  env: Readonly<NodeJS.ProcessEnv>,
  fileSystem: ClaudeDesktopLocationFileSystem = systemFileSystem,
): Result<ClaudeDesktopLocation, ClaudeDesktopLocationFailure> => {
  const roots = windowsAppDataRoots(home, env);
  const appDataDirectory = join(roots.roaming, "Claude");
  const appDataConfigPath = join(appDataDirectory, CONFIG_FILE);
  const packagesDirectory = join(roots.local, "Packages");
  let families: readonly string[];
  try {
    families = fileSystem
      .readdir(packagesDirectory)
      .filter((name) => CLAUDE_PACKAGE_FAMILY.test(name));
  } catch (cause: unknown) {
    if (!isMissingPathError(cause))
      return err({
        path: packagesDirectory,
        message: `MSIX package storage ${packagesDirectory} could not be inspected, so REA cannot establish whether Claude Desktop reads ${appDataConfigPath} or a package-private copy: ${errorMessage(cause)}. Repair access to that directory, then rerun.`,
      });
    families = [];
  }
  const installed: { family: string; known: ClaudeDesktopPackage }[] = [];
  const foreign: string[] = [];
  for (const family of families) {
    const known = claudeDesktopPackage(family);
    if (known === undefined) foreign.push(family);
    else installed.push({ family, known });
  }
  if (foreign.length > 0)
    return err({
      path: join(packagesDirectory, foreign[0] ?? ""),
      message: `MSIX package storage ${foreign.map((name) => join(packagesDirectory, name)).join(", ")} has an unrecognized Claude Desktop package identity or deployment (the supported identities are ${CLAUDE_DESKTOP_PACKAGES.map(({ family }) => family).join(" and ")}). REA cannot establish which ${CONFIG_FILE} that package reads and does not fall back to ${appDataConfigPath}. Quit Claude Desktop fully and register REA in the configuration the installed app reads.`,
    });
  if (installed.length > 1)
    return err({
      path: join(packagesDirectory, installed[0]?.family ?? ""),
      message: `MSIX package storage ${installed.map(({ family }) => join(packagesDirectory, family)).join(" and ")} holds more than one Claude Desktop package. REA cannot establish which one is in use, so it does not choose a ${CONFIG_FILE} and does not fall back to ${appDataConfigPath}. Uninstall the Claude Desktop you do not use and rerun, or quit Claude Desktop fully and register REA by hand in the configuration it reads.`,
    });
  const [selected] = installed;
  if (selected === undefined) {
    for (const known of CLAUDE_DESKTOP_PACKAGES) {
      const data = dataDirectory(roots.local, known);
      const left = present(fileSystem, data);
      if (!left.ok) return left;
      if (left.value)
        return err({
          path: join(data, CONFIG_FILE),
          message: `Claude Desktop data remains at ${data}, but its MSIX package ${known.family} is not installed for this Windows account. REA cannot establish which ${CONFIG_FILE} the installed Claude Desktop reads and does not fall back to ${appDataConfigPath}. Quit Claude Desktop fully and register REA by hand in the configuration it reads.`,
        });
    }
    return ok({ configPath: appDataConfigPath, markerPath: appDataDirectory });
  }
  const { family, known } = selected;
  const data = dataDirectory(roots.local, known);
  const dataConfigPath = join(data, CONFIG_FILE);
  const moved = present(fileSystem, data);
  const container = join(packagesDirectory, family);
  const privateRoaming = join(container, "LocalCache", "Roaming");
  const privateDirectory = join(privateRoaming, "Claude");
  const privateConfigPath = join(privateDirectory, CONFIG_FILE);
  const privateCopy = present(fileSystem, privateConfigPath);
  const packageView = (): MsixPackageView => ({
    packageFamilyName: family,
    privateConfigPath,
    appDataConfigPath,
    virtualizedRoots: [roots.roaming, roots.local],
    processView: processView(
      fileSystem,
      privateRoaming,
      roots.roaming,
      privateCopy.ok && privateCopy.value,
    ),
  });
  const unresolved = (
    failure: Omit<ClaudeDesktopLocationFailure, "msixPackage">,
  ): Result<never, ClaudeDesktopLocationFailure> =>
    err({ ...failure, msixPackage: packageView() });
  if (!moved.ok) return unresolved(moved.error);
  if (moved.value) {
    const thirdPartyConfigPath = join(roots.local, "Claude-3p", CONFIG_FILE);
    const thirdParty = present(fileSystem, thirdPartyConfigPath);
    if (!thirdParty.ok) return unresolved(thirdParty.error);
    if (thirdParty.value)
      return unresolved({
        path: thirdPartyConfigPath,
        message: `Claude Desktop keeps its data at ${data}, and ${thirdPartyConfigPath} holds a third-party deployment configuration. REA cannot establish which deployment the installed app runs, so it does not choose between ${dataConfigPath} and ${thirdPartyConfigPath}. Quit Claude Desktop fully and register REA by hand in the configuration it reads.`,
      });
    return ok({
      configPath: dataConfigPath,
      markerPath: container,
      msixPackage: { ...packageView(), dataConfigPath },
    });
  }
  if (!known.readsPackageStorage)
    return unresolved({
      path: container,
      message: `Claude Desktop is installed as MSIX package ${family}, which has not moved its data to ${data}. REA cannot establish which ${CONFIG_FILE} that package reads before the move or in a third-party deployment, and does not fall back to ${appDataConfigPath}. If Claude Desktop has never been started, start it once, quit it fully, then rerun. Otherwise, quit Claude Desktop fully and register REA by hand in the configuration it reads.`,
    });
  if (!privateCopy.ok) return privateCopy;
  const appDataCopy = privateCopy.value
    ? ok(false)
    : present(fileSystem, appDataConfigPath);
  if (!appDataCopy.ok) return appDataCopy;
  return ok({
    configPath:
      privateCopy.value || !appDataCopy.value
        ? privateConfigPath
        : appDataConfigPath,
    markerPath: container,
    msixPackage: packageView(),
  });
};

const processView = (
  fileSystem: ClaudeDesktopLocationFileSystem,
  privateRoaming: string,
  appDataRoaming: string,
  privateConfig: boolean,
): MsixPackageView["processView"] => {
  const entryBudget = { inspected: 0 };
  const ownProbes = privateConfig
    ? [join("Claude", CONFIG_FILE)]
    : claudeFolderProbes(fileSystem, privateRoaming, entryBudget);
  const probes =
    ownProbes.length > 0
      ? ownProbes
      : roamingProbes(fileSystem, privateRoaming, entryBudget);
  let view: MsixPackageView["processView"] = "unknown";
  for (const probe of probes) {
    let privateTarget: string;
    try {
      privateTarget = fileSystem.realpath(join(privateRoaming, probe));
    } catch (cause: unknown) {
      void cause;
      continue;
    }
    const appDataPath = join(appDataRoaming, probe);
    const first = resolveAppData(fileSystem, appDataPath);
    if (first === undefined) return "unknown";
    if (first === privateTarget) return "redirected";
    if (!isPrivateFile(fileSystem, privateRoaming, probe)) continue;
    const second = resolveAppData(fileSystem, appDataPath);
    if (second === undefined) return "unknown";
    if (second === privateTarget) return "redirected";
    if (second === first) view = "direct";
  }
  return view;
};

const resolveAppData = (
  fileSystem: ClaudeDesktopLocationFileSystem,
  path: string,
): string | null | undefined => {
  try {
    return fileSystem.realpath(path);
  } catch (cause: unknown) {
    return isMissingPathError(cause) ? null : undefined;
  }
};

const claudeFolderProbes = (
  fileSystem: ClaudeDesktopLocationFileSystem,
  privateRoaming: string,
  entryBudget: { inspected: number },
): readonly string[] => {
  try {
    const remaining = ROAMING_ENTRY_LIMIT - entryBudget.inspected;
    if (remaining <= 0) return [];
    const names = fileSystem.readdir(join(privateRoaming, "Claude"), remaining);
    entryBudget.inspected += names.length;
    const probes: string[] = [];
    for (const name of names) {
      if (isPrivateFile(fileSystem, privateRoaming, join("Claude", name))) {
        probes.push(join("Claude", name));
        if (probes.length === PROCESS_VIEW_PROBES) break;
      }
    }
    return probes;
  } catch (cause: unknown) {
    void cause;
    return [];
  }
};

const roamingProbes = (
  fileSystem: ClaudeDesktopLocationFileSystem,
  privateRoaming: string,
  entryBudget: { inspected: number },
): readonly string[] => {
  const probes: string[] = [];
  const queue: { readonly path: string; readonly depth: number }[] = [
    { path: "", depth: 0 },
  ];
  for (
    let listed = 0;
    listed < ROAMING_DIRECTORY_LIMIT &&
    probes.length < PROCESS_VIEW_PROBES &&
    entryBudget.inspected < ROAMING_ENTRY_LIMIT;
    listed++
  ) {
    const directory = queue.shift();
    if (directory === undefined) break;
    let names: readonly string[];
    try {
      const enumerated = fileSystem.readdir(
        join(privateRoaming, directory.path),
        ROAMING_ENTRY_LIMIT - entryBudget.inspected,
      );
      entryBudget.inspected += enumerated.length;
      names = [...enumerated].sort();
    } catch (cause: unknown) {
      void cause;
      continue;
    }
    let taken = 0;
    for (const name of names) {
      const wantsFile = taken < PROBES_PER_DIRECTORY;
      const wantsFolder =
        directory.depth < ROAMING_DEPTH_LIMIT &&
        listed + queue.length < ROAMING_DIRECTORY_LIMIT - 1;
      if (!wantsFile && !wantsFolder) break;
      const path = join(directory.path, name);
      const entry = entryKind(fileSystem, join(privateRoaming, path));
      if (entry === "file" && wantsFile) {
        probes.push(path);
        taken += 1;
        if (probes.length === PROCESS_VIEW_PROBES) break;
      } else if (entry === "directory" && wantsFolder)
        queue.push({ path, depth: directory.depth + 1 });
    }
  }
  return probes;
};

const isPrivateFile = (
  fileSystem: ClaudeDesktopLocationFileSystem,
  privateRoaming: string,
  path: string,
): boolean => entryKind(fileSystem, join(privateRoaming, path)) === "file";

const entryKind = (
  fileSystem: ClaudeDesktopLocationFileSystem,
  path: string,
): "file" | "directory" | undefined => {
  try {
    const entry = fileSystem.lstat(path);
    return entry.isFile()
      ? "file"
      : entry.isDirectory()
        ? "directory"
        : undefined;
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
};

const present = (
  fileSystem: ClaudeDesktopLocationFileSystem,
  path: string,
): Result<boolean, ClaudeDesktopLocationFailure> => {
  try {
    fileSystem.lstat(path);
    return ok(true);
  } catch (cause: unknown) {
    if (isMissingPathError(cause)) return ok(false);
    return err({
      path,
      message: `${path} could not be inspected, so REA cannot establish which ${CONFIG_FILE} Claude Desktop's MSIX package reads: ${errorMessage(cause)}. Repair access to that path, then rerun.`,
    });
  }
};
