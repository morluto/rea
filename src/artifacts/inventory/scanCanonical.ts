import type { ArtifactInventoryPartialObservation } from "../../domain/artifactPartialObservation.js";
import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import {
  artifactInventorySubject,
  createArtifactInventoryEvidence,
} from "../../domain/artifactInventoryEvidence.js";
import type { InesInventory } from "../../domain/inesContainer.js";
import type { ArtifactEmbeddedFormatProbeFacts } from "../ArtifactEmbeddedFormatProbes.js";
import { sortByStringKey } from "../../domain/canonicalOrdering.js";

import { AsarArtifactReader } from "../AsarArtifactReader.js";
import {
  InesArtifactReader,
  inesInventoryLimitation,
} from "../InesArtifactReader.js";

import { lstat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { settleChangeTimeBaseline } from "../../filesystem/ChangeTimeBaseline.js";
import { sameRegularFileState } from "../../filesystem/RegularFile.js";
import type { RootInventorySource } from "./classify.js";
import { isZipPackageFormat } from "../../domain/zipPackageFormat.js";

import {
  abortIfNeeded,
  artifactSelectedPathErrno,
  ArtifactReaderFailure,
  type ArtifactCleanupAttempt,
  type ArtifactReader,
  type ArtifactResourceOwner,
  hashStableRootArtifact,
  hashStableRootArtifactHandle,
  hostExecutableMarking,
} from "../../resources/index.js";
import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
  type ArtifactNode,
  type ArtifactOccurrence,
  type IntegrityContradiction,
} from "../../domain/artifactGraph.js";
import {
  createArtifactEdges,
  createRootNode,
  materializeDirectoryNodes,
  rekeyOccurrences,
  rootOccurrenceFor,
} from "./ArtifactGraphConstruction.js";
import {
  artifactContradictionId,
  artifactGraphDigest,
  artifactManifestId,
} from "../../domain/artifactIdentity.js";
import { classifyAndHashRootForInventory } from "./classify.js";
import type { HashResult } from "../ArtifactHash.js";
import { createReader, inventoryCoverage } from "./reader.js";
import {
  scanReader,
  type PendingIntegrityContradiction,
} from "./scanReader.js";
import type {
  ArtifactInventoryBoundEntry,
  ArtifactInventoryMemberAccess,
  ArtifactInventoryOptions,
} from "./types.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import type { DirectoryRootDigest } from "../../domain/directoryTreeDigest.js";

export interface TransferredArtifactInventorySource {
  readonly owner: ArtifactResourceOwner;
  readonly admission: NonNullable<Parameters<typeof createReader>[3]>;
}

export const scanCanonicalArtifactInventoryInScope = async (
  path: string,
  options: ArtifactInventoryOptions,
  readerFactory: typeof createReader = createReader,
  selectedPath: string = path,
): Promise<ArtifactInventorySnapshot> =>
  (
    await scanCanonical(
      path,
      options,
      readerFactory,
      "release",
      undefined,
      selectedPath,
    )
  ).snapshot;

/** Keep the admitted source and parsed format facts alive for extraction of this inventory. */
export const scanCanonicalArtifactInventoryForExtractionInScope = async (
  path: string,
  options: ArtifactInventoryOptions,
  probeFacts?: ArtifactEmbeddedFormatProbeFacts,
  selectedPath: string = path,
) =>
  scanCanonical(
    path,
    options,
    createReader,
    "transfer-source",
    probeFacts,
    selectedPath,
  );

/** Inventory one artifact and keep its live readers and regular-file descriptor open for a scoped consumer. */
export const scanCanonicalWithMemberAccessInScope = async <T>(
  path: string,
  options: ArtifactInventoryOptions,
  consume: (
    snapshot: ArtifactInventorySnapshot,
    members: ArtifactInventoryMemberAccess,
  ) => Promise<T>,
  readerFactory: typeof createReader = createReader,
  selectedPath: string = path,
): Promise<T> =>
  (
    await scanCanonical(
      path,
      options,
      readerFactory,
      "release",
      undefined,
      selectedPath,
      consume,
    )
  ).consumed;

