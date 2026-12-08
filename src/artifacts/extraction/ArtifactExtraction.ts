import { selectArtifactExtractionOccurrences } from "./ArtifactExtractionSelection.js";
import type { ArtifactReaderLimits } from "../../domain/artifactReaderLimits.js";
import {
  assertAdmittedRootDigest,
  hasEmbeddedManagedResources,
} from "../inventory/classify.js";
import { InesArtifactReader } from "../InesArtifactReader.js";
import { locatesQualcommMbnHashSegment } from "../QualcommMbnLocation.js";
import {
  openRootArtifact,
  hashStableRootArtifactHandle,
  abortIfNeeded,
  withArtifactRegularFile,
  type ArtifactCleanupAttempt,
  type ArtifactResourceOwner,
  type ArtifactResourceScope,
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  SafeOutputTreeDestinationRefusal,
  ArtifactPathRegistry,
  normalizeArtifactPath,
  SafeOutputTree,
  SafeOutputTreeCreationFailure,
  assertArtifactFileSelectedSource,
  assertArtifactSelectedSource,
  resolveArtifactSourcePath,
  resolveAsarHeaderAdmission,
} from "../../resources/index.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import { readFileHandleRange } from "../../filesystem/readFileHandleRange.js";
import type { AsarHeaderAdmission } from "../../config/asarHeaderAdmission.js";
import type { EspFlashSelection } from "../../domain/firmware/espFlashLocation.js";
import { artifactFormatDescriptor } from "../artifactFormats.js";
import { callerSelectedRootFormat } from "../../domain/targetFormats.js";
import { createArtifactReader } from "../createArtifactReader.js";
import {
  ArtifactEmbeddedFormatProbes,
  gatedBySize,
  type ArtifactEmbeddedFormatProbeFacts,
} from "../ArtifactEmbeddedFormatProbes.js";
import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { isPathWithinRoot } from "../../domain/localPath.js";

import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import { digestCanonicalValue } from "../../domain/canonicalDigest.js";
import { ArtifactTraversalObservation } from "../ArtifactTraversalObservation.js";
import {
  artifactExtractionResultSchema,
  type ArtifactExtractionResult,
  type ArtifactGraphManifest,
  type ArtifactCommand,
  type ArtifactNode,
  type ArtifactOccurrence,
} from "../../domain/artifactGraph.js";
import { unsupportedTarget } from "../../domain/analysisErrorCore.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import { scanArtifactInventoryForExtractionInScope } from "../inventory/ArtifactInventory.js";
import type { TransferredArtifactInventorySource } from "../inventory/scanCanonical.js";
import type { ArtifactIntegrityPolicyName } from "../../domain/artifactIntegrityPolicy.js";
import { artifactContradictionId } from "../../domain/artifactIdentity.js";
import type { ArtifactContainerIntegrityPair } from "../../domain/artifactIntegrity.js";
import type { NuitkaExtractionFacts } from "../../domain/nuitka/nuitkaFacts.js";
import {
  NuitkaArtifactReader,
  type NuitkaMemberCheck,
} from "../nuitka/NuitkaArtifactReader.js";

/** Local extraction input with the output root chosen by the adapter. */
export interface ArtifactExtractionInput {
  readonly readerLimits?: ArtifactReaderLimits;
  readonly asarHeaderAdmission?: AsarHeaderAdmission;
  /** Caller inputs when the target was explicitly selected as an ESP flash image. */
  readonly espFlashSelection?: EspFlashSelection | undefined;
  readonly inputPath: string;
  readonly expectedRootSha256?: string | undefined;
  /** Selected artifact spelling; packed I/O remains on inputPath. */
  readonly selectedPath?: string | undefined;
  readonly inputFormat: BinaryTarget["format"];
  readonly outputRoot: string;
  readonly occurrenceIds?: readonly string[];
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly integrityPolicy: ArtifactIntegrityPolicyName;
  readonly resourceScope: ArtifactResourceScope;
}

/** Extract selected regular inventory occurrences into an exclusively owned absent root. */
export const extractArtifact = async (
  input: ArtifactExtractionInput,
  signal?: AbortSignal,
): Promise<ArtifactExtractionResult> =>
  input.resourceScope.run(async () => {
    const result = await extractArtifactInScope(input, signal);
    return input.readerLimits === undefined
      ? result
      : { ...result, effective_limits: input.readerLimits };
  });

