import type { JvmClassMetadata } from "../../domain/formatMetadata/jvmClassMetadata.js";
import { isAborted } from "../../domain/analysisErrorCore.js";
import type { ArtifactInventoryPartialObservation } from "../../domain/artifactPartialObservation.js";
import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import {
  artifactInventorySubject,
  createArtifactInventoryEvidence,
} from "../../domain/artifactInventoryEvidence.js";
import type { InesInventory } from "../../domain/inesContainer.js";
import type { ArtifactEmbeddedFormatProbeFacts } from "../ArtifactEmbeddedFormatProbes.js";
import { sortByStringKey } from "../../domain/canonicalOrdering.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import { NuitkaArtifactReader } from "../nuitka/NuitkaArtifactReader.js";
import {
  classifyNuitkaStandaloneDirectory,
  type NuitkaStandaloneMemberEvidence,
} from "../nuitka/NuitkaStandaloneClassifier.js";
import type {
  NuitkaInventory,
  NuitkaMetadata,
} from "../../domain/nuitka/nuitkaFacts.js";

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
  unsupportedArtifact,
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
  indexNonRootParentArtifacts,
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
  type ArtifactExtractionScan,
  type ArtifactMemberScan,
  type PendingIntegrityContradiction,
} from "./scanReader.js";
import type {
  ArtifactInventoryBoundEntry,
  ArtifactInventoryMemberAccess,
  ArtifactInventoryOptions,
} from "./types.js";
import { nuitkaAnnotationBudgets } from "../nuitka/NuitkaStandaloneAnnotation.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../../domain/artifactReaderLimits.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import type { DirectoryRootDigest } from "../../domain/directoryTreeDigest.js";

export interface TransferredArtifactInventorySource {
  readonly owner: ArtifactResourceOwner;
  readonly admission: NonNullable<Parameters<typeof createReader>[3]>;
}

type InventoryMemberConsumer<T> = (
  snapshot: ArtifactInventorySnapshot,
  members: ArtifactInventoryMemberAccess,
) => Promise<T>;

type InventoryScan<T> = {
  readonly readerFactory: typeof createReader;
} & (
  | {
      readonly kind: "snapshot";
      readonly complete: (snapshot: ArtifactInventorySnapshot) => T;
    }
  | (ArtifactExtractionScan & {
      readonly probeFacts: ArtifactEmbeddedFormatProbeFacts | undefined;
      readonly complete: (
        snapshot: ArtifactInventorySnapshot,
        transferredSource: TransferredArtifactInventorySource | undefined,
      ) => T;
    })
  | (ArtifactMemberScan & {
      readonly consume: InventoryMemberConsumer<T>;
    })
);

export const scanCanonicalArtifactInventoryInScope = (
  path: string,
  options: ArtifactInventoryOptions,
  readerFactory: typeof createReader = createReader,
  selectedPath: string = path,
): Promise<ArtifactInventorySnapshot> =>
  scanCanonical(path, options, selectedPath, {
    kind: "snapshot",
    readerFactory,
    complete: (snapshot) => snapshot,
  });

export const scanCanonicalArtifactInventoryForExtractionInScope = (
  path: string,
  options: ArtifactInventoryOptions,
  probeFacts?: ArtifactEmbeddedFormatProbeFacts,
  selectedPath: string = path,
) => {
  const readFailures = new Map<ArtifactOccurrence, string>();
  return scanCanonical(path, options, selectedPath, {
    kind: "extraction",
    readerFactory: createReader,
    readFailures,
    probeFacts,
    complete: (snapshot, transferredSource) => ({
      snapshot,
      transferredSource,
      readFailures,
    }),
  });
};

export const scanCanonicalWithMemberAccessInScope = <T>(
  path: string,
  options: ArtifactInventoryOptions,
  consume: InventoryMemberConsumer<T>,
  readerFactory: typeof createReader = createReader,
  selectedPath: string = path,
): Promise<T> =>
  scanCanonical(path, options, selectedPath, {
    kind: "members",
    readerFactory,
    consume,
    boundEntries: new Map(),
  });

