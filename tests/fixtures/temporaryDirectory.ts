import { access, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onTestFinished } from "vitest";

import { normalizeTestTemporaryPrefix } from "../../scripts/lib/test-temporary-ownership.mjs";
import { isLosslessNodeDiscoveryPath } from "../../src/inspector/nodeDiscoveryPath.js";
import { removeTestWorkspace } from "../support/workspace/workspaceFixture.js";

export const createTestTempDirectory = async (
  prefix: string,
  {
    parent = tmpdir(),
    registerCleanup = onTestFinished,
  }: {
    readonly parent?: string;
    readonly registerCleanup?: typeof onTestFinished;
  } = {},
): Promise<string> => {
  const canonicalDirectory = await realpath(
    await mkdtemp(
      join(await realpath(parent), normalizeTestTemporaryPrefix(prefix)),
    ),
  );
  registerCleanup(async () => {
    await removeTestWorkspace(canonicalDirectory);
  });
  return canonicalDirectory;
};

export const fixturePathExists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

export const createTestTempFile = async (
  prefix: string,
  name: string,
  contents: Uint8Array | string,
): Promise<string> => {
  const path = join(await createTestTempDirectory(prefix), name);
  await writeFile(path, contents);
  return path;
};

export const createNodeDiscoveryTempDirectory = async (
  prefix: string,
): Promise<string> => {
  if (process.platform === "win32") return createTestTempDirectory(prefix);
  const primary = await realpath(tmpdir());
  const canonicalDirectory = await createTestTempDirectory(prefix, {
    parent: isLosslessNodeDiscoveryPath(primary, process.platform)
      ? primary
      : "/tmp",
  });
  if (!isLosslessNodeDiscoveryPath(canonicalDirectory, process.platform))
    throw new Error(
      `No temporary directory free of '_', '"' and '\\' for Node discovery fixtures: ${canonicalDirectory}`,
    );
  return canonicalDirectory;
};