const extractArtifactInScope = async (
  input: ArtifactExtractionInput,
  signal?: AbortSignal,
): Promise<ArtifactExtractionResult> => {
  // Cancellation wins over every later refusal, including unsupported formats.
  abortIfNeeded(signal);
  // An unusable destination is refused before the archive is read, so the
  // refusal carries no inventory of work that never needed doing.
  // SafeOutputTree.create still rechecks and acquires it exclusively.
  await SafeOutputTree.checkDestination(input.outputRoot);
  const sourcePath = await resolveArtifactSourcePath(input.inputPath);
  if (input.expectedRootSha256 !== undefined)
    await assertArtifactSelectedSource(sourcePath, input.selectedPath);
  const probeFacts = await requireExtractableFormat(sourcePath, input, signal);
  const { snapshot, transferredSource } =
    await scanArtifactInventoryForExtractionInScope(
      input.inputPath,
      {
        resourceScope: input.resourceScope,
        selectedPath: input.selectedPath,
        expectedRootSha256: input.expectedRootSha256,
        signal,
        environment: input.environment,
        asarHeaderAdmission:
          input.asarHeaderAdmission ??
          resolveAsarHeaderAdmission(input.environment),
        espFlashSelection: input.espFlashSelection,
        selectedRootFormat: callerSelectedRootFormat(input.inputFormat),
        integrity: input.integrityPolicy,
        readerLimits: input.readerLimits,
      },
      probeFacts,
    );
  const activeSource =
    transferredSource === undefined
      ? undefined
      : { ...transferredSource, releaseAttempted: false };
  try {
    return await materializeArtifactInventoryInScope(
      input,
      sourcePath,
      snapshot,
      signal,
      activeSource,
    );
  } catch (cause: unknown) {
    if (activeSource !== undefined && cause instanceof ArtifactReaderFailure)
      cause.retainPartialObservation({
        kind: "artifact-inventory",
        inventory: snapshot,
      });
    const attempt = await releaseTransferredArtifactSource(
      input.resourceScope,
      activeSource,
    );
    if (attempt?.kind === "failed")
      throw input.resourceScope.cleanupFailure(
        { kind: "failed", cause },
        [attempt],
        { kind: "artifact-inventory", inventory: snapshot },
      );
    throw cause;
  }
};

interface ActiveArtifactInventorySource extends TransferredArtifactInventorySource {
  releaseAttempted: boolean;
}

const releaseTransferredArtifactSource = async (
  resourceScope: ArtifactResourceScope,
  transferredSource: ActiveArtifactInventorySource | undefined,
): Promise<ArtifactCleanupAttempt | undefined> => {
  if (transferredSource === undefined || transferredSource.releaseAttempted)
    return undefined;
  transferredSource.releaseAttempted = true;
  return resourceScope.release(transferredSource.owner);
};