const scanCanonical = async <T>(
  path: string,
  options: ArtifactInventoryOptions,
  selectedPath: string,
  scanPlan: InventoryScan<T>,
): Promise<T> => {
  const metadata = await settleChangeTimeBaseline(() => lstat(path), {
    environment: options.environment,
    signal: options.signal,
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
    jvmClass,
    recognitionNotes,
  } = await classifyAndHashRootForInventory(
    path,
    metadata.isDirectory(),
    metadata,
    { ...options, selectedPath },
    scanPlan.kind === "extraction" ? scanPlan.probeFacts : undefined,
  );
  options.onRootAdmitted?.();
  let reader: ArtifactReader | undefined;
  let readerCreationFailure: { readonly cause: unknown } | undefined;
  try {
    const { readerFactory } = scanPlan;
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
      terminalFailure,
      readerResources,
      ...scan
    } = await scanReader(
      reader,
      ownedReaders,
      options.signal,
      options.integrity,
      options.asarHeaderAdmission,
      options.acquisitionLimits,
      scanPlan.kind === "snapshot" ? undefined : scanPlan,
      nuitkaAnnotationBudgets(
        options.readerLimits?.nuitka ?? DEFAULT_NUITKA_READER_LIMITS,
      ),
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
        reader,
        signal: options.signal,
        recognitionLimitations,
        jvmClass,
        recognitionNotes,
        treeDigest,
      },
      terminalFailure,
    );
    snapshotBuilt = true;
    if (terminalFailure === undefined) {
      if (scanPlan.kind === "members") {
        const { consume, boundEntries } = scanPlan;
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
        const value = await consume(snapshot, members);
        outcome = { kind: "completed", snapshot, complete: () => value };
      } else {
        outcome = {
          kind: "completed",
          snapshot,
          complete: (source) => scanPlan.complete(snapshot, source),
        };
      }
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
        cause: terminalFailure.retainPartialObservation(evidence),
      };
    }
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
    if (
      !snapshotBuilt &&
      rootFormat === "dmg" &&
      cause instanceof ArtifactReaderFailure &&
      cause.reason === "unavailable" &&
      cause.partialObservation === undefined &&
      !isAborted(options.signal)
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
          nuitkaStandalone: {
            truncated: false,
            limitations: [],
            annotated: [],
          },
          nuitkaEmbedded: { truncated: false, limitations: [], annotated: [] },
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
      scanPlan.kind === "extraction" &&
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
  return cleanup.outcome.complete(cleanup.transferred);
};

type InventoryScanOutcome<T = unknown> =
  | {
      readonly kind: "completed";
      readonly snapshot: ArtifactInventorySnapshot;
      readonly complete: (
        source: TransferredArtifactInventorySource | undefined,
      ) => T;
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
  const observeCancellation = (): void => {
    if (
      finalOutcome.kind === "completed" &&
      cleanupFailure === undefined &&
      isAborted(options.signal)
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
  "rootDigest" | "terminalFailure" | "readerResources"
> {
  readonly recognitionLimitations?: readonly string[] | undefined;
  readonly jvmClass?: JvmClassMetadata | undefined;
  readonly recognitionNotes?: readonly string[] | undefined;
  readonly resourceScope: ArtifactInventoryOptions["resourceScope"];
  readonly path: string;
  readonly metadata: Stats;
  readonly rootFormat: ArtifactOccurrence["artifact_format"];
  readonly rootDigest: HashResult | null;
  readonly rootSource: RootInventorySource | undefined;
  readonly reader: ArtifactReader | undefined;
  readonly signal: AbortSignal | undefined;
  readonly treeDigest: DirectoryRootDigest | undefined;
}

const buildInventorySnapshot = async (
  input: SnapshotBuildInput,
  terminalFailure?: ArtifactReaderFailure,
): Promise<ArtifactInventorySnapshot> => {
  const { path, metadata, rootFormat, rootDigest, rootSource, reader, signal } =
    input;
  materializeDirectoryNodes(input.occurrences, input.nodes);
  const rootNode = createRootNode({
    digest: rootDigest,
    occurrences: input.occurrences,
    treeDigest: input.treeDigest,
    observedFormat:
      rootFormat === "jvm-class" ||
      rootFormat === "openapi-json" ||
      rootFormat === "maven-pom"
        ? rootFormat
        : undefined,
  });
  input.nodes.set(rootNode.artifact_id, rootNode);
  rekeyOccurrences(rootNode.artifact_id, input.occurrences);
  const rootOccurrence = rootOccurrenceFor(rootNode, {
    prefix: rootDigest?.prefix,
    size: metadata.size,
    executable: hostExecutableMarking(path, metadata),
    format: rootFormat,
    path,
    formatMetadata: input.jvmClass ?? reader?.formatMetadata?.(),
  });
  rootOccurrence.limitations.push(
    ...(input.recognitionLimitations ?? []),
    ...(input.recognitionNotes ?? []),
  );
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

  const parentArtifacts = indexNonRootParentArtifacts(
    input.occurrences,
    rootOccurrence.occurrence_id,
  );
  const integrityContradictions = buildIntegrityContradictions(
    input.pendingContradictions,
    parentArtifacts,
    rootNode,
  );
  const edgeResult = createArtifactEdges(
    rootNode.artifact_id,
    input.occurrences,
    parentArtifacts,
    input.traversal.status,
    reader?.provenance()[0],
  );
  const { edges } = edgeResult;
  const orderedNodes = sortByStringKey(
    [...input.nodes.values()],
    "artifact_id",
  );
  const orderedOccurrences = sortByStringKey(input.occurrences, "logical_path");
  const orderedEdges = sortByStringKey(edges, "edge_id");
  orderedEdges.forEach((edge, ordinal) => {
    edge.ordinal = ordinal;
  });

  try {
    await verifyRootDigest(
      path,
      rootDigest,
      rootSource,
      input.resourceScope,
      signal,
    );
  } catch (cause: unknown) {
    if (terminalFailure === undefined) throw cause;
    const failure =
      cause instanceof ArtifactReaderFailure
        ? cause
        : new ArtifactReaderFailure("io", errorMessage(cause), { cause });
    throw failure.retainSecondaryFailure(terminalFailure);
  }

  const nuitka =
    (await nuitkaInventoryFacts(reader, rootOccurrence, signal)) ??
    nuitkaScopedInventoryFacts(input);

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
    ...(nuitka === undefined ? {} : { nuitka }),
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
        ...(input.recognitionNotes ?? []),
        ...(input.nuitkaStandalone?.limitations ?? []),
        ...(input.nuitkaEmbedded?.limitations ?? []),
      ],
      integrityContradictions,
      input.caseCollisionLimitation,
    ),
  };
};

