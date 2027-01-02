import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { inspectBundleKeyedArchive } from "../../src/artifacts/apple/KeyedArchiveReader.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

export const inspectKeyedArchiveBytes = async (
  bytes: Buffer,
  selection: { readonly root?: string; readonly offset?: number } = {},
) => {
  const bundlePath = await createTestTempDirectory("rea-keyed-archive-");
  const path = join(bundlePath, "archive.plist");
  await writeFile(path, bytes);
  try {
    const result = await inspectBundleKeyedArchive({
      bundlePath,
      targetSha256: "a".repeat(64),
      parameters: { path: "archive.plist", limit: 100, ...selection },
    });
    expect(result.archive_sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    return result;
  } finally {
    expect((await readFile(path)).equals(bytes)).toBe(true);
  }
};