/** Materialize a scanned inventory, borrowing its admitted source when supplied. */
export const materializeArtifactInventoryInScope = async (
  input: ArtifactExtractionInput,
  sourcePath: string,
  snapshot: ArtifactInventorySnapshot,
  signal?: AbortSignal,
  transferredSource?: ActiveArtifactInventorySource,
): Promise<ArtifactExtractionResult> => {
  abortIfNeeded(signal);
  // A directory source must never acquire its own output as a new member on
  // the verification traversal. Resolve the selected parent before any write.
  if (transferredSource === undefined) {
    let canonicalSource: string;
    try {
      canonicalSource = await realpath(sourcePath);
    } catch (cause: unknown) {
      if (inventorySourceChanged(cause))
        throw new ArtifactReaderFailure(
          "integrity",
          `Inventoried source changed: ${sourcePath}`,
          { cause, integrityCheck: "container-identity" },
        );
      throw cause;
    }
    abortIfNeeded(signal);
    if ((await lstat(canonicalSource)).isDirectory()) {
      const { canonicalOutput } = await SafeOutputTree.resolveDestination(
        input.outputRoot,
      );
      const parent = dirname(canonicalOutput);
      if (isPathWithinRoot(canonicalSource, parent))
        throw new SafeOutputTreeDestinationRefusal(
          `Extraction output parent ${parent} is inside source directory ${canonicalSource}. Choose a temporary directory outside the source.`,
        );
    }
  }
  abortIfNeeded(signal);
  const containerMetadata = snapshot.occurrences.find(
    (row) => row.logical_path === ".",
  )?.format_metadata;
  if (
    containerMetadata?.kind === "ar" &&
    containerMetadata.archive_kind === "thin"
  )
    throw unsupportedTarget(
      "extract_artifact",
      input.selectedPath ?? input.inputPath,
      "ar",
      "Thin Unix ar archives reference external files; use inspect-artifact to list those declarations.",
    );
  if (
    containerMetadata?.kind === "godot-pck" &&
    containerMetadata.directory_status !== "available"
  )
    throw unsupportedTarget(
      "extract_artifact",
      input.selectedPath ?? input.inputPath,
      "godot-pck",
      `Godot PCK directory is ${containerMetadata.directory_status}; its complete contents cannot be extracted`,
    );
  if (
    containerMetadata?.kind === "unityfs" &&
    containerMetadata.directory_status !== "available"
  )
    throw unsupportedTarget(
      "extract_artifact",
      input.selectedPath ?? input.inputPath,
      "unityfs",
      `UnityFS directory is ${containerMetadata.directory_status}; its complete contents cannot be extracted`,
    );
  if (
    containerMetadata?.kind === "wxapkg" &&
    containerMetadata.directory_status !== "available"
  )
    throw unsupportedTarget(
      "extract_artifact",
      input.selectedPath ?? input.inputPath,
      "wxapkg",
      `wxapkg directory is ${containerMetadata.directory_status}; its complete contents cannot be extracted`,
    );
  const { available, selected: activeOccurrences } =
    selectArtifactExtractionOccurrences(
      snapshot.occurrences,
      input.occurrenceIds,
    );
  const rootOccurrence = snapshot.occurrences.find(
    (occurrence) => occurrence.logical_path === ".",
  );
  if (
    activeOccurrences.length === 0 &&
    snapshot.manifest.root_format === "mach-o-universal" &&
    rootOccurrence?.artifact_format === "nuitka"
  )
    throw unsupportedTarget(
      "extract_artifact",
      input.selectedPath ?? input.inputPath,
      snapshot.manifest.root_format,
      "No extractable Nuitka payload members: the verified universal target is metadata-only.",
    );
  const neededNodes = new Set(
    activeOccurrences.map(({ artifact_id: id }) => id),
  );
  const nodes = new Map<string, ArtifactNode>();
  for (const node of snapshot.nodes)
    if (neededNodes.has(node.artifact_id)) nodes.set(node.artifact_id, node);
  const selected = activeOccurrences.map((occurrence) => {
    // REA never decrypts archive entries, so an encrypted entry makes the
    // complete extraction unsupported rather than the archive invalid.
    if (occurrence.encrypted)
      throw unsupportedTarget(
        "extract_artifact",
        input.selectedPath ?? input.inputPath,
        snapshot.manifest.root_format,
        `Archive entry ${occurrence.logical_path} is encrypted; REA does not decrypt archive entries, so the archive cannot be extracted completely`,
      );
    // Inventory retains unavailable source occurrences, but extraction cannot
    // materialize bytes it never observed.
    if (
      occurrence.entry_kind === "file" &&
      occurrence.artifact_id === null &&
      occurrence.hash_status === "unavailable"
    )
      throw new ArtifactReaderFailure(
        "unavailable",
        `Inventoried source bytes are unavailable for ${occurrence.logical_path}`,
        undefined,
        occurrence.unpacked === true
          ? {
              logicalPath: occurrence.logical_path,
              declaredSha256: null,
              calculatedSha256: null,
              unpacked: true,
            }
          : undefined,
      );
    if (
      (occurrence.entry_kind !== "file" && occurrence.entry_kind !== "slice") ||
      occurrence.artifact_id === null ||
      occurrence.logical_path === "."
    )
      throw new ArtifactReaderFailure(
        "path",
        `Selected occurrence is not an extractable regular child file: ${occurrence.logical_path} (${occurrence.occurrence_id})`,
      );
    const node = nodes.get(occurrence.artifact_id);
    if (node === undefined)
      throw new ArtifactReaderFailure(
        "integrity",
        `Selected occurrence has no inventory node: ${occurrence.occurrence_id}`,
        { integrityCheck: "inventory-node" },
      );
    return { occurrence, node };
  });
  return materializeSelection({
    input,
    sourcePath,
    inventory: snapshot,
    selected,
    available,
    signal,
    transferredSource,
  });
};

interface SelectedOccurrence {
  readonly occurrence: ArtifactOccurrence;
  readonly node: ArtifactNode;
}

interface ExtractedOccurrence {
  readonly artifact_id: string;
  readonly relative_path: string;
  readonly sha256: string;
  readonly bytes_written: number;
  readonly created: true;
  /** The selected occurrence's own limitations; not part of the file digest. */
  readonly limitations: readonly string[];
}

/** One Nuitka member CRC outcome bound to the occurrence it materialized. */
interface SelectedNuitkaCheck {
  readonly occurrenceId: string;
  readonly check: NuitkaMemberCheck;
}

/** Readers that track per-member CRC expose `nuitkaCheck(path)`: one
 * lookup per materialized member, never a sorted copy of every check. */
const nuitkaCheckOf = (
  reader: ArtifactReader,
  path: string,
): NuitkaMemberCheck | undefined =>
  reader instanceof NuitkaArtifactReader ? reader.nuitkaCheck(path) : undefined;

