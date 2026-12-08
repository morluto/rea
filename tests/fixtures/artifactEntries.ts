import { buffer } from "node:stream/consumers";
import type {
  ArtifactEntry,
  ArtifactReader,
  ArtifactReaderTraversal,
  ArtifactTraversalOptions,
} from "../../src/resources/ArtifactReader.js";

export async function collectArtifactTraversal<Value>(
  source: AsyncIterable<Value>,
): Promise<Value[]> {
  const values: Value[] = [];
  for await (const value of source) values.push(value);
  return values;
}

/** Collect the entries a reader yields, in their original order. */
export async function collectEntries(
  reader: ArtifactReader,
  options?: ArtifactTraversalOptions,
): Promise<ArtifactEntry[]> {
  const traversal =
    options === undefined
      ? reader.entries()
      : reader.entries(undefined, options);
  return collectArtifactTraversal(traversal);
}

/** Collect ordered entries and coverage from a caller-owned reader. */
export async function collectEntriesWithCoverage(
  reader: Pick<ArtifactReader, "entries">,
  onIterationFailure?: (cause: unknown) => void,
) {
  const coverage: ArtifactReaderTraversal[] = [];
  const entries: ArtifactEntry[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      entries.push(entry);
  } catch (cause) {
    if (onIterationFailure === undefined) throw cause;
    onIterationFailure(cause);
  }
  return { entries, coverage };
}

type ArtifactReaderWithMetadata<Metadata> = Pick<
  ArtifactReader,
  "entries" | "open" | "close"
> & {
  formatMetadata(): Metadata;
};

/** Capture a reader's ordered entries, coverage and bytes, then close it. */
export async function readArtifactEntries<Metadata>(
  reader: ArtifactReaderWithMetadata<Metadata>,
  onIterationFailure?: (cause: unknown) => void,
) {
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(
      reader,
      onIterationFailure,
    );
    const contents = new Map<string, Buffer>();
    for (const entry of entries)
      contents.set(entry.path, await buffer(await reader.open(entry)));
    return { entries, coverage, contents, metadata: reader.formatMetadata() };
  } finally {
    await reader.close();
  }
}

/** Keep entries yielded before traversal fails, alongside the failure. */
export async function readArtifactEntriesWithFailure<Metadata>(
  reader: ArtifactReaderWithMetadata<Metadata>,
) {
  let failure: unknown;
  const { entries, coverage, contents, metadata } = await readArtifactEntries(
    reader,
    (cause) => {
      failure = cause;
    },
  );
  return { entries, failure, coverage, contents, metadata };
}

export const entryRegions = (entries: readonly ArtifactEntry[]) =>
  entries.map(({ path, byteOffset, declaredSize }) => ({
    path,
    byteOffset,
    declaredSize,
  }));
