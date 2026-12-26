import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { inspectBundleKeyedArchive } from "../../src/artifacts/apple/KeyedArchiveReader.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

export const inspectKeyedArchiveBytes = async (
  bytes: Buffer,
  selection: { readonly root?: string; readonly offset?: number } = {},
) => {
  const bundlePath = await createTestTempDirectory("rea-keyed-archive-");
  await writeFile(join(bundlePath, "archive.plist"), bytes);
  const result = await inspectBundleKeyedArchive({
    bundlePath,
    targetSha256: "a".repeat(64),
    parameters: { path: "archive.plist", limit: 100, ...selection },
  });
  expect(result.archive_sha256).toBe(
    createHash("sha256").update(bytes).digest("hex"),
  );
  return result;
};