const materializeSelection = async ({
  input,
  sourcePath,
  inventory,
  selected,
  available,
  signal,
  transferredSource,
}: {
  readonly input: ArtifactExtractionInput;
  readonly sourcePath: string;
  readonly inventory: ArtifactInventorySnapshot;
  readonly selected: readonly SelectedOccurrence[];
  readonly available: readonly ArtifactOccurrence[];
  readonly signal: AbortSignal | undefined;
  readonly transferredSource: ActiveArtifactInventorySource | undefined;
}): Promise<ArtifactExtractionResult> => {
  const byPath = new Map<string, SelectedOccurrence>();
  for (const item of selected) {
    const path = item.occurrence.logical_path;
    if (byPath.has(path))
      throw new ArtifactReaderFailure(
        "path",
        `Artifact extraction path collision: ${JSON.stringify(path)}. Multiple selected occurrences share this normalized logical path; they cannot be materialized at the same destination path, even when the archive is valid. Inventory retains each occurrence.`,
      );
    byPath.set(path, item);
  }
  if (transferredSource !== undefined && "kind" in transferredSource.admission)
    await assertArtifactFileSelectedSource(
      sourcePath,
      transferredSource.admission.source,
      "Artifact extraction",
    );
  const reader = await createReader(
    sourcePath,
    input,
    inventory.manifest,
    transferredSource,
    signal,
  );
  const readerOwner: ArtifactResourceOwner = {
    kind: "reader" as const,
    reader,
    resource: `artifact reader for ${sourcePath}`,
  };
  let localReaderOwner: ArtifactResourceOwner | undefined = readerOwner;
  let output: SafeOutputTree | undefined;
  let completed: ArtifactExtractionResult | undefined;
  const extracted: ExtractedOccurrence[] = [];
  const nuitkaChecks: SelectedNuitkaCheck[] = [];
  try {
    await reader.prepareContainer?.(inventory.manifest.root_sha256, signal);
    try {
      output = await SafeOutputTree.create(input.outputRoot);
    } catch (cause: unknown) {
      if (cause instanceof SafeOutputTreeCreationFailure) output = cause.tree;
      throw cause;
    }
    const traversal = new ArtifactTraversalObservation();
    traversal.record({
      status: inventory.coverage.status,
      limitations: inventory.limitations,
    });
    await writeSelectedEntries({
      reader,
      output,
      selected: new Map(
        selected.map((item) => [item.occurrence.occurrence_id, item]),
      ),
      available,
      extracted,
      nuitkaChecks,
      traversal,
      signal,
    });
    localReaderOwner = undefined;
    const closeAttempt = await input.resourceScope.release(readerOwner);
    if (closeAttempt.kind === "failed")
      throw input.resourceScope.cleanupFailure(
        { kind: "completed" },
        [closeAttempt],
        { kind: "artifact-inventory", inventory },
      );
    const sourceClose = await releaseTransferredArtifactSource(
      input.resourceScope,
      transferredSource,
    );
    if (sourceClose?.kind === "failed")
      throw input.resourceScope.cleanupFailure(
        { kind: "completed" },
        [sourceClose],
        { kind: "artifact-inventory", inventory },
      );
    if (transferredSource !== undefined) abortIfNeeded(signal);
    extracted.sort((left, right) =>
      compareUnicodeCodePoints(left.relative_path, right.relative_path),
    );
    completed = createExtractionResult(
      input,
      inventory,
      selected,
      extracted,
      nuitkaChecks,
      traversal.snapshot(),
      reader.provenance(),
      output.outputRoot,
    );
    if (input.expectedRootSha256 !== undefined)
      await assertArtifactSelectedSource(sourcePath, input.selectedPath);
    await output.commit(signal);
    return completed;
  } catch (cause: unknown) {
    const cleanupFailures = await releaseExtractionOwners(
      input.resourceScope,
      localReaderOwner,
      output,
      input.outputRoot,
    );
    const [firstCleanup, ...remainingCleanup] = cleanupFailures;
    if (firstCleanup !== undefined) {
      throw input.resourceScope.cleanupFailure(
        { kind: "failed", cause },
        [firstCleanup, ...remainingCleanup],
        output?.published === true && completed !== undefined
          ? { kind: "artifact-extraction", extraction: completed }
          : undefined,
      );
    }
    if (output?.published === true && completed !== undefined) return completed;
    throw cause;
  }
};