const nuitkaInventoryFacts = async (
  reader: ArtifactReader | undefined,
  rootOccurrence: ArtifactOccurrence,
  signal: AbortSignal | undefined,
): Promise<NuitkaInventory | undefined> => {
  if (!(reader instanceof NuitkaArtifactReader)) return undefined;
  const draft = await reader.nuitkaInventoryDraft(signal);
  if (draft === undefined) return undefined;
  const subjectId = rootOccurrence.occurrence_id;
  const modules = [...draft.modules]
    .sort((left, right) => left.record_index - right.record_index)
    .map((module, module_ref) => ({
      ...module,
      module_ref,
      owner_occurrence_id: subjectId,
    }));
  const moduleRefByName = new Map(
    modules
      .filter((module) => module.module_name !== null)
      .map((module) => [module.module_name, module.module_ref]),
  );
  const unattributed = draft.constants.filter(
    (constant) => !moduleRefByName.has(constant.module_name),
  ).length;
  const constants = draft.constants
    .flatMap((constant) => {
      const module_ref = moduleRefByName.get(constant.module_name);
      return module_ref === undefined
        ? []
        : [
            {
              module_ref,
              index: constant.index,
              decoded: constant.decoded,
              source_offset: constant.source_offset,
              value: constant.value,
              repeats_previous: constant.repeats_previous,
              limitations: [...constant.limitations],
            },
          ];
    })
    .sort(
      (left, right) =>
        left.module_ref - right.module_ref || left.index - right.index,
    );
  if (unattributed > 0)
    throw unsupportedArtifact(
      "nuitka",
      `${unattributed} decoded Nuitka constant fact(s) reference no aggregated module; the aggregation refuses to publish dangling references`,
    );
  return {
    format_id: "nuitka",
    scope: "root",
    subject_occurrence_ids: [subjectId],
    layout_family: draft.layout_family,
    carrier: draft.carrier,
    compile_mode: draft.compile_mode,
    nuitka_version: draft.nuitka_version,
    python_version: draft.python_version,
    entry_module: draft.entry_module,
    payload: draft.payload,
    constants_blob: draft.constants_blob,
    standalone: null,
    modules,
    constants,
    unattributed_constant_blobs: [...draft.unattributed_constant_blobs],
    module_listing: { ...draft.module_listing },
    constant_decoding: { ...draft.constant_decoding },
    limitations: [...draft.limitations],
    unknowns: [...draft.unknowns],
  };
};

