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

/** Capture a reader's ordered entries, coverage and bytes, then close it. */
export async function readArtifactEntries<Metadata>(
  reader: Pick<ArtifactReader, "entries" | "open" | "close"> & {
    formatMetadata(): Metadata;
  },
) {
  const coverage: ArtifactReaderTraversal[] = [];
  const entries: ArtifactEntry[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      entries.push(entry);
    const contents = new Map<string, Buffer>();
    for (const entry of entries)
      contents.set(entry.path, await buffer(await reader.open(entry)));
    return { entries, coverage, contents, metadata: reader.formatMetadata() };
  } finally {
    await reader.close();
  }
}