const scanCanonical = async <T = undefined>(
  path: string,
  options: ArtifactInventoryOptions,
  readerFactory: typeof createReader,
  rootDisposition: "release" | "transfer-source",
  probeFacts?: ArtifactEmbeddedFormatProbeFacts,
  selectedPath: string = path,
  consume?: (
    snapshot: ArtifactInventorySnapshot,
    members: ArtifactInventoryMemberAccess,
  ) => Promise<T>,
): Promise<{
  readonly snapshot: ArtifactInventorySnapshot;
  readonly transferredSource: TransferredArtifactInventorySource | undefined;
  readonly consumed: T;
}> => {
  const metadata = await settleChangeTimeBaseline(() => lstat(path), {
    // The owner selected this runtime's environment; the settle limits must
    // come from it rather than the daemon's ambient one.
    environment: options.environment,
    signal: options.signal,
    // Callers match ArtifactReaderFailure reason "cancelled". The raw
    // signal.reason is an AbortError and is reported as an execution failure.
    cancellationError: (reason) =>
      new ArtifactReaderFailure("cancelled", "Artifact inventory cancelled", {
        cause: reason,
      }),
  });
  const {
    format: rootFormat,
    digest: rootDigest,
    rootSource,
    readerAdmission,
    rootNativeFacts,
    recognitionLimitations,
  } = await classifyAndHashRootForInventory(
    path,
    metadata.isDirectory(),
    metadata,
    { ...options, selectedPath },
    probeFacts,
  );
  options.onRootAdmitted?.();
  let reader: ArtifactReader | undefined;
  let readerCreationFailure: { readonly cause: unknown } | undefined;
  try {
    reader = readerFactory(
      path,
      rootFormat,
      options.environment ?? {},
      readerAdmission,
      options.asarHeaderAdmission,
      selectedPath,
      options.readerLimits,
      options.integrity,
    );
  } catch (cause: unknown) {
    readerCreationFailure = { cause };
  }
  const ownedReaders: ArtifactReader[] = reader === undefined ? [] : [reader];
  let remainingRootSource = rootSource;
  let outcome: InventoryScanOutcome<T>;
  let snapshotBuilt = false;
  try {
    if (readerCreationFailure !== undefined) throw readerCreationFailure.cause;
    if (reader instanceof AsarArtifactReader)
      await reader.prepareContainer(rootDigest?.sha256, options.signal);
    const {
      rootDigest: treeDigest,
      terminalLimit,
      boundEntries,
      readerResources,
      ...scan
    } = await scanReader(
      reader,
      ownedReaders,
      options.signal,
      options.integrity,
      options.asarHeaderAdmission,
      options.acquisitionLimits,
    );
    const snapshot = await buildInventorySnapshot(
      {
        ...scan,
        path,
        metadata,
        rootFormat,
        rootDigest,
        rootSource,
        resourceScope: options.resourceScope,
        environment: options.environment,
        reader,
        signal: options.signal,
        recognitionLimitations,
        treeDigest,
      },
      terminalLimit,
    );
    snapshotBuilt = true;
    if (terminalLimit === undefined) {
      let consumed = undefined as T;
      if (consume !== undefined) {
        const entriesById = new Map<string, ArtifactInventoryBoundEntry>();
        for (const [occurrence, bound] of boundEntries)
          entriesById.set(occurrence.occurrence_id, bound);
        const members: ArtifactInventoryMemberAccess = {
          entryForOccurrence: (occurrenceId) => entriesById.get(occurrenceId),
          ...(rootNativeFacts === undefined ? {} : { rootNativeFacts }),
          releaseResources: async () => {
            const failures: Extract<
              ArtifactCleanupAttempt,
              { kind: "failed" }
            >[] = [];
            const readers = [...ownedReaders].reverse();
            ownedReaders.length = 0;
            for (const owned of readers) {
              const attempt = await options.resourceScope.release({
                kind: "reader",
                reader: owned,
                resource: readerResources.get(owned) ?? path,
              });
              if (attempt.kind === "failed") failures.push(attempt);
            }
            const root = remainingRootSource;
            remainingRootSource = undefined;
            if (root !== undefined) {
              const attempt = await options.resourceScope.release({
                kind: "file-handle",
                handle: root.owner,
                resource: `root artifact descriptor for ${path}`,
              });
              if (attempt.kind === "failed") failures.push(attempt);
            }
            return failures;
          },
          ...(remainingRootSource === undefined
            ? {}
            : {
                rootSize: remainingRootSource.initial.size,
                readRootBytes: (maximumBytes, readSignal) => {
                  const activeRoot = remainingRootSource;
                  if (activeRoot === undefined)
                    return Promise.reject(
                      new ArtifactReaderFailure(
                        "unavailable",
                        `Root artifact descriptor was already released: ${path}`,
                      ),
                    );
                  return readStableRootSourceBytes(
                    path,
                    activeRoot,
                    maximumBytes,
                    readSignal ?? options.signal,
                  );
                },
                readRootRange: (offset, length, readSignal) => {
                  const activeRoot = remainingRootSource;
                  if (activeRoot === undefined)
                    return Promise.reject(
                      new ArtifactReaderFailure(
                        "unavailable",
                        `Root artifact descriptor was already released: ${path}`,
                      ),
                    );
                  return readStableRootSourceRange(
                    path,
                    activeRoot,
                    offset,
                    length,
                    readSignal ?? options.signal,
                  );
                },
              }),
        };
        consumed = await consume(snapshot, members);
      }
      outcome = { kind: "completed", snapshot, consumed };
    } else {
      const inventory = artifactInventoryResultSchema.parse({
        ...snapshot,
        ...(options.readerLimits === undefined
          ? {}
          : { effective_limits: options.readerLimits }),
      });
      const evidence = createArtifactInventoryEvidence(
        artifactInventorySubject(selectedPath, inventory),
        {
          integrity_policy: options.integrity ?? "fail",
          ...(options.requestedReaderLimits === undefined
            ? {}
            : { artifact_limits: options.requestedReaderLimits }),
        },
        inventory,
      );
      outcome = {
        kind: "failed",
        cause: terminalLimit.retainPartialObservation(evidence),
      };
    }
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
    // A mount refusal does not erase the independently classified, hashed
    // carrier. Retain only that root, with explicitly unexamined children.
    if (
      !snapshotBuilt &&
      rootFormat === "dmg" &&
      cause instanceof ArtifactReaderFailure &&
      cause.reason === "unavailable" &&
      cause.partialObservation === undefined &&
      options.signal?.aborted !== true
    ) {
      let retained: ArtifactInventorySnapshot | undefined;
      let rootFailure: unknown;
      try {
        retained = await buildInventorySnapshot({
          path,
          metadata,
          rootFormat,
          rootDigest,
          rootSource,
          resourceScope: options.resourceScope,
          environment: options.environment,
          reader,
          signal: options.signal,
          nodes: new Map(),
          occurrences: [],
          pendingContradictions: [],
          caseCollisionLimitation: undefined,
          inesRegionScan: undefined,
          parentResolution: {
            unknownParentOccurrences: new Set(),
            limitations: [],
          },
          rootContradiction: undefined,
          treeDigest: undefined,
          traversal: {
            status: "unknown",
            limitations: [
              `DMG child traversal was unavailable: ${cause.message}`,
            ],
          },
        });
      } catch (failure: unknown) {
        rootFailure = failure;
      }
      outcome = {
        kind: "failed",
        cause: new ArtifactReaderFailure(
          cause.reason,
          rootFailure === undefined
            ? cause.message
            : `${cause.message}; root observations could not be revalidated: ${errorMessage(rootFailure)}`,
          {
            cause:
              rootFailure === undefined
                ? cause
                : new AggregateError(
                    [cause, rootFailure],
                    "DMG traversal and root revalidation failed",
                    { cause },
                  ),
            cleanup: cause.cleanup,
            cleanupLeases: cause.cleanupLeases,
            ...cause.primaryFacts(),
            ...(retained === undefined
              ? {}
              : {
                  partialObservation: {
                    kind: "artifact-inventory",
                    inventory: retained,
                  } satisfies ArtifactInventoryPartialObservation,
                }),
          },
          cause.details,
        ),
      };
    }
  }
  const cleanup = await cleanupInventoryOwners({
    path,
    options,
    rootSource: remainingRootSource,
    ownedReaders,
    readerAdmission,
    outcome,
    rootDisposition:
      rootDisposition === "transfer-source" &&
      outcome.kind === "completed" &&
      rootSource !== undefined &&
      (isZipPackageFormat(rootFormat) ||
        rootFormat === "ines" ||
        rootFormat === "asar" ||
        (readerAdmission !== undefined && "kind" in readerAdmission))
        ? "transfer"
        : "release",
  });
  if (cleanup.failure !== undefined) throw cleanup.failure;
  if (cleanup.outcome.kind === "failed") throw cleanup.outcome.cause;
  return {
    snapshot: cleanup.outcome.snapshot,
    transferredSource: cleanup.transferred,
    consumed: cleanup.outcome.consumed,
  };
};

