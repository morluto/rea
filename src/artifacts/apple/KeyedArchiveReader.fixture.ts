import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { xmlKeyedArchiveLeaf } from "../../../tests/fixtures/keyedArchiveXmlLeaf.js";
import { inspectBundleKeyedArchive } from "./KeyedArchiveReader.js";

export const keyedArchiveLeafPath = "Contents/Resources/Model.plist";

export const createKeyedArchiveLeafBundle = async (prefix: string) => {
  const root = await createTestTempDirectory(prefix);
  const path = join(root, keyedArchiveLeafPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.from(xmlKeyedArchiveLeaf));
  return { root, path };
};

export const inspectKeyedArchiveLeafBundle = (bundlePath: string) =>
  inspectBundleKeyedArchive({
    bundlePath,
    targetSha256: "a".repeat(64),
    parameters: { path: keyedArchiveLeafPath },
    platform: "darwin",
  });
