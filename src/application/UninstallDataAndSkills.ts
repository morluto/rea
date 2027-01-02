import {
  appendCallerPath,
  hasParentTraversal,
} from "../filesystem/callerPath.js";
import { posix, win32 } from "node:path";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";
import {
  defaultKunaCacheDirectory,
  ghidraBridgeBundleCacheDirectory,
  sameLexicalDirectory,
  withinLexicalDirectory,
} from "../filesystem/cacheDirectory.js";
import { isEnoentError } from "./ClientConfigPath.js";
import { defaultDarwinHelperCacheDirectory } from "../process/DarwinHelperCache.js";
import { linuxHopperReleaseCacheDirectory } from "./LinuxHopperCacheDirectory.js";

import {
  isManagedSkillManifest,
  MANAGED_SKILL_FILES,
  type SkillDestination,
} from "./SetupSkill.js";

import {
  aggregateUninstallStatus,
  item,
  type ManagedPathStats,
  type UninstallAction,
  type UninstallFileSystem,
  type UninstallItem,
} from "./UninstallShared.js";

export const purgeSelectedData = async (
  home: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  fileSystem: UninstallFileSystem,
): Promise<readonly UninstallItem[]> => {
  const items: UninstallItem[] = [];
  const directories: string[] = [];
  let custom: string | undefined;
  if (platform === "darwin" || platform === "linux") {
    const defaultCache = defaultKunaCacheDirectory(environment, platform, home);
    directories.push(defaultCache);
    directories.push(
      ghidraBridgeBundleCacheDirectory(environment, platform, home),
    );
    custom = environment.REA_KUNA_CACHE_DIR;
    if (
      custom !== undefined &&
      custom !== defaultCache &&
      !sameLexicalDirectory(custom, defaultCache, platform)
    )
      items.push(
        item(
          "kuna-custom-cache",
          "retained",
          `Caller-selected Kuna cache ${custom} was retained because purge does not establish ownership of that entire directory.`,
        ),
      );
    else custom = undefined;
  }
  if (platform === "darwin")
    directories.push(defaultDarwinHelperCacheDirectory(home));
  if (platform === "linux") {
    const hopper = linuxHopperReleaseCacheDirectory(environment, home);
    if (hopper.ok) directories.push(hopper.value);
    else items.push(item("hopper-releases", "failed", hopper.error.message));
  }
  const pathApi = platform === "win32" ? win32 : posix;
  const reaRoot = appendCallerPath(home, ".rea", platform);
  const resolve = async (path: string): Promise<string[] | undefined> => {
    const lexical = hasParentTraversal(path) ? [] : [path];
    if (fileSystem.realpath === undefined)
      return lexical.length === 0 ? undefined : lexical;
    try {
      return [...lexical, await fileSystem.realpath(path)];
    } catch (cause: unknown) {
      const code = reportedSystemCode(cause);
      return code === "ENOENT" || code === "ENOTDIR" ? lexical : undefined;
    }
  };
  const selections = custom === undefined ? [] : await resolve(custom);
  const purge = async (root: string, names: readonly string[]) => {
    const kept: { readonly name: string; readonly unknown: boolean }[] = [];
    for (const name of names) {
      const targets = await resolve(appendCallerPath(root, name, platform));
      const contains =
        custom !== undefined &&
        (selections === undefined ||
          targets === undefined ||
          targets.some((target) =>
            selections.some((selection) =>
              withinLexicalDirectory(selection, target, platform),
            ),
          ));
      if (contains)
        kept.push({
          name,
          unknown: selections === undefined || targets === undefined,
        });
    }
    const keptItems = kept.map(({ name, unknown }) =>
      item(
        name,
        "retained",
        unknown
          ? `${appendCallerPath(root, name, platform)} was retained because purge could not establish whether it contains the caller-selected Kuna cache ${custom}.`
          : `${appendCallerPath(root, name, platform)} was retained because it contains the caller-selected Kuna cache ${custom}, which purge does not remove.`,
      ),
    );
    const owned = names.filter(
      (name) => !kept.some((entry) => entry.name === name),
    );
    return async () => [
      ...keptItems,
      ...(await purgeManagedData(root, fileSystem, owned, platform)),
    ];
  };
  const reaPlan = await purge(reaRoot, ["cache", "state"]);
  const plans: (() => Promise<readonly UninstallItem[]>)[] = [];
  for (const directory of directories)
    plans.push(
      await purge(pathApi.dirname(directory), [pathApi.basename(directory)]),
    );
  items.unshift(...(await reaPlan()));
  for (const plan of plans) items.push(...(await plan()));
  return items;
};