type InventoryScanOutcome<T = unknown> =
  | {
      readonly kind: "completed";
      readonly snapshot: ArtifactInventorySnapshot;
      readonly consumed: T;
    }
  | { readonly kind: "failed"; readonly cause: unknown };

const cleanupInventoryOwners = async <T>({
  path,
  options,
  rootSource,
  ownedReaders,
  readerAdmission,
  outcome,
  rootDisposition,
}: {
  readonly path: string;
  readonly options: ArtifactInventoryOptions;
  readonly rootSource: RootInventorySource | undefined;
  readonly ownedReaders: readonly ArtifactReader[];
  readonly readerAdmission: Parameters<typeof createReader>[3];
  readonly outcome: InventoryScanOutcome<T>;
  readonly rootDisposition: "release" | "transfer";
}): Promise<{
  readonly failure: ArtifactReaderFailure | undefined;
  readonly transferred: TransferredArtifactInventorySource | undefined;
  readonly outcome: InventoryScanOutcome<T>;
}> => {
  let finalOutcome = outcome;
  let cleanupFailure: ArtifactReaderFailure | undefined;
  // Finalization still belongs to this operation. Preserve completed facts when
  // cancellation arrives while an owner is being released, but keep an earlier
  // operation or cleanup failure primary.
  const observeCancellation = (): void => {
    if (
      finalOutcome.kind === "completed" &&
      cleanupFailure === undefined &&
      options.signal?.aborted === true
    )
      finalOutcome = {
        kind: "failed",
        cause: new ArtifactReaderFailure(
          "cancelled",
          "Artifact inventory cancelled during finalization",
          {
            cause: options.signal.reason,
            partialObservation: {
              kind: "artifact-inventory",
              inventory: finalOutcome.snapshot,
            } satisfies ArtifactInventoryPartialObservation,
          },
        ),
      };
  };
  const observeRelease = (attempt: ArtifactCleanupAttempt): void => {
    observeCancellation();
    if (attempt.kind === "failed")
      cleanupFailure = options.resourceScope.cleanupFailure(
        cleanupFailure === undefined
          ? finalOutcome
          : { kind: "failed", cause: cleanupFailure },
        [attempt],
        outcome.kind === "completed"
          ? { kind: "artifact-inventory", inventory: outcome.snapshot }
          : undefined,
      );
  };
  observeCancellation();
  const readerOwners: ArtifactResourceOwner[] = [...ownedReaders]
    .reverse()
    .map((reader) => ({
      kind: "reader" as const,
      reader,
      resource: `artifact reader for ${path}`,
    }));
  const rootOwner: ArtifactResourceOwner | undefined =
    rootSource === undefined
      ? undefined
      : {
          kind: "file-handle",
          handle: rootSource.owner,
          resource: `root artifact descriptor for ${path}`,
        };
  for (const owner of readerOwners)
    observeRelease(await options.resourceScope.release(owner));
  if (
    rootDisposition === "transfer" &&
    finalOutcome.kind === "completed" &&
    cleanupFailure === undefined &&
    rootSource !== undefined &&
    rootOwner !== undefined &&
    readerAdmission !== undefined
  )
    return {
      failure: undefined,
      transferred: { owner: rootOwner, admission: readerAdmission },
      outcome: finalOutcome,
    };
  if (rootOwner !== undefined)
    observeRelease(await options.resourceScope.release(rootOwner));
  return {
    failure: cleanupFailure,
    transferred: undefined,
    outcome: finalOutcome,
  };
};

