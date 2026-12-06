import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import {
  artifactInventorySubject,
  createArtifactInventoryEvidence,
} from "../../domain/artifactInventoryEvidence.js";
import type { InesInventory } from "../../domain/inesContainer.js";
import type { ArtifactEmbeddedFormatProbeFacts } from "../ArtifactEmbeddedFormatProbes.js";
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
import type { RootInventorySource } from "./classify.js";
import { isZipPackageFormat } from "../../domain/zipPackageFormat.js";

import {
  ArtifactReaderFailure,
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
import type { ArtifactInventoryOptions } from "./types.js";
import { nuitkaAnnotationBudgets } from "../nuitka/NuitkaStandaloneAnnotation.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../../domain/artifactReaderLimits.js";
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

const scanCanonical = async (
  path: string,
  options: ArtifactInventoryOptions,
  readerFactory: typeof createReader,
  rootDisposition: "release" | "transfer-source",
  probeFacts?: ArtifactEmbeddedFormatProbeFacts,
  selectedPath: string = path,
): Promise<{
  readonly snapshot: ArtifactInventorySnapshot;
  readonly transferredSource: TransferredArtifactInventorySource | undefined;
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
    recognitionLimitations,
    recognitionNotes,
  } = await classifyAndHashRootForInventory(
    path,
    metadata.isDirectory(),
    metadata,
    { ...options, selectedPath },
    probeFacts,
  );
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
  let outcome: InventoryScanOutcome;
  try {
    if (readerCreationFailure !== undefined) throw readerCreationFailure.cause;
    if (reader instanceof AsarArtifactReader)
      await reader.prepareContainer(rootDigest?.sha256, options.signal);
    const {
      rootDigest: treeDigest,
      terminalLimit,
      ...scan
    } = await scanReader(
      reader,
      ownedReaders,
      options.signal,
      options.integrity,
      options.asarHeaderAdmission,
      options.acquisitionLimits,
      // Member annotation spends the caller's Nuitka limits: its failures
      // name artifact_limits.nuitka.metadata_read_bytes.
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
        recognitionNotes,
        treeDigest,
      },
      terminalLimit,
    );
    if (terminalLimit === undefined) outcome = { kind: "completed", snapshot };
    else {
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
          // No member was visited, so nothing was annotated.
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
                  },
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
    rootSource,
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
  };
};

type InventoryScanOutcome =
  | {
      readonly kind: "completed";
      readonly snapshot: ArtifactInventorySnapshot;
    }
  | { readonly kind: "failed"; readonly cause: unknown };

const cleanupInventoryOwners = async ({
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
  readonly outcome: InventoryScanOutcome;
  readonly rootDisposition: "release" | "transfer";
}): Promise<{
  readonly failure: ArtifactReaderFailure | undefined;
  readonly transferred: TransferredArtifactInventorySource | undefined;
  readonly outcome: InventoryScanOutcome;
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
            },
          },
        ),
      };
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
  for (const owner of readerOwners) {
    const attempt = await options.resourceScope.release(owner);
    observeCancellation();
    if (attempt.kind === "released") continue;
    cleanupFailure = options.resourceScope.cleanupFailure(
      cleanupFailure === undefined
        ? finalOutcome
        : { kind: "failed", cause: cleanupFailure },
      [attempt],
      outcome.kind === "completed"
        ? { kind: "artifact-inventory", inventory: outcome.snapshot }
        : undefined,
    );
  }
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
  if (rootOwner !== undefined) {
    const attempt = await options.resourceScope.release(rootOwner);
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
  }
  return {
    failure: cleanupFailure,
    transferred: undefined,
    outcome: finalOutcome,
  };
};

interface SnapshotBuildInput extends Omit<
  Awaited<ReturnType<typeof scanReader>>,
  "rootDigest" | "terminalLimit"
> {
  readonly recognitionLimitations?: readonly string[] | undefined;
  /** Recognition gaps disclosed without touching coverage (a Nuitka
   * verdict the file size alone produced). */
  readonly recognitionNotes?: readonly string[] | undefined;
  readonly resourceScope: ArtifactInventoryOptions["resourceScope"];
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
  const orderedNodes = sortNodes([...input.nodes.values()]);
  const orderedOccurrences = sortOccurrences(input.occurrences);
  const orderedEdges = sortEdges(edges).map((edge, ordinal) => ({
    ...edge,
    ordinal,
  }));

  try {
    await verifyRootDigest(
      path,
      rootDigest,
      rootSource,
      input.resourceScope,
      signal,
    );
  } catch (cause: unknown) {
    if (terminalLimit === undefined) throw cause;
    const failure =
      cause instanceof ArtifactReaderFailure
        ? cause
        : new ArtifactReaderFailure("io", errorMessage(cause), { cause });
    throw failure.retainSecondaryFailure(terminalLimit);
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

/**
 * Aggregates the reader's root Nuitka draft into the inventory facts
 * The root occurrence owns every
 * `subject_occurrence_ids`/`owner_occurrence_id` reference (filled after
 * the occurrence rekey, so no reference dangles), `module_ref` is
 * assigned in `(subject_occurrence_id, record_index)` order — the root
 * scope has a single subject, so record order decides — and constants are
 * sorted by `(module_ref, index)`.
 */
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
  // Constants that name no aggregated module are a listing this reader does
  // not decode; publishing their dangling references would invent structure.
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

/**
 * Aggregates annotated Nuitka members into directory/members scope facts.
 * Runs after the occurrence rekey, so the
 * annotated occurrences carry their final IDs and every reference in
 * `subject_occurrence_ids`, `standalone.*_occurrence_ids` and the facts
 * resolves against the published graph. Only verifiable member evidence
 * feeds the classifier — roles without evidence stay unknown, and the
 * directory root itself is never a subject. Layout-level fields agree only
 * when every subject agrees; a disagreement keeps them `null`/`unknown`
 * with a limitation instead of picking one subject's answer.
 */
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
  // One directory scan can fill both lists: direct native files are
  // standalone subjects while a traversed ASAR contributes embedded ones.
  // Every confirmed subject joins the summary, so none loses its occurrence
  // ID or its say in the shared layout facts.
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
    // The map makes evidence assembly linear in the annotated members;
    // rescanning `subjects` per ID was quadratic for ZIPs holding many
    // differently named copies of one Nuitka module.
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
  // Standalone roles belong to directory members only. An embedded subject
  // still counts as a subject and still joins the shared layout agreement,
  // but it never becomes the directory's entry, module or runtime role.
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

  // Layout-level fields only survive aggregation when every subject's
  // confirmed carrier metadata states the same value.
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
    // Metadata-only members carry no payload: there is nothing to state.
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

const sortNodes = (nodes: ArtifactNode[]): ArtifactNode[] =>
  nodes.sort((left, right) =>
    compareUnicodeCodePoints(left.artifact_id, right.artifact_id),
  );

const sortOccurrences = (
  occurrences: ArtifactOccurrence[],
): ArtifactOccurrence[] =>
  occurrences.sort((left, right) =>
    compareUnicodeCodePoints(left.logical_path, right.logical_path),
  );

const sortEdges = <T extends { edge_id: string }>(edges: T[]): T[] =>
  edges.sort((left, right) =>
    compareUnicodeCodePoints(left.edge_id, right.edge_id),
  );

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