const writeSelectedEntries = async ({
  reader,
  output,
  selected,
  available,
  extracted,
  nuitkaChecks,
  traversal,
  signal,
}: {
  readonly reader: ArtifactReader;
  readonly output: SafeOutputTree;
  readonly selected: Map<string, SelectedOccurrence>;
  readonly available: readonly ArtifactOccurrence[];
  readonly extracted: ExtractedOccurrence[];
  readonly nuitkaChecks: SelectedNuitkaCheck[];
  readonly traversal: ArtifactTraversalObservation;
  readonly signal: AbortSignal | undefined;
}): Promise<void> => {
  // Inventory sorting is stable within each path. Preserve that reader order:
  // a path can name several independently selectable ZIP/TOC occurrences.
  const expected = new Map<
    string,
    { occurrences: ArtifactOccurrence[]; next: number }
  >();
  for (const occurrence of available) {
    const queue = expected.get(occurrence.logical_path);
    if (queue === undefined)
      expected.set(occurrence.logical_path, {
        occurrences: [occurrence],
        next: 0,
      });
    else queue.occurrences.push(occurrence);
  }
  const registry = new ArtifactPathRegistry();
  for await (const entry of traversal.entries(reader, signal)) {
    const path = normalizeArtifactPath(entry.path);
    // Logical declarations may share a query path with a real file. They do
    // not consume that file's selection or participate in materialization.
    if (entry.kind !== "file" && entry.kind !== "slice") continue;
    const queue = expected.get(path);
    const occurrence = queue?.occurrences[queue.next];
    if (
      queue === undefined ||
      occurrence === undefined ||
      occurrence.entry_kind !== entry.kind
    ) {
      throw new ArtifactReaderFailure(
        "integrity",
        `Regular artifact entry is missing from inventory: ${path}`,
        { integrityCheck: "inventory-node" },
      );
    }
    queue.next += 1;
    if (queue.next === queue.occurrences.length) expected.delete(path);
    const selectedItem = selected.get(occurrence.occurrence_id);
    if (selectedItem === undefined) continue;
    // Validate the full reader inventory above, but only selected regular
    // entries claim destination paths. Excluded declarations may collide.
    registry.add(path, entry.kind);
    preflight(entry);
    const stream = await reader.open(entry, signal);
    const written = await output.write(
      path,
      stream,
      {
        sha256: selectedItem.node.sha256,
        bytes: selectedItem.node.size,
      },
      signal,
    );
    extracted.push({
      artifact_id: selectedItem.node.artifact_id,
      relative_path: written.relativePath,
      sha256: written.sha256,
      bytes_written: written.bytesWritten,
      created: true,
      limitations: selectedItem.occurrence.limitations,
    });
    // The reader tracks CRC outcomes per opened member; bind the
    // check for this selected occurrence so the result only reports members
    // actually materialized. Logical paths stay unique across fat slices.
    const check = nuitkaCheckOf(reader, occurrence.logical_path);
    if (check !== undefined)
      nuitkaChecks.push({
        occurrenceId: occurrence.occurrence_id,
        check,
      });
    selected.delete(occurrence.occurrence_id);
  }
  if (expected.size > 0)
    throw new ArtifactReaderFailure(
      "integrity",
      `Inventoried regular artifact entries were not materialized: ${[...expected.keys()].sort(compareUnicodeCodePoints).join(", ")}`,
      { integrityCheck: "traversal-coverage" },
    );
};

const releaseExtractionOwners = async (
  resourceScope: ArtifactResourceScope,
  readerOwner: ArtifactResourceOwner | undefined,
  output: SafeOutputTree | undefined,
  outputRoot: string,
): Promise<Extract<ArtifactCleanupAttempt, { readonly kind: "failed" }>[]> => {
  const failures: Extract<
    ArtifactCleanupAttempt,
    { readonly kind: "failed" }
  >[] = [];
  if (readerOwner !== undefined) {
    const attempt = await resourceScope.release(readerOwner);
    if (attempt.kind === "failed") failures.push(attempt);
  }
  if (output !== undefined) {
    const owner: ArtifactResourceOwner = {
      kind: "output-tree",
      tree: output,
      resource: outputRoot,
    };
    const attempt = await resourceScope.release(owner);
    if (attempt.kind === "failed") failures.push(attempt);
  }
  return failures;
};