interface SnapshotBuildInput extends Omit<
  Awaited<ReturnType<typeof scanReader>>,
  "rootDigest" | "terminalLimit" | "boundEntries" | "readerResources"
> {
  readonly recognitionLimitations?: readonly string[] | undefined;
  readonly resourceScope: ArtifactInventoryOptions["resourceScope"];
  readonly environment: ArtifactInventoryOptions["environment"];
  readonly path: string;
  readonly metadata: Stats;
  readonly rootFormat: ArtifactOccurrence["artifact_format"];
  readonly rootDigest: HashResult | null;
  readonly rootSource: RootInventorySource | undefined;
  readonly reader: ArtifactReader | undefined;
  readonly signal: AbortSignal | undefined;
  /** A directory root's tree digest; absent for every other root. */
  readonly treeDigest: DirectoryRootDigest | undefined;
}

const buildInventorySnapshot = async (
  input: SnapshotBuildInput,
  terminalLimit?: ArtifactReaderFailure,
): Promise<ArtifactInventorySnapshot> => {
  const { path, metadata, rootFormat, rootDigest, rootSource, reader, signal } =
    input;
  materializeDirectoryNodes(input.occurrences, input.nodes);
  const rootNode = createRootNode({
    digest: rootDigest,
    occurrences: input.occurrences,
    treeDigest: input.treeDigest,
  });
  input.nodes.set(rootNode.artifact_id, rootNode);
  rekeyOccurrences(rootNode.artifact_id, input.occurrences);
  const rootOccurrence = rootOccurrenceFor(rootNode, {
    size: metadata.size,
    executable: hostExecutableMarking(path, metadata),
    format: rootFormat,
    path,
    formatMetadata: reader?.formatMetadata?.(),
  });
  rootOccurrence.limitations.push(...(input.recognitionLimitations ?? []));
  for (const occurrence of input.occurrences)
    if (
      occurrence.parent_occurrence_id === null &&
      !input.parentResolution.unknownParentOccurrences.has(occurrence)
    )
      occurrence.parent_occurrence_id = rootOccurrence.occurrence_id;
  input.occurrences.unshift(rootOccurrence);
  if (input.rootContradiction !== undefined) {
    rootOccurrence.hash_status = "mismatched";
    rootOccurrence.limitations.push(
      "Declared integrity metadata contradicts observed bytes.",
    );
    input.pendingContradictions.push({
      occurrence: rootOccurrence,
      integrity: input.rootContradiction,
      entryKind: "file",
      unpacked: false,
    });
  }

  const occurrenceById = new Map(
    input.occurrences.map((occurrence) => [
      occurrence.occurrence_id,
      occurrence,
    ]),
  );
  const integrityContradictions = buildIntegrityContradictions(
    input.pendingContradictions,
    occurrenceById,
    rootNode,
  );
  const edgeResult = createArtifactEdges(
    rootNode.artifact_id,
    input.occurrences,
    input.traversal.status,
    reader?.provenance()[0],
  );
  const { edges } = edgeResult;
  const orderedNodes = sortByStringKey(
    [...input.nodes.values()],
    "artifact_id",
  );
  const orderedOccurrences = sortByStringKey(input.occurrences, "logical_path");
  const orderedEdges = sortByStringKey(edges, "edge_id").map(
    (edge, ordinal) => ({
      ...edge,
      ordinal,
    }),
  );

  try {
    await verifyRootDigest(
      path,
      rootDigest,
      rootSource,
      input.resourceScope,
      signal,
      input.environment,
    );
  } catch (cause: unknown) {
    if (terminalLimit === undefined) throw cause;
    const failure =
      cause instanceof ArtifactReaderFailure
        ? cause
        : new ArtifactReaderFailure("io", errorMessage(cause), { cause });
    throw failure.retainSecondaryFailure(terminalLimit);
  }

  const graphSha256 = artifactGraphDigest({
    nodes: orderedNodes,
    occurrences: orderedOccurrences,
    edges: orderedEdges,
    contradictions: integrityContradictions,
  });
  const manifest = buildManifest({
    rootNode,
    rootFormat,
    graphSha256,
    orderedNodes,
    orderedOccurrences,
    orderedEdges,
  });
  let ines: InesInventory | undefined;
  if (reader instanceof InesArtifactReader) {
    if (rootDigest === null || input.inesRegionScan === undefined)
      throw new ArtifactReaderFailure(
        "integrity",
        "Missing iNES reconstruction scan",
        { integrityCheck: "inventory-node" },
      );
    ines = await reader.verifyReconstruction(
      rootDigest.sha256,
      input.inesRegionScan,
      signal,
    );
  }
  const traversal = inventoryCoverage(rootFormat, reader, input.traversal);
  const relationshipLimitations = [
    ...input.parentResolution.limitations,
    ...edgeResult.limitations,
  ];
  const recognitionLimitations = input.recognitionLimitations ?? [];
  const coverage =
    relationshipLimitations.length === 0 && recognitionLimitations.length === 0
      ? traversal.coverage
      : { ...traversal.coverage, status: "unknown" as const };
  return {
    manifest,
    ...(input.treeDigest === undefined
      ? {}
      : { root_digest: input.treeDigest }),
    ...(ines === undefined ? {} : { ines }),
    nodes: orderedNodes,
    occurrences: orderedOccurrences,
    edges: orderedEdges,
    provenance: reader?.provenance() ?? [],
    integrity_contradictions: integrityContradictions,
    coverage,
    limitations: buildLimitations(
      [
        ...(ines === undefined ? [] : [inesInventoryLimitation(ines.header)]),
        ...traversal.limitations,
        ...relationshipLimitations,
        ...(input.recognitionLimitations ?? []),
      ],
      integrityContradictions,
      input.caseCollisionLimitation,
    ),
  };
};

