import { constants } from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";

// Ghidra opens Sleigh lock files alongside its installed languages and can
// regenerate stale processor specifications. Every fixture invocation uses
// its own installation, including its launcher, languages and hosted worker.
export async function copyFixtureInstallation(source, workspace) {
  const destination = join(workspace, "ghidra");
  await cp(source, destination, {
    recursive: true,
    dereference: true,
    preserveTimestamps: true,
    mode: constants.COPYFILE_FICLONE,
  });
  return destination;
}