const purgeManagedData = async (
  root: string,
  fileSystem: UninstallFileSystem,
  names: readonly string[],
  platform?: NodeJS.Platform,
): Promise<readonly UninstallItem[]> => {
  try {
    const stats = await fileSystem.stat(root);
    const linked = stats.isSymbolicLink();
    if (linked || stats.isDirectory?.() !== true)
      return names.map((name) =>
        item(
          name,
          "retained",
          `REA did not remove this item because its managed data root ${root} is ${linked ? "a symbolic link" : "not a directory"}. Verify the root before removing its data manually.`,
        ),
      );
  } catch (cause: unknown) {
    return names.map((name) =>
      isEnoentError(cause)
        ? item(
            name,
            "skipped",
            `${appendCallerPath(root, name, platform)} does not exist.`,
          )
        : item(
            name,
            "failed",
            `The managed data root ${root} could not be verified. Check its permissions, then rerun uninstall.`,
          ),
    );
  }
  const items: UninstallItem[] = [];
  for (const name of names)
    items.push(
      await removeManagedPath(
        appendCallerPath(root, name, platform),
        name,
        fileSystem,
      ),
    );
  return items;
};

const removeManagedPath = async (
  path: string,
  name: string,
  fileSystem: UninstallFileSystem,
): Promise<UninstallItem> => {
  try {
    const stats = await fileSystem.stat(path);
    if (stats.isSymbolicLink())
      return item(
        name,
        "retained",
        "REA did not remove this item because its managed path is a symbolic link. Verify the link target before removing it manually.",
      );
    await fileSystem.remove(path);
    return item(name, "removed", `Removed ${path}.`);
  } catch (cause: unknown) {
    if (isEnoentError(cause))
      return item(name, "skipped", `${path} does not exist.`);
    const code = reportedSystemCode(cause);
    const blocked =
      typeof cause === "object" &&
      cause !== null &&
      "path" in cause &&
      typeof cause.path === "string"
        ? cause.path
        : undefined;
    return blocked !== undefined &&
      (code === "EBUSY" || code === "EPERM" || code === "EACCES")
      ? item(
          name,
          "failed",
          `${path} may be partly removed: ${blocked} is in use or protected (${code}). Close REA and any agent app that uses it, then delete ${path} by hand or run uninstall with purge again.`,
        )
      : item(
          name,
          "failed",
          "This item could not be removed. Check file permissions, then rerun uninstall.",
        );
  }
};

export const removeManagedSkills = async (
  destinations: readonly SkillDestination[],
  fileSystem: UninstallFileSystem,
  writeBlocker?: (path: string) => string | undefined,
  platform?: NodeJS.Platform,
): Promise<UninstallItem> => {
  const results = await Promise.all(
    destinations.map(({ client, path }) =>
      removeManagedSkill(
        path,
        `${client} (${path})`,
        fileSystem,
        writeBlocker,
        platform,
      ),
    ),
  );
  const outcomes = results.map(({ name, status, detail }): UninstallAction => ({
    status,
    detail: `${name}: ${status} (${detail})`,
  }));
  const actions = outcomes.filter(({ status }) => status !== "skipped");
  return {
    ...item(
      "skill",
      aggregateUninstallStatus(outcomes),
      outcomes.map(({ detail }) => detail).join(" "),
    ),
    ...(actions.length > 1 ? { actions } : {}),
  };
};

export const inspectManagedSkill = async (
  path: string,
  name: string,
  fileSystem: UninstallFileSystem,
  platform?: NodeJS.Platform,
): Promise<UninstallItem | undefined> => {
  let root: ManagedPathStats;
  try {
    root = await fileSystem.stat(path);
  } catch (cause: unknown) {
    return isEnoentError(cause)
      ? item(name, "skipped", "Skill directory does not exist.")
      : item(name, "failed", "Skill directory could not be inspected.");
  }
  if (root.isSymbolicLink())
    return item(name, "retained", "Skill directory is a symbolic link.");
  if (root.isDirectory?.() !== true)
    return item(name, "retained", "Skill path is not a directory.");

  const manifestPath = appendCallerPath(path, "SKILL.md", platform);
  try {
    const manifest = await fileSystem.stat(manifestPath);
    if (manifest.isSymbolicLink())
      return item(name, "retained", "Skill manifest is a symbolic link.");
    if (manifest.isFile?.() !== true)
      return item(name, "retained", "Skill manifest is not a regular file.");
  } catch (cause: unknown) {
    return isEnoentError(cause)
      ? item(name, "retained", "Skill ownership could not be established.")
      : item(name, "failed", "Skill manifest could not be inspected.");
  }
  let content: string;
  try {
    content = await (fileSystem.readRegularText?.(manifestPath) ??
      fileSystem.readText(manifestPath));
  } catch (cause: unknown) {
    return isEnoentError(cause)
      ? item(name, "retained", "Skill ownership could not be established.")
      : item(name, "failed", "Skill manifest could not be read.");
  }
  if (!isManagedSkillManifest(content))
    return item(name, "retained", "Skill manifest is not REA-owned.");

  return undefined;
};