const buildIntegrityContradictions = (
  pending: readonly PendingIntegrityContradiction[],
  occurrenceById: ReadonlyMap<string, ArtifactOccurrence>,
  rootNode: ArtifactNode,
): IntegrityContradiction[] =>
  pending.map((contradiction): IntegrityContradiction => {
    const occurrence = contradiction.occurrence;
    const parent =
      occurrence.parent_occurrence_id === null
        ? undefined
        : occurrenceById.get(occurrence.parent_occurrence_id);
    const parentArtifactId = parent?.artifact_id ?? rootNode.artifact_id;
    return {
      contradiction_id: artifactContradictionId({
        rootArtifactId: rootNode.artifact_id,
        logicalPath: occurrence.logical_path,
        integrity: contradiction.integrity,
      }),
      occurrence_id: occurrence.occurrence_id,
      parent_artifact_id: parentArtifactId,
      logical_path: occurrence.logical_path,
      ...contradiction.integrity,
      entry_kind: contradiction.entryKind,
      unpacked: contradiction.unpacked,
      trust: "observed-untrusted",
      provenance: "container-integrity-metadata-versus-observed-bytes",
      ...(contradiction.signingExplanation === undefined
        ? {}
        : { signing_explanation: contradiction.signingExplanation }),
      limitations: [
        contradiction.signingExplanation === undefined
          ? "Observed bytes contradict declared integrity metadata and cannot support equivalence."
          : "Observed bytes contradict declared integrity metadata; stripping IMAGE_DIRECTORY_ENTRY_SECURITY restores the declared SHA-256 (signed-after-packing). Bytes remain observed-untrusted and cannot support equivalence.",
      ],
    };
  });

