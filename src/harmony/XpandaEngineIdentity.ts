import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { XPANDA_LIMITS } from "./XpandaRelease.js";
import { errorMessage } from "../kernel/errorMessage.js";

export interface XpandaEngineIdentity {
  readonly sha256: string;
  readonly files: number;
  readonly bytes: number;
}

export class XpandaEngineScanError extends Error {
  constructor(
    message: string,
    readonly code:
      | "too_many_files"
      | "too_many_bytes"
      | "unreadable"
      | "linked_code",
  ) {
    super(message);
    this.name = "XpandaEngineScanError";
  }
}

const digestOf = async (
  root: string,
  relativePaths: readonly string[],
  limits: { readonly files: number; readonly bytes: number },
): Promise<XpandaEngineIdentity> => {
  const hash = createHash("sha256");
  let bytes = 0;
  hash.update("files " + String(relativePaths.length) + "\0");
  for (const relativePath of relativePaths) {
    const path = join(root, relativePath);
    const entry = await stat(path).catch((cause: unknown) => {
      throw new XpandaEngineScanError(
        `The configured xpanda checkout could not be read at ${relativePath}: ${errorMessage(cause)}`,
        "unreadable",
      );
    });
    if (!entry.isFile())
      throw new XpandaEngineScanError(
        `The configured xpanda checkout entry ${relativePath} is not a regular file`,
        "unreadable",
      );
    if (bytes + entry.size > limits.bytes)
      throw new XpandaEngineScanError(
        `The configured xpanda checkout's source tree exceeds the ${String(limits.bytes)}-byte engine scan bound`,
        "too_many_bytes",
      );
    const content = await readFile(path).catch((cause: unknown) => {
      throw new XpandaEngineScanError(
        `The configured xpanda checkout could not be read at ${relativePath}: ${errorMessage(cause)}`,
        "unreadable",
      );
    });
    bytes += content.byteLength;
    if (bytes > limits.bytes)
      throw new XpandaEngineScanError(
        `The configured xpanda checkout's src tree exceeds the ${String(limits.bytes)}-byte engine scan bound`,
        "too_many_bytes",
      );
    hash.update(relativePath);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return {
    sha256: hash.digest("hex"),
    files: relativePaths.length,
    bytes,
  };
};

const isDirectory = async (path: string): Promise<boolean> =>
  stat(path)
    .then((value) => value.isDirectory())
    .catch(() => false);
const isFile = async (path: string): Promise<boolean> =>
  stat(path)
    .then((value) => value.isFile())
    .catch(() => false);

const collectSourcePaths = async (
  root: string,
  limits: { readonly files: number; readonly bytes: number },
): Promise<readonly string[]> => {
  const paths: string[] = ["package.json"];
  const walk = async (relativeDirectory: string): Promise<void> => {
    const entries = await readdir(join(root, relativeDirectory), {
      withFileTypes: true,
    }).catch((cause: unknown) => {
      throw new XpandaEngineScanError(
        `The configured xpanda checkout could not be read at ${relativeDirectory}: ${errorMessage(cause)}`,
        "unreadable",
      );
    });
    for (const entry of entries) {
      const relativePath = `${relativeDirectory}/${entry.name}`;
      if (entry.isSymbolicLink())
        throw new XpandaEngineScanError(
          `The configured xpanda checkout links ${relativePath}; REA cannot prove which code its digest covers`,
          "linked_code",
        );
      if (entry.isDirectory()) await walk(relativePath);
      else if (entry.isFile()) {
        paths.push(relativePath);
        if (paths.length > limits.files)
          throw new XpandaEngineScanError(
            `The configured xpanda checkout's source tree exceeds the ${String(limits.files)}-file engine scan bound`,
            "too_many_files",
          );
      }
    }
  };
  if (await isDirectory(join(root, "src"))) await walk("src");
  if (await isDirectory(join(root, "packages"))) {
    const packages = await readdir(join(root, "packages"), {
      withFileTypes: true,
    }).catch((cause: unknown) => {
      throw new XpandaEngineScanError(
        `The configured xpanda checkout could not be read at packages: ${errorMessage(cause)}`,
        "unreadable",
      );
    });
    for (const entry of packages) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink())
        throw new XpandaEngineScanError(
          `The configured xpanda checkout links packages/${entry.name}; REA cannot prove which code its digest covers`,
          "linked_code",
        );
      if (!entry.isDirectory()) continue;
      const directory = `packages/${entry.name}`;
      const manifest = `${directory}/package.json`;
      if (await isFile(join(root, manifest))) paths.push(manifest);
      if (await isDirectory(join(root, directory, "src")))
        await walk(`${directory}/src`);
    }
  }
  return paths.sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
};

export const hashXpandaEngine = async (
  root: string,
): Promise<XpandaEngineIdentity> => {
  const limits = {
    files: XPANDA_LIMITS.engineFiles,
    bytes: XPANDA_LIMITS.engineBytes,
  };
  return digestOf(root, await collectSourcePaths(root, limits), limits);
};
