import { join } from "node:path";
import { expect, it } from "vitest";

import { linuxHopperReleaseCacheDirectory } from "./LinuxHopperCacheDirectory.js";
import {
  inspectManagedSkill,
  purgeSelectedData,
  removeManagedSkills,
} from "./UninstallDataAndSkills.js";
import { MANAGED_SKILL_FILES } from "./SetupSkill.js";
import type { UninstallFileSystem } from "./UninstallShared.js";

const purgeWithRemoveFailure = (failure: Error) => {
  const home = join("home", "user");
  const fileSystem = {
    stat: async () => ({
      isSymbolicLink: () => false,
      isDirectory: () => true,
    }),
    remove: async (path: string) => {
      if (path.endsWith("cache")) throw failure;
    },
  } as unknown as UninstallFileSystem;
  return purgeSelectedData(home, {}, "win32", fileSystem);
};

const systemError = (code: string, path?: string): Error =>
  Object.assign(new Error(code), {
    code,
    ...(path === undefined ? {} : { path }),
  });

it("names the in-use path when a loaded file blocks the cache purge", async () => {
  const blocked = join(
    "home",
    "user",
    ".rea",
    "cache",
    "native",
    "windows",
    "a".repeat(64),
    "rea-windows-x64.node",
  );
  const items = await purgeWithRemoveFailure(systemError("EPERM", blocked));
  expect(items).toContainEqual(
    expect.objectContaining({
      status: "failed",
      detail: expect.stringContaining(
        `${blocked} is in use or protected (EPERM)`,
      ),
    }),
  );
  expect(items).toContainEqual(
    expect.objectContaining({
      status: "removed",
      detail: expect.stringContaining("state"),
    }),
  );
});

it("keeps the generic reason when the failure names no path", async () => {
  const items = await purgeWithRemoveFailure(systemError("EBUSY"));
  expect(items).toContainEqual(
    expect.objectContaining({
      status: "failed",
      detail:
        "This item could not be removed. Check file permissions, then rerun uninstall.",
    }),
  );
});

const recordingFileSystem = () => {
  const statPaths: string[] = [];
  const removedPaths: string[] = [];
  const removedDirs: string[] = [];
  const fileSystem = {
    readText: async () => "---\nname: reverse-engineer-anything\n---\n",
    readRegularText: async () => "---\nname: reverse-engineer-anything\n---\n",
    stat: async (path: string) => {
      statPaths.push(path);
      return {
        isSymbolicLink: () => false,
        isDirectory: () => !path.endsWith(".md"),
        isFile: () => path.endsWith(".md"),
      };
    },
    remove: async (path: string) => {
      removedPaths.push(path);
    },
    removeEmptyDirectory: async (path: string) => {
      removedDirs.push(path);
    },
  } as unknown as UninstallFileSystem;
  return { fileSystem, statPaths, removedPaths, removedDirs };
};

it("builds Linux purge and Hopper cache paths with POSIX separators regardless of host", async () => {
  expect(linuxHopperReleaseCacheDirectory({}, "/home/alice")).toEqual({
    ok: true,
    value: "/home/alice/.cache/rea/hopper-releases",
  });

  const { fileSystem, statPaths, removedPaths } = recordingFileSystem();
  await purgeSelectedData("/home/alice", {}, "linux", fileSystem);

  expect(statPaths).toContain("/home/alice/.rea");
  expect(removedPaths).toEqual([
    "/home/alice/.rea/cache",
    "/home/alice/.rea/state",
    "/home/alice/.cache/rea/kuna",
    "/home/alice/.cache/rea/ghidra-bridge",
    "/home/alice/.cache/rea/hopper-releases",
  ]);
});

it("builds macOS purge paths with POSIX separators regardless of host", async () => {
  const { fileSystem, statPaths, removedPaths } = recordingFileSystem();
  await purgeSelectedData("/Users/alice", {}, "darwin", fileSystem);

  expect(statPaths).toContain("/Users/alice/.rea");
  expect(removedPaths).toEqual([
    "/Users/alice/.rea/cache",
    "/Users/alice/.rea/state",
    "/Users/alice/Library/Caches/rea/kuna",
    "/Users/alice/Library/Caches/rea/ghidra-bridge",
    "/Users/alice/Library/Caches/rea/process-helper",
  ]);
});

it("builds Windows purge paths with Windows separators regardless of host", async () => {
  const { fileSystem, statPaths, removedPaths } = recordingFileSystem();
  await purgeSelectedData("C:\\Users\\alice", {}, "win32", fileSystem);

  expect(statPaths).toContain("C:\\Users\\alice\\.rea");
  expect(removedPaths).toEqual([
    "C:\\Users\\alice\\.rea\\cache",
    "C:\\Users\\alice\\.rea\\state",
  ]);
});

it("builds managed skill inspection and removal paths with the selected platform", async () => {
  const nestedSkillFile = MANAGED_SKILL_FILES.find((file) =>
    file.includes("/"),
  );
  expect(nestedSkillFile).toBeDefined();

  const posixFs = recordingFileSystem();
  const posixRoot = "/home/alice/.claude/skills/reverse-engineer-anything";
  await inspectManagedSkill(
    posixRoot,
    "Claude Code",
    posixFs.fileSystem,
    "linux",
  );
  expect(posixFs.statPaths).toContain(`${posixRoot}/SKILL.md`);

  await removeManagedSkills(
    [{ client: "Claude Code", path: posixRoot }],
    posixFs.fileSystem,
    undefined,
    "linux",
  );
  expect(posixFs.removedPaths).toContain(`${posixRoot}/${nestedSkillFile}`);
  expect(posixFs.removedPaths).toContain(`${posixRoot}/SKILL.md`);

  const winFs = recordingFileSystem();
  const winRoot =
    "C:\\Users\\alice\\.claude\\skills\\reverse-engineer-anything";
  await inspectManagedSkill(winRoot, "Claude Code", winFs.fileSystem, "win32");
  expect(winFs.statPaths).toContain(`${winRoot}\\SKILL.md`);

  await removeManagedSkills(
    [{ client: "Claude Code", path: winRoot }],
    winFs.fileSystem,
    undefined,
    "win32",
  );
  expect(winFs.removedPaths).toContain(
    `${winRoot}\\${nestedSkillFile?.replaceAll("/", "\\")}`,
  );
  expect(winFs.removedPaths).toContain(`${winRoot}\\SKILL.md`);
});