const verifyRootDigest = async (
  path: string,
  rootDigest: HashResult | null,
  rootSource: RootInventorySource | undefined,
  resourceScope: ArtifactInventoryOptions["resourceScope"],
  signal: AbortSignal | undefined,
  environment: ArtifactInventoryOptions["environment"],
): Promise<void> => {
  if (rootDigest === null) return;
  const verified =
    rootSource === undefined
      ? await hashStableRootArtifact(path, resourceScope, signal, environment)
      : await hashStableRootArtifactHandle(
          path,
          rootSource.handle,
          rootSource.initial,
          signal,
        );
  if (
    verified.sha256 !== rootDigest.sha256 ||
    verified.bytes !== rootDigest.bytes
  )
    throw new ArtifactReaderFailure(
      "integrity",
      "Root artifact changed during inventory",
      { integrityCheck: "container-identity" },
    );
};

const ROOT_READ_CHUNK_BYTES = 1048576;
const ROOT_EOF_PROBE_BYTES = 4096;

/** Read an already-admitted regular file descriptor without reopening or re-hashing it. */
const readStableRootSourceBytes = async (
  path: string,
  rootSource: RootInventorySource,
  maximumBytes: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> => {
  abortIfNeeded(signal);
  const { handle, initial } = rootSource;
  if (initial.size > maximumBytes)
    throw new ArtifactReaderFailure(
      "limit",
      `Selected artifact exceeds byte limit (${String(initial.size)} > ${String(maximumBytes)} bytes): ${path}`,
      { boundary: "file-size", observedBytes: BigInt(initial.size) },
    );
  const expectedSize = Number(initial.size);
  const bytes = Buffer.allocUnsafe(expectedSize);
  let eofProbe: Buffer | undefined;
  let count = 0;
  for (;;) {
    abortIfNeeded(signal);
    const inside = count < bytes.length;
    const target = inside
      ? bytes
      : (eofProbe ??= Buffer.allocUnsafe(ROOT_EOF_PROBE_BYTES));
    const offset = inside ? count : 0;
    const wanted = Math.min(ROOT_READ_CHUNK_BYTES, target.length - offset);
    const { bytesRead } = await handle.read(target, offset, wanted, count);
    if (bytesRead === 0) break;
    abortIfNeeded(signal);
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > wanted)
      throw new ArtifactReaderFailure(
        "io",
        `Artifact descriptor returned an invalid byte count: ${path}`,
      );
    count += bytesRead;
    if (count > maximumBytes)
      throw new ArtifactReaderFailure(
        "limit",
        `Selected artifact grew beyond its byte limit: ${path}`,
        { boundary: "file-size" },
      );
  }
  const after = await handle.stat();
  let current: Awaited<ReturnType<typeof lstat>>;
  try {
    current = await lstat(path);
  } catch (cause) {
    if (artifactSelectedPathErrno(cause) !== undefined)
      throw new ArtifactReaderFailure(
        "integrity",
        `Artifact changed during read: ${path}`,
        { cause, integrityCheck: "container-identity" },
      );
    throw cause;
  }
  if (
    !sameRegularFileState(initial, after) ||
    !sameRegularFileState(initial, current) ||
    count !== initial.size
  )
    throw new ArtifactReaderFailure(
      "integrity",
      `Artifact changed during read: ${path}`,
      { integrityCheck: "container-identity" },
    );
  abortIfNeeded(signal);
  return bytes;
};