const removeManagedSkill = async (
  path: string,
  name: string,
  fileSystem: UninstallFileSystem,
  writeBlocker?: (path: string) => string | undefined,
  platform?: NodeJS.Platform,
): Promise<UninstallItem> => {
  const inspection = await inspectManagedSkill(
    path,
    name,
    fileSystem,
    platform,
  );
  if (inspection !== undefined) return inspection;
  const blocker = writeBlocker?.(path);
  if (blocker !== undefined) return item(name, "failed", blocker);

  const manifestName = "SKILL.md";
  const otherFiles = MANAGED_SKILL_FILES.filter(
    (relativePath) => relativePath !== manifestName,
  );
  const results: UninstallItem[] = [];
  for (const relativePath of otherFiles)
    results.push(
      await removeManagedSkillFile(
        path,
        relativePath,
        name,
        fileSystem,
        platform,
      ),
    );
  if (
    results.some(({ status }) => status === "failed" || status === "retained")
  )
    results.push(
      item(
        name,
        "retained",
        "REA ownership manifest was retained because a managed file could not be safely removed.",
      ),
    );
  else {
    const manifest = await removeManagedSkillFile(
      path,
      manifestName,
      name,
      fileSystem,
      platform,
    );
    results.push(manifest);
    const directories =
      manifest.status === "removed"
        ? await removeEmptyManagedDirectories(path, name, fileSystem, platform)
        : undefined;
    if (directories !== undefined) results.push(directories);
  }
  const failed = results.find(({ status }) => status === "failed");
  if (failed !== undefined)
    return item(name, "failed", results.map(({ detail }) => detail).join(" "));
  if (results.some(({ status }) => status === "retained"))
    return item(
      name,
      "retained",
      [...new Set(results.map(({ detail }) => detail))].join(" "),
    );
  const removed = results.some(({ status }) => status === "removed");
  return item(
    name,
    removed ? "removed" : "skipped",
    "REA-managed skill files were removed; other files were preserved.",
  );
};

const MANAGED_SKILL_DIRECTORIES = [
  ...new Set(
    MANAGED_SKILL_FILES.map((relativePath) =>
      relativePath.split("/").slice(0, -1).join("/"),
    ).filter((directory) => directory.length > 0),
  ),
].sort((left, right) => right.split("/").length - left.split("/").length);

const removeEmptyManagedDirectories = async (
  root: string,
  name: string,
  fileSystem: UninstallFileSystem,
  platform?: NodeJS.Platform,
): Promise<UninstallItem | undefined> => {
  if (fileSystem.removeEmptyDirectory === undefined) return undefined;
  for (const directory of [
    ...MANAGED_SKILL_DIRECTORIES.map((relative) =>
      appendCallerPath(root, relative, platform),
    ),
    root,
  ]) {
    try {
      await fileSystem.removeEmptyDirectory(directory);
    } catch (cause: unknown) {
      if (!isKeptDirectory(cause))
        return item(
          name,
          "failed",
          `Managed skill directory could not be removed: ${directory}.`,
        );
    }
  }
  return undefined;
};

const isKeptDirectory = (cause: unknown): boolean =>
  cause instanceof Error &&
  "code" in cause &&
  ["ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR"].includes(String(cause.code));

const removeManagedSkillFile = async (
  root: string,
  relativePath: string,
  name: string,
  fileSystem: UninstallFileSystem,
  platform?: NodeJS.Platform,
): Promise<UninstallItem> => {
  const segments = relativePath.split(/[\\/]/u);
  let parent = root;
  for (const segment of segments.slice(0, -1)) {
    parent = appendCallerPath(parent, segment, platform);
    try {
      const stats = await fileSystem.stat(parent);
      if (stats.isSymbolicLink() || stats.isDirectory?.() !== true)
        return item(
          name,
          "retained",
          `Managed path parent was retained: ${parent}.`,
        );
    } catch (cause: unknown) {
      return isEnoentError(cause)
        ? item(
            name,
            "skipped",
            `${appendCallerPath(parent, segments.at(-1) ?? "", platform)} does not exist.`,
          )
        : item(
            name,
            "failed",
            `Managed path parent could not be inspected: ${parent}.`,
          );
    }
  }

  const target = appendCallerPath(root, relativePath, platform);
  let stats: ManagedPathStats;
  try {
    stats = await fileSystem.stat(target);
  } catch (cause: unknown) {
    return isEnoentError(cause)
      ? item(name, "skipped", `${target} does not exist.`)
      : item(name, "failed", `Managed file could not be inspected: ${target}.`);
  }
  if (stats.isSymbolicLink())
    return item(
      name,
      "retained",
      `Managed file is a symbolic link: ${target}.`,
    );
  if (stats.isFile?.() !== true)
    return item(
      name,
      "retained",
      `Managed path is not a regular file: ${target}.`,
    );
  try {
    await fileSystem.remove(target, false);
    return item(name, "removed", `Removed ${target}.`);
  } catch (cause: unknown) {
    return isEnoentError(cause)
      ? item(name, "skipped", `${target} does not exist.`)
      : item(name, "failed", `Managed file could not be removed: ${target}.`);
  }
};
