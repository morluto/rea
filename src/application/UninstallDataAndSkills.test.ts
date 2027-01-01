import { join } from "node:path";
import { expect, it } from "vitest";

import { purgeSelectedData } from "./UninstallDataAndSkills.js";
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
