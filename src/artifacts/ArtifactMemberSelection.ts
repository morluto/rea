import { sha256Hex } from "../kernel/sha256Hex.js";
import { parentPath } from "../domain/inventoryParentPath.js";
import {
  ArtifactReaderFailure,
  DirectoryArtifactReader,
  normalizeArtifactPath,
  resolveArtifactSourcePath,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { withOwnedArtifactReader } from "./apple/AppleBundleReaderOperation.js";
import {
  createArtifactReader,
  type ArtifactReaderFormat,
} from "./createArtifactReader.js";

export interface ArtifactMemberSelection {
  readonly path: string;
  readonly sha256: string;
  readonly maximumBytes: number;
}

export type ArtifactMemberContent =
  | { readonly kind: "read"; readonly bytes: Buffer }
  | { readonly kind: "missing" }
  | { readonly kind: "changed" }
  | { readonly kind: "oversized" }
  | { readonly kind: "unreadable"; readonly reason: string };

export const readSelectedArtifactMembers = async (
  operation: string,
  resources: ArtifactResourceScope,
  artifact: { readonly path: string; readonly format: ArtifactReaderFormat },
  selections: readonly ArtifactMemberSelection[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, ArtifactMemberContent>> => {
  const path = await resolveArtifactSourcePath(artifact.path);
  const reader = createArtifactReader(path, artifact.format, {
    environment: {},
    unreadableDirectories: "omit",
    selectedPath: artifact.path,
  });
  return withOwnedArtifactReader(
    operation,
    resources,
    { path, reader },
    (owned) => selectedContents(owned, selections, signal),
  );
};

const selectedContents = async (
  reader: ArtifactReader,
  selections: readonly ArtifactMemberSelection[],
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<string, ArtifactMemberContent>> => {
  const contents = new Map<string, ArtifactMemberContent>(
    selections.map(({ path }) => [path, { kind: "missing" }]),
  );
  if (selections.length === 0) return contents;
  const wanted = new Map(
    selections.map((selection) => [selection.path, selection]),
  );
  const directories = ancestorsOf(wanted.keys());
  const entries =
    reader instanceof DirectoryArtifactReader
      ? reader.entries(signal, (path) =>
          directories.has(normalizeArtifactPath(path)),
        )
      : reader.entries(signal);
  for await (const entry of entries) {
    if (entry.kind !== "file") continue;
    const path = normalizeArtifactPath(entry.path);
    const selection = wanted.get(path);
    if (selection !== undefined && contents.get(path)?.kind !== "read")
      contents.set(path, await memberContent(reader, entry, selection, signal));
  }
  return contents;
};

const ancestorsOf = (paths: Iterable<string>): ReadonlySet<string> => {
  const directories = new Set<string>();
  for (const path of paths)
    for (
      let directory = parentPath(path);
      directory !== "" && !directories.has(directory);
      directory = parentPath(directory)
    )
      directories.add(directory);
  return directories;
};

const memberContent = async (
  reader: ArtifactReader,
  entry: ArtifactEntry,
  { sha256, maximumBytes }: ArtifactMemberSelection,
  signal: AbortSignal | undefined,
): Promise<ArtifactMemberContent> => {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of await reader.open(entry, signal)) {
      const data = Buffer.from(chunk as Uint8Array);
      bytes += data.length;
      if (bytes > maximumBytes) return { kind: "oversized" };
      chunks.push(data);
    }
  } catch (cause: unknown) {
    if (
      !(cause instanceof ArtifactReaderFailure) ||
      cause.reason === "cancelled"
    )
      throw cause;
    return { kind: "unreadable", reason: cause.message };
  }
  const content = Buffer.concat(chunks);
  return sha256Hex(content) === sha256
    ? { kind: "read", bytes: content }
    : { kind: "changed" };
};