const createExtractionResult = (
  input: ArtifactExtractionInput,
  inventory: ArtifactInventorySnapshot,
  selected: readonly SelectedOccurrence[],
  extracted: readonly ExtractedOccurrence[],
  nuitkaChecks: readonly SelectedNuitkaCheck[],
  traversal: ArtifactReaderTraversal,
  materializationProvenance: readonly ArtifactCommand[],
  outputRoot: string,
): ArtifactExtractionResult => {
  const selectedIds = new Set(
    selected.map(({ occurrence }) => occurrence.occurrence_id),
  );
  // A root contradiction covers the container bytes every extracted file came from.
  const rootId = inventory.occurrences.find(
    (row) => row.logical_path === ".",
  )?.occurrence_id;
  const rootArtifactId = inventory.occurrences.find(
    (row) => row.logical_path === ".",
  )?.artifact_id;
  const rootContradicted = inventory.integrity_contradictions.some(
    ({ occurrence_id: id }) => id === rootId,
  );
  const integrityContradictions = inventory.integrity_contradictions.filter(
    ({ occurrence_id: id }) => selectedIds.has(id) || id === rootId,
  );
  // Nuitka CRC conclusions are only known after materialization: each
  // mismatched member becomes a typed contradiction
  // whose bytes stay published but observed-untrusted.
  const occurrencesById = new Map(
    selected.map(({ occurrence }) => [occurrence.occurrence_id, occurrence]),
  );
  const nuitkaContradictions = nuitkaChecks.flatMap(
    ({ occurrenceId, check }) => {
      if (check.status !== "mismatched") return [];
      const occurrence = occurrencesById.get(occurrenceId);
      const integrity: Extract<
        ArtifactContainerIntegrityPair,
        { algorithm: "nuitka-crc32" }
      > = {
        algorithm: "nuitka-crc32",
        declared_crc32: (check.declaredCrc32 ?? 0)
          .toString(16)
          .padStart(8, "0"),
        observed_crc32: (check.actualCrc32 ?? 0).toString(16).padStart(8, "0"),
      };
      return [
        {
          ...integrity,
          contradiction_id: artifactContradictionId({
            rootArtifactId: inventory.manifest.root_artifact_id,
            logicalPath: occurrence?.logical_path ?? check.path,
            integrity,
          }),
          occurrence_id: occurrenceId,
          parent_artifact_id:
            rootArtifactId ?? inventory.manifest.root_artifact_id,
          logical_path: occurrence?.logical_path ?? check.path,
          entry_kind: occurrence?.entry_kind === "slice" ? "slice" : "file",
          unpacked: occurrence?.unpacked ?? false,
          trust: "observed-untrusted" as const,
          provenance:
            "container-integrity-metadata-versus-observed-bytes" as const,
          limitations: [
            `The Nuitka member declares CRC32 ${integrity.declared_crc32} but its extracted bytes compute ${integrity.observed_crc32}; the bytes are observed-untrusted.`,
          ],
        },
      ];
    },
  );
  // The inventory already records a Nuitka member's CRC32 mismatch from its
  // declared claim, under the same contradiction id; materialization confirms
  // it on the extracted bytes. One entry survives per id: the confirmed
  // facts replace the inventory's and both notes are kept.
  const contradictionsById = new Map<
    string,
    | (typeof integrityContradictions)[number]
    | (typeof nuitkaContradictions)[number]
  >();
  for (const contradiction of [
    ...integrityContradictions,
    ...nuitkaContradictions,
  ]) {
    const id = contradiction.contradiction_id;
    const existing = contradictionsById.get(id);
    contradictionsById.set(
      id,
      existing === undefined
        ? contradiction
        : {
            ...existing,
            ...contradiction,
            limitations: [
              ...new Set([
                ...existing.limitations,
                ...contradiction.limitations,
              ]),
            ],
          },
    );
  }
  const allContradictions = [...contradictionsById.values()];
  const extractedContradictions =
    allContradictions.length - (rootContradicted ? 1 : 0);
  const files = extracted.map(({ limitations: _limitations, ...file }) => file);
  const limitedFiles = extracted.filter(
    ({ limitations }) => limitations.length > 0,
  ).length;
  const nuitkaFacts: NuitkaExtractionFacts | undefined =
    nuitkaChecks.length === 0
      ? undefined
      : {
          member_checks: nuitkaChecks.map(({ occurrenceId, check }) => ({
            occurrence_id: occurrenceId,
            status: check.status,
            algorithm: check.status === "not-declared" ? null : "crc32",
          })),
          limitations: [],
        };
  const extractionSemantic = {
    source_manifest_id: inventory.manifest.manifest_id,
    selected_occurrence_ids: selected
      .map(({ occurrence }) => occurrence.occurrence_id)
      .sort(compareUnicodeCodePoints),
    files_sha256: digestCanonicalValue(files, "Artifact"),
    output_root_alias: "$OUTPUT_ROOT" as const,
  };
  return artifactExtractionResultSchema.parse({
    manifest: inventory.manifest,
    extraction_manifest: {
      ...extractionSemantic,
      extraction_id: `aex_${digestCanonicalValue(extractionSemantic, "Artifact")}`,
    },
    output_root: outputRoot,
    // Each file keeps its occurrence's limitations, so the extraction's own
    // list does not grow with the archive.
    artifacts: extracted.map(({ limitations, ...file }) =>
      limitations.length === 0
        ? file
        : { ...file, limitations: [...limitations] },
    ),
    containment_verified: true,
    cleanup: { attempted: false, verified: true, residual_paths: [] },
    provenance: [...inventory.provenance, ...materializationProvenance],
    coverage: {
      ...inventory.coverage,
      status: traversal.status,
    },
    integrity_contradictions: allContradictions,
    ...(nuitkaFacts === undefined ? {} : { nuitka: nuitkaFacts }),
    limitations: [
      ...traversal.limitations,
      ...(limitedFiles === 0
        ? []
        : [
            `${String(limitedFiles)} extracted file(s) carry their inventory occurrence's limitations in artifacts[].limitations.`,
          ]),
      input.occurrenceIds !== undefined
        ? "Only caller-selected regular occurrences exposed by the active artifact reader were materialized; unselected entries and nested archive members were not extracted. Inventory integrity checks still cover the full input."
        : traversal.status === "complete"
          ? "All regular files exposed by the active artifact reader were materialized."
          : "All inventoried regular files exposed by the active reader were materialized; source traversal coverage is unknown, so the output is not established as a complete source copy.",
      "Publication verifies the selected inventoried regular files; it does not establish complete content decoding.",
      ...(extractedContradictions === 0
        ? []
        : [
            `${String(extractedContradictions)} extracted file(s) contradict declared integrity metadata; their bytes are observed-untrusted.`,
          ]),
      ...(rootContradicted
        ? [
            "The container contradicts its declared integrity metadata; every extracted file is observed-untrusted.",
          ]
        : []),
    ],
  });
};

