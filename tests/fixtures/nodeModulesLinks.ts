import { mkdir, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";

/** Link local dependencies into an isolated build fixture. */
export const linkFixtureNodeModules = async (
  sourceRoot: string,
  fixtureRoot: string,
  skipTurbo = false,
): Promise<void> => {
  const source = join(sourceRoot, "node_modules");
  const destination = join(fixtureRoot, "node_modules");
  await mkdir(destination);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name === ".package-lock.json") continue;
    if (skipTurbo && entry.name === "turbo") continue;
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      await mkdir(destinationPath);
      for (const packageName of await readdir(sourcePath))
        await symlink(
          join(sourcePath, packageName),
          join(destinationPath, packageName),
          process.platform === "win32" ? "junction" : undefined,
        );
    } else {
      await symlink(
        sourcePath,
        destinationPath,
        process.platform === "win32" ? "junction" : undefined,
      );
    }
  }
};