const nuitkaScopedInventoryFacts = (
  input: Pick<SnapshotBuildInput, "nuitkaStandalone" | "nuitkaEmbedded">,
): NuitkaInventory | undefined => {
  const standalone = input.nuitkaStandalone;
  const embedded = input.nuitkaEmbedded;
  const directorySubjects = standalone?.annotated ?? [];
  const embeddedSubjects = embedded?.annotated ?? [];
  const scope =
    directorySubjects.length > 0
      ? "directory"
      : embeddedSubjects.length > 0
        ? "members"
        : null;
  if (scope === null) return undefined;
  const subjects = [...directorySubjects, ...embeddedSubjects];
  const subjectsById = new Map(
    subjects.map((occurrence) => [occurrence.occurrence_id, occurrence]),
  );
  const metadata = new Map<string, NuitkaMetadata>();
  for (const occurrence of subjects) {
    const facts = occurrence.format_metadata;
    if (facts?.kind !== "nuitka") continue;
    metadata.set(occurrence.occurrence_id, facts);
  }
  if (metadata.size === 0) return undefined;

  const limitations = [
    ...(standalone?.limitations ?? []),
    ...(embedded?.limitations ?? []),
  ];
  const evidence = (occurrenceId: string): NuitkaStandaloneMemberEvidence => {
    const occurrence = subjectsById.get(occurrenceId)!;
    const logicalPath = occurrence.logical_path;
    return {
      occurrence_id: occurrenceId,
      nuitka: metadata.get(occurrenceId) ?? null,
      declared_entry_module: null,
      declared_module_name: null,
      imported_names: [],
      resolved_name: logicalPath.slice(logicalPath.lastIndexOf("/") + 1),
      declared_data_source: null,
    };
  };
  const roleIds = new Set(
    (scope === "directory" ? directorySubjects : embeddedSubjects).map(
      (occurrence) => occurrence.occurrence_id,
    ),
  );
  const classification = classifyNuitkaStandaloneDirectory(
    [...metadata.keys()]
      .filter((occurrenceId) => roleIds.has(occurrenceId))
      .sort(compareUnicodeCodePoints)
      .map(evidence),
  );

  const values = [...metadata.values()];
  const uniform = <T>(
    field: string,
    pick: (facts: NuitkaMetadata) => T,
  ): T | null => {
    const observed = new Set(values.map((facts) => pick(facts)));
    if (observed.size > 1) {
      limitations.push(
        `${values.length} Nuitka subjects disagree on ${field}; the ${scope === "directory" ? "directory-level" : "aggregate"} field stays unknown.`,
      );
      return null;
    }
    return observed.values().next().value ?? null;
  };
  const payloadUniform = (): NuitkaInventory["payload"] => {
    if (values.every((facts) => facts.payload_size === null)) return null;
    const observed = new Set(
      values.map(
        (facts) =>
          `${String(facts.payload_size)}|${facts.payload_archive_mode}|${facts.payload_checksum_layout}`,
      ),
    );
    if (observed.size > 1) {
      limitations.push(
        `${values.length} Nuitka subjects disagree on payload; the ${scope === "directory" ? "directory-level" : "aggregate"} payload facts stay unknown.`,
      );
      return null;
    }
    const facts = values[0]!;
    return {
      size: facts.payload_size ?? 0,
      archive_mode: facts.payload_archive_mode,
      checksum_layout: facts.payload_checksum_layout,
    };
  };

  return {
    format_id: "nuitka",
    scope,
    subject_occurrence_ids: [...metadata.keys()].sort(compareUnicodeCodePoints),
    layout_family: uniform("layout_family", (facts) => facts.layout_family),
    carrier: uniform("carrier", (facts) => facts.carrier),
    compile_mode: classification.compile_mode,
    nuitka_version: uniform("nuitka_version", (facts) => facts.nuitka_version),
    python_version: uniform("python_version", (facts) => facts.python_version),
    entry_module: uniform("entry_module", (facts) => facts.entry_module),
    payload: payloadUniform(),
    constants_blob: null,
    standalone: scope === "directory" ? classification.facts : null,
    modules: [],
    constants: [],
    unattributed_constant_blobs: [],
    module_listing: {
      status: "unknown",
      examined_count: 0,
      limitations: [],
    },
    constant_decoding: {
      status: "undecoded",
      decoded_count: 0,
      partial_count: 0,
      undecoded_count: 0,
      limitations: [],
    },
    limitations,
    unknowns: [],
  };
};

const buildIntegrityContradictions = (
  pending: readonly PendingIntegrityContradiction[],
  parentArtifacts: ReadonlyMap<string, string | null>,
  rootNode: ArtifactNode,
): IntegrityContradiction[] =>
  pending.map((contradiction): IntegrityContradiction => {
    const occurrence = contradiction.occurrence;
    const parent =
      occurrence.parent_occurrence_id === null
        ? undefined
        : parentArtifacts.get(occurrence.parent_occurrence_id);
    const parentArtifactId = parent ?? rootNode.artifact_id;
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
): Promise<void> => {
  if (rootDigest === null) return;
  const verified =
    rootSource === undefined
      ? await hashStableRootArtifact(path, resourceScope, signal)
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