/** Read one bounded byte range from an admitted regular-file root descriptor. */
const readStableRootSourceRange = async (
  path: string,
  rootSource: RootInventorySource,
  offset: number,
  length: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> => {
  abortIfNeeded(signal);
  const { handle, initial } = rootSource;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > initial.size
  )
    throw new ArtifactReaderFailure(
      "integrity",
      `Requested range exceeds admitted root artifact size: ${path}`,
      { integrityCheck: "container-identity" },
    );
  const bytes = Buffer.allocUnsafe(length);
  let count = 0;
  while (count < length) {
    abortIfNeeded(signal);
    const wanted = Math.min(ROOT_READ_CHUNK_BYTES, length - count);
    const { bytesRead } = await handle.read(
      bytes,
      count,
      wanted,
      offset + count,
    );
    if (bytesRead === 0) break;
    abortIfNeeded(signal);
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > wanted)
      throw new ArtifactReaderFailure(
        "io",
        `Artifact descriptor returned an invalid byte count: ${path}`,
      );
    count += bytesRead;
  }
  const after = await handle.stat();
  let current: Awaited<ReturnType<typeof lstat>>;
  try {
    current = await lstat(path);
  } catch (cause) {
    if (artifactSelectedPathErrno(cause) !== undefined)
      throw new ArtifactReaderFailure(
        "integrity",
        `Artifact changed during read: ${path}`,
        { cause, integrityCheck: "container-identity" },
      );
    throw cause;
  }
  if (
    !sameRegularFileState(initial, after) ||
    !sameRegularFileState(initial, current) ||
    count !== length
  )
    throw new ArtifactReaderFailure(
      "integrity",
      `Artifact changed during read: ${path}`,
      { integrityCheck: "container-identity" },
    );
  abortIfNeeded(signal);
  return bytes;
};

