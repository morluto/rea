import { buffer } from "node:stream/consumers";
import type {
  ArtifactEntry,
  ArtifactReader,
  ArtifactReaderTraversal,
} from "../../src/resources/ArtifactReader.js";

/** Collect the entries a reader yields, in their original order. */
export async function collectEntries(
  reader: ArtifactReader,
): Promise<ArtifactEntry[]> {
  const entries: ArtifactEntry[] = [];
  for await (const entry of reader.entries()) entries.push(entry);
  return entries;
}

/** Collect ordered entries and coverage from a caller-owned reader. */
export async function collectEntriesWithCoverage(
  reader: Pick<ArtifactReader, "entries">,
) {
  const coverage: ArtifactReaderTraversal[] = [];
  const entries: ArtifactEntry[] = [];
  for await (const entry of reader.entries(undefined, {
    onCoverage: (value) => coverage.push(value),
  }))
    entries.push(entry);
  return { entries, coverage };
}

/** Capture a reader's ordered entries, coverage and bytes, then close it. */
export async function readArtifactEntries<Metadata>(
  reader: Pick<ArtifactReader, "entries" | "open" | "close"> & {
    formatMetadata(): Metadata;
  },
) {
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    const contents = new Map<string, Buffer>();
    for (const entry of entries)
      contents.set(entry.path, await buffer(await reader.open(entry)));
    return { entries, coverage, contents, metadata: reader.formatMetadata() };
  } finally {
    await reader.close();
  }
}

export const entryRegions = (entries: readonly ArtifactEntry[]) =>
  entries.map(({ path, byteOffset, declaredSize }) => ({
    path,
    byteOffset,
    declaredSize,
  }));