/**
 * Refuse a format without an extraction reader before inventory work starts.
 * The target kind, not the host, is unsupported by extraction. The error keeps
 * the caller's spelling of the path; I/O uses the canonical path.
 */
const hasExecutablePack = async (
  probes: ArtifactEmbeddedFormatProbes,
  target: string,
): Promise<boolean> => {
  // A metadata-only module/accelerated target has no extractable members,
  // but it owns the target only when no other payload claim exists, exactly
  // as root classification decides. A stopped or ambiguous recognition is
  // held back the same way: it says nothing about a SEA, CArchive or .NET
  // pack, and a stopped recognition is never "no pack". A verdict the file
  // size alone produced is not a stop: no byte was examined, so the gate
  // falls through to the other packs and the plain unsupported-target
  // refusal, exactly as inventory recognition does.
  const nuitka = await probes.nuitka();
  const metadataOnly =
    nuitka.status === "located" && nuitka.structure.layout === "metadata-only"
      ? nuitka.structure
      : undefined;
  // A located payload structure carries the confirmed KAX/KAY carrier
  // claim; the admission and reader decide extractability, not this probe
  // gate.
  if (nuitka.status === "located" && metadataOnly === undefined) return true;
  const nuitkaStopped =
    nuitka.status === "limited" && !gatedBySize(nuitka)
      ? probes.nuitkaLimitFailure(nuitka)
      : nuitka.status === "unsupported"
        ? unsupportedTarget(
            "extract_artifact",
            target,
            "nuitka",
            `No extractable Nuitka payload members: ${nuitka.message}`,
          )
        : undefined;
  if (
    (await probes.nodeSea()) !== undefined ||
    (await probes.pyInstaller()) !== undefined
  )
    return true;
  const bun = await probes.bunStandalone();
  if (
    bun.status === "present" ||
    (await probes.denoStandalone()).status === "present" ||
    (await probes.dotnetBundle()) !== undefined
  )
    return true;
  if (metadataOnly !== undefined)
    throw unsupportedTarget(
      "extract_artifact",
      target,
      "nuitka",
      `No extractable Nuitka payload members: the confirmed structure is a metadata-only ${
        metadataOnly.compileMode === "module"
          ? "module (shared library)"
          : metadataOnly.compileMode === "accelerated"
            ? "accelerated (executable without a payload archive)"
            : "target of unknown compile mode"
      } with a constants blob and no payload archive.`,
    );
  if (nuitkaStopped !== undefined) throw nuitkaStopped;
  if (bun.status === "limited") throw bun.failure;
  const seaFailure = probes.completedFacts().nodeSeaRecognitionFailure;
  if (seaFailure !== undefined) throw seaFailure;
  return false;
};

const requireExtractableFormat = async (
  path: string,
  input: Pick<
    ArtifactExtractionInput,
    | "inputPath"
    | "selectedPath"
    | "inputFormat"
    | "resourceScope"
    | "expectedRootSha256"
    | "readerLimits"
  >,
  signal?: AbortSignal,
): Promise<ArtifactEmbeddedFormatProbeFacts | undefined> => {
  const format = input.inputFormat;
  const directory = (await lstat(path)).isDirectory();
  // A thin Mach-O has no child entries of its own: inventory lists only its
  // root unless it carries an embedded pack, so it takes the same pack probe
  // as ELF and PE while only the universal container has a slice reader.
  if (!directory && artifactFormatDescriptor(format)?.extractable !== true) {
    const detected = await withArtifactRegularFile(
      path,
      input.resourceScope,
      signal,
      async (source) => {
        const probes = new ArtifactEmbeddedFormatProbes(
          path,
          source,
          signal,
          undefined,
          input.readerLimits,
        );
        const pack =
          (await probes.godotPck()) !== undefined ||
          ((format === "elf" || format === "pe" || format === "mach-o") &&
            (await hasExecutablePack(
              probes,
              input.selectedPath ?? input.inputPath,
            ))) ||
          (format === "pe" && (await hasEmbeddedManagedResources(probes))) ||
          (format === "elf" &&
            (await locatesQualcommMbnHashSegment(
              (offset, length) =>
                readFileHandleRange(source.handle, offset, length, () =>
                  abortIfNeeded(signal),
                ),
              source.initial.size,
            )));
        if (pack && input.expectedRootSha256 !== undefined) {
          const digest = await hashStableRootArtifactHandle(
            path,
            source.handle,
            source.initial,
            signal,
          );
          assertAdmittedRootDigest(
            path,
            input.expectedRootSha256,
            digest.sha256,
          );
        }
        return { pack, probeFacts: probes.completedFacts() };
      },
    );
    if (!detected.pack)
      throw unsupportedTarget(
        "extract_artifact",
        input.selectedPath ?? input.inputPath,
        format,
        `Artifact format has no extraction reader: ${format}`,
      );
    return detected.probeFacts;
  }
  return undefined;
};

