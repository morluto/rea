import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, readFile, rm } from "node:fs/promises";
import { ClientConfigurationPublication } from "../../src/application/ClientConfigurationPublication.js";
import type { UninstallFileSystem } from "../../src/application/UninstallShared.js";

/** Tests add realpath when the simulated uninstall host supports resolving paths. */
export const uninstallFileSystem = {
  readText: (path) => readFile(path, "utf8"),
  copy: (source, destination) =>
    copyFile(source, destination, fsConstants.COPYFILE_EXCL),
  publishConfiguration: (path, contents, original) =>
    ClientConfigurationPublication.write(path, contents, original),
  stat: (path) => lstat(path),
  remove: (path) => rm(path, { recursive: true }),
} satisfies UninstallFileSystem;