const buildManifest = ({
  rootNode,
  rootFormat,
  graphSha256,
  orderedNodes,
  orderedOccurrences,
  orderedEdges,
}: {
  readonly rootNode: ArtifactNode;
  readonly rootFormat: ArtifactOccurrence["artifact_format"];
  readonly graphSha256: string;
  readonly orderedNodes: readonly ArtifactNode[];
  readonly orderedOccurrences: readonly unknown[];
  readonly orderedEdges: readonly { edge_id: string }[];
}): ArtifactInventoryResult["manifest"] =>
  artifactInventoryResultSchema.shape.manifest.parse({
    manifest_id: artifactManifestId(rootNode.artifact_id, graphSha256),
    root_artifact_id: rootNode.artifact_id,
    root_sha256: rootNode.sha256,
    root_format: rootFormat,
    graph_sha256: graphSha256,
    node_count: orderedNodes.length,
    occurrence_count: orderedOccurrences.length,
    edge_count: orderedEdges.length,
  });

const buildLimitations = (
  scopeLimitations: readonly string[],
  integrityContradictions: readonly IntegrityContradiction[],
  caseCollisionLimitation: string | undefined,
): string[] => [
  ...scopeLimitations,
  ...(caseCollisionLimitation === undefined ? [] : [caseCollisionLimitation]),
  ...(integrityContradictions.length === 0
    ? []
    : [
        `${String(integrityContradictions.length)} integrity contradiction(s) were recorded; mismatched content is observed-untrusted.`,
      ]),
];
