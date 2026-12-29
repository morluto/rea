import { sha256Hex } from "../kernel/sha256Hex.js";
import { parentPath } from "../domain/inventoryParentPath.js";
import {
  ArtifactReaderFailure,
  DirectoryArtifactReader,
  normalizeArtifactPath,
  resolveArtifactSourcePath,
  ZipArtifactReader,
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
  readonly accept: (bytes: Buffer) => Promise<void>;
}

export type ArtifactMemberOutcome =
  | { readonly kind: "read" | "missing" | "changed" | "oversized" }
  | { readonly kind: "unreadable"; readonly reason: string };

export const readSelectedArtifactMembers = async (
  operation: string,
  resources: ArtifactResourceScope,
  artifact: { readonly path: string; readonly format: ArtifactReaderFormat },
  selections: readonly ArtifactMemberSelection[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, ArtifactMemberOutcome>> => {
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
    (owned) => acceptSelected(owned, selections, signal),
  );
};

const acceptSelected = async (
  reader: ArtifactReader,
  selections: readonly ArtifactMemberSelection[],
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<string, ArtifactMemberOutcome>> => {
  const outcomes = new Map<string, ArtifactMemberOutcome>(
    selections.map(({ path }) => [path, { kind: "missing" }]),
  );
  if (selections.length === 0) return outcomes;
  const wanted = new Map(
    selections.map((selection) => [selection.path, selection]),
  );
  const directories = ancestorsOf(wanted.keys());
  const omittedDirectories = new Set<string>();
  const entries =
    reader instanceof DirectoryArtifactReader
      ? reader.entries(signal, {
          descendInto: (path) => directories.has(normalizeArtifactPath(path)),
          onOmission: ({ path, kind }) => {
            if (kind === "directory-descendants")
              omittedDirectories.add(normalizeArtifactPath(path));
          },
        })
      : reader instanceof ZipArtifactReader
        ? reader.entriesForMemberSelection(signal)
        : reader.entries(signal);
  for await (const entry of entries) {
    if (entry.kind !== "file") continue;
    const path = normalizeArtifactPath(entry.path);
    const selection = wanted.get(path);
    if (selection !== undefined && outcomes.get(path)?.kind !== "read")
      outcomes.set(path, await acceptMember(reader, entry, selection, signal));
  }
  if (omittedDirectories.size === 0) return outcomes;
  for (const [path, outcome] of outcomes) {
    if (outcome.kind !== "missing") continue;
    for (
      let directory = parentPath(path);
      directory !== "";
      directory = parentPath(directory)
    ) {
      if (!omittedDirectories.has(directory)) continue;
      outcomes.set(path, {
        kind: "unreadable",
        reason: `The directory at ${directory} in artifact_path could not be inspected.`,
      });
      break;
    }
  }
  return outcomes;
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

const acceptMember = async (
  reader: ArtifactReader,
  entry: ArtifactEntry,
  { sha256, maximumBytes, accept }: ArtifactMemberSelection,
  signal: AbortSignal | undefined,
): Promise<ArtifactMemberOutcome> => {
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
  if (sha256Hex(content) !== sha256) return { kind: "changed" };
  await accept(content);
  return { kind: "read" };
};
