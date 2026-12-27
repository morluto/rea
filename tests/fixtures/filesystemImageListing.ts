import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { expect } from "vitest";

import type { ArtifactFormatMetadata } from "../../src/domain/artifactFormatMetadata.js";
import type {
  ArtifactEntry,
  ArtifactReader,
  ArtifactReaderTraversal,
} from "../../src/resources/index.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

type ImageReader = ArtifactReader & {
  readonly formatMetadata: () => ArtifactFormatMetadata | undefined;
};

export const listFilesystemImage = async (
  bytes: Buffer,
  open: (path: string) => ImageReader,
) => {
  const path = join(await createTestTempDirectory("rea-image-"), "vendor.img");
  await writeFile(path, bytes);
  const reader = open(path);
  try {
    const entries: ArtifactEntry[] = [];
    const omissions: unknown[] = [];
    let coverage: ArtifactReaderTraversal | undefined;
    for await (const entry of reader.entries(undefined, {
      onCoverage: (observed) => (coverage = observed),
      onOmission: (omission) => omissions.push(omission),
    }))
      entries.push(entry);
    const contents = new Map<string, Buffer | string>();
    for (const entry of entries)
      if (entry.kind === "file")
        contents.set(
          entry.path,
          await reader
            .open(entry)
            .then(buffer)
            .catch((cause: Error) => cause.message),
        );
    return {
      contents,
      coverage,
      entries: new Map(entries.map((entry) => [entry.path, entry])),
      metadata: reader.formatMetadata(),
      omissions,
    };
  } finally {
    await reader.close();
  }
};

export const expectImageContent = (
  actual: Buffer | string | undefined,
  expected: Buffer,
): void => {
  if (!Buffer.isBuffer(actual)) throw new Error(actual ?? "file is missing");
  expect(actual.length).toBe(expected.length);
  expect(actual.equals(expected)).toBe(true);
};
