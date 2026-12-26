import { writeFile } from "node:fs/promises";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";

import type { ArtifactInventoryResult } from "../../src/domain/artifactGraph.js";

export const writeOrderedZip = async (
  path: string,
  entries: readonly string[],
): Promise<void> => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const entry of entries) {
    const directory = entry.endsWith("/");
    await writer.add(
      entry,
      directory ? undefined : new TextReader("evidence\n"),
      {
        directory,
        lastModDate: new Date("2020-01-01T00:00:00Z"),
      },
    );
  }
  await writeFile(path, await writer.close());
};

export const artifactParentPaths = (
  inventory: ArtifactInventoryResult,
): Record<string, string | null> => {
  const paths = new Map(
    inventory.occurrences.map((item) => [
      item.occurrence_id,
      item.logical_path,
    ]),
  );
  return Object.fromEntries(
    inventory.occurrences.map((item) => [
      item.logical_path,
      item.parent_occurrence_id === null
        ? null
        : (paths.get(item.parent_occurrence_id) ?? "missing-parent"),
    ]),
  );
};
