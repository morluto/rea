import {
  runtimeArtifactMemberCount,
  zipMemberCountConstraint,
} from "../config/artifactMemberCount.js";
import { JVM_DEBUG_METADATA_OPERATION } from "../domain/java/jvmDebugMetadataReport.js";
import { MAX_JVM_CLASS_IDENTITY_BYTES } from "../domain/java/jvmClassFile.js";
import {
  selectJarClassMembers,
  type JarClassSelection,
  type JarDirectoryMember,
} from "../domain/java/jarClassSelection.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReaderTraversal,
  type ArtifactResourceScope,
  type StreamDigest,
  ZipArtifactReader,
  abortIfNeeded,
  assertArtifactFileSelectedSource,
  assertArtifactSelectedSource,
  bindArtifactFileCleanup,
  digestReadableToCompletion,
  hashStableRootArtifactHandle,
  openRootArtifact,
  readStableArtifact,
  resolveArtifactSourcePath,
} from "../resources/index.js";

interface SelectedJvmArtifact {
  readonly digest: StreamDigest;
  readonly bytes: Uint8Array;
  readonly selectedEntry: {
    readonly stored_path: string;
    readonly release: number;
    readonly sha256: string;
    readonly bytes: number;
  } | null;
}

export const jvmDebugArtifactObservation = (
  path: string,
  {
    digest,
    selectedEntry,
  }: Pick<SelectedJvmArtifact, "digest" | "selectedEntry">,
) => ({
  kind: "jvm-debug-artifact" as const,
  artifact: { path, ...digest },
  selected_entry: selectedEntry,
});

interface DirectoryEntry extends JarDirectoryMember {
  readonly entry: ArtifactEntry;
}

const directoryEntry = (entry: ArtifactEntry): DirectoryEntry => ({
  id: entry.adapterKey,
  storedName:
    entry.formatMetadata?.kind === "jar-entry"
      ? entry.formatMetadata.stored_name
      : (entry.sourcePath ?? entry.path),
  regularFile: entry.kind === "file",
  entry,
});

const readClassFromJar = async (
  reader: ZipArtifactReader,
  selection: JarClassSelection,
  signal?: AbortSignal,
) => {
  const entries: DirectoryEntry[] = [];
  let coverage: ArtifactReaderTraversal | undefined;
  for await (const entry of reader.entriesForMemberSelection(signal, {
    onCoverage: (fact) => {
      coverage = fact;
    },
  }))
    entries.push(directoryEntry(entry));
  if (coverage?.status !== "complete")
    throw new ArtifactReaderFailure(
      "unavailable",
      "The JAR directory has incomplete coverage.",
    );
  const manifest = reader.formatMetadata();
  const selected = selectJarClassMembers(
    entries,
    manifest?.kind === "jar-manifest" ? manifest.multi_release : null,
    selection,
  );
  if (!selected.ok)
    throw new ArtifactReaderFailure("unavailable", selected.error);
  const {
    member: { entry },
    storedName,
    release,
  } = selected.value[0]!;
  const tooLarge = (observedBytes: number) =>
    new ArtifactReaderFailure(
      "limit",
      "The selected JAR class exceeds the JVM class byte limit.",
      { boundary: "file-size", observedBytes: BigInt(observedBytes) },
    );
  if (
    entry.declaredSize !== null &&
    entry.declaredSize > MAX_JVM_CLASS_IDENTITY_BYTES
  )
    throw tooLarge(entry.declaredSize);
  const chunks: Buffer[] = [];
  let size = 0;
  const digest = await digestReadableToCompletion(
    await reader.open(entry, signal),
    signal,
    undefined,
    (bytes) => {
      size += bytes.length;
      if (size > MAX_JVM_CLASS_IDENTITY_BYTES) throw tooLarge(size);
      chunks.push(bytes);
    },
  );
  abortIfNeeded(signal);
  const bytes = Buffer.concat(chunks, size);
  return {
    bytes,
    selectedEntry: {
      stored_path: storedName,
      release,
      sha256: digest.sha256,
      bytes: size,
    },
  };
};

const readJar = async (
  selectedPath: string,
  selection: JarClassSelection,
  resources: ArtifactResourceScope,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
): Promise<SelectedJvmArtifact> => {
  const memberCount = runtimeArtifactMemberCount(environment);
  const path = await resolveArtifactSourcePath(selectedPath);
  const root = await openRootArtifact(path, resources, signal);
  const reader = new ZipArtifactReader(path, "jar", {
    admitted: root,
    memberCount: memberCount.value,
  });
  let outcome:
    | { readonly kind: "completed"; readonly value: SelectedJvmArtifact }
    | { readonly kind: "failed"; readonly cause: unknown };
  try {
    await assertArtifactSelectedSource(path, selectedPath);
    const member = await readClassFromJar(reader, selection, signal);
    const digest = await hashStableRootArtifactHandle(
      path,
      root.handle,
      root.initial,
      signal,
    );
    await assertArtifactSelectedSource(path, selectedPath);
    await assertArtifactFileSelectedSource(path, root, "JAR");
    outcome = { kind: "completed", value: { ...member, digest } };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  const archiveClose = await resources.release({
    kind: "reader",
    resource: "JAR reader for " + path,
    reader,
  });
  const rootClose = await resources.release({
    kind: "file-handle",
    resource: "JAR descriptor for " + path,
    handle: root.owner,
  });
  const observation =
    outcome.kind === "completed"
      ? jvmDebugArtifactObservation(selectedPath, outcome.value)
      : undefined;
  if (outcome.kind === "completed" && signal?.aborted)
    outcome = {
      kind: "failed",
      cause: new ArtifactReaderFailure(
        "cancelled",
        "JVM debug metadata read cancelled during finalization.",
        {
          cancellation: { reason: signal.reason },
          partialObservation: observation,
        },
      ),
    };
  const failures = [archiveClose, rootClose].filter(
    (attempt) => attempt.kind === "failed",
  );
  const [first, ...rest] = failures;
  if (first !== undefined)
    outcome = {
      kind: "failed",
      cause: resources.cleanupFailure(outcome, [first, ...rest], observation),
    };
  if (outcome.kind === "completed") return outcome.value;
  const { cause } = outcome;
  if (cause instanceof ArtifactReaderFailure) {
    const refusal = zipMemberCountConstraint(
      JVM_DEBUG_METADATA_OPERATION,
      cause,
      memberCount,
    );
    if (refusal !== undefined) {
      bindArtifactFileCleanup(cause, refusal);
      throw refusal;
    }
  }
  throw cause;
};

export const readJvmDebugArtifact = async (
  path: string,
  selection: JarClassSelection | undefined,
  resources: ArtifactResourceScope,
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
): Promise<SelectedJvmArtifact> =>
  resources.run(async () => {
    if (selection !== undefined)
      return readJar(path, selection, resources, environment, signal);
    const { bytes, sha256 } = await readStableArtifact(
      path,
      MAX_JVM_CLASS_IDENTITY_BYTES,
      signal,
      undefined,
      resources,
    );
    return {
      digest: { bytes: bytes.length, sha256 },
      bytes,
      selectedEntry: null,
    };
  }, signal);