/** Reader selection belongs to inventory classification, not the adapter hint. */
const createReader = async (
  path: string,
  input: Pick<
    ArtifactExtractionInput,
    | "inputPath"
    | "selectedPath"
    | "environment"
    | "asarHeaderAdmission"
    | "resourceScope"
    | "espFlashSelection"
    | "readerLimits"
    | "integrityPolicy"
  >,
  manifest: ArtifactGraphManifest,
  transferredSource?: ActiveArtifactInventorySource,
  signal?: AbortSignal,
): Promise<ArtifactReader> => {
  const containerFormat = manifest.root_format;
  if (containerFormat === "ines" && transferredSource === undefined) {
    let source: Awaited<ReturnType<typeof openRootArtifact>>;
    try {
      source = await openRootArtifact(path, input.resourceScope, signal);
    } catch (cause: unknown) {
      abortIfNeeded(signal);
      if (
        inventorySourceChanged(cause) ||
        (cause instanceof ArtifactReaderFailure && cause.reason === "path")
      )
        throw new ArtifactReaderFailure(
          "integrity",
          `Inventoried source changed: ${path}`,
          { cause, integrityCheck: "container-identity" },
        );
      throw cause;
    }
    try {
      const digest = await hashStableRootArtifactHandle(
        path,
        source.handle,
        source.initial,
        signal,
      );
      assertAdmittedRootDigest(path, manifest.root_sha256, digest.sha256);
      return new InesArtifactReader(path, source, source.owner);
    } catch (cause: unknown) {
      const attempt = await input.resourceScope.release({
        kind: "file-handle",
        handle: source.owner,
        resource: `iNES source ${path}`,
      });
      if (attempt.kind === "failed")
        throw input.resourceScope.cleanupFailure({ kind: "failed", cause }, [
          attempt,
        ]);
      throw cause;
    }
  }
  // DMG inventory may mount read-only, but extraction has no DMG authority.
  const reader =
    containerFormat === "dmg"
      ? undefined
      : createArtifactReader(path, containerFormat, {
          environment: input.environment,
          // Inventory already records inaccessible descendants as omissions.
          // Keep that traversal policy here; the selected-path check below
          // still refuses any inventoried file that cannot be materialized.
          unreadableDirectories: "omit",
          selectedPath: absoluteCallerPath(
            input.selectedPath ?? input.inputPath,
          ),
          admission: transferredSource?.admission,
          espFlashSelection: input.espFlashSelection,
          readerLimits: input.readerLimits,
          integrity: input.integrityPolicy,
          asarHeaderAdmission:
            containerFormat === "asar"
              ? (input.asarHeaderAdmission ??
                resolveAsarHeaderAdmission(input.environment))
              : undefined,
        });
  if (reader === undefined)
    throw unsupportedTarget(
      "extract_artifact",
      input.selectedPath ?? input.inputPath,
      containerFormat,
      `Artifact format has no extraction reader: ${containerFormat}`,
    );
  return reader;
};

const preflight = (entry: ArtifactEntry): void => {
  // A directory or other non-byte entry is the caller's selection; an
  // encrypted member holds bytes REA cannot read.
  if (entry.kind !== "file" && entry.kind !== "slice")
    throw new ArtifactReaderFailure(
      "path",
      `Selected artifact entry cannot be read: ${entry.path}`,
    );
  if (entry.encrypted)
    throw new ArtifactReaderFailure(
      "unavailable",
      `Selected artifact entry is encrypted: ${entry.path}`,
    );
};

const inventorySourceChanged = (cause: unknown): boolean =>
  cause instanceof Error &&
  "code" in cause &&
  ["ENOENT", "ENOTDIR", "EISDIR", "ENOTFILE", "ESTALE", "ELOOP"].includes(
    String(cause.code),
  );
