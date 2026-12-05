import type { AsarHeaderAdmission } from "../../config/asarHeaderAdmission.js";
import {
  artifactContainerIntegrityDetails,
  artifactIntegrityPair,
  artifactIntegrityDetails,
  type ArtifactContainerIntegrityPair,
  type ArtifactIntegrityPair,
  type SignedAfterPackingExplanation,
} from "../../domain/artifactIntegrity.js";
import { isAbsolute } from "node:path";
import { createHash, type Hash } from "node:crypto";
import { crc32 } from "node:zlib";

import {
  annotateEnglishUnicodeCaseCollisions,
  ArtifactPathRegistry,
  normalizeArtifactPath,
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  abortIfNeeded,
  DirectoryArtifactEntryAccessDenied,
  DirectoryArtifactReader,
  streamChunkToBuffer,
} from "../../resources/index.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import {
  ArtifactTraversalLimitFailure,
  ArtifactTraversalObservation,
  declaredArtifactEntries,
} from "../ArtifactTraversalObservation.js";
import type { ArtifactInventoryOptions } from "./types.js";
import { AsarArtifactReader } from "../AsarArtifactReader.js";
import {
  InesArtifactReader,
  type InesRegionScan,
} from "../InesArtifactReader.js";
import type {
  ArtifactNode,
  ArtifactOccurrence,
} from "../../domain/artifactGraph.js";
import {
  classifyArtifactContent,
  classifyArtifactHeader,
  createArtifactNode,
  createOccurrence,
  noteUnreadContainerSuffix,
  indexDestinationOccurrencesByPath,
  resolveOccurrenceParents,
  type ArtifactParentResolution,
} from "./ArtifactGraphConstruction.js";
import { invariantViolation } from "../../domain/internalInvariant.js";
import type { ArtifactIntegrityPolicyName } from "../../domain/artifactIntegrityPolicy.js";
import { hashReadable } from "../ArtifactHash.js";
import {
  DirectoryTreeDigestBuilder,
  type DirectoryRootDigest,
} from "../../domain/directoryTreeDigest.js";
import {
  explainPeSignedAfterPacking,
  MAX_SIGNED_AFTER_PACKING_PE_BYTES,
  signedAfterPackingBudgetLimitation,
} from "../../native/pe/PeUnsignedDigest.js";
import {
  STANDALONE_MEMBER_CONTENT_FORMATS,
  annotateStandaloneDirectoryMember,
  nuitkaAnnotationBudgets,
  type StandaloneAnnotationBudgets,
} from "../nuitka/NuitkaStandaloneAnnotation.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../../domain/artifactReaderLimits.js";
import { nuitkaStoredCrc32 } from "../../domain/nuitka/NuitkaWireFormat.js";
import {
  openMemberStreamRangeReader,
  type ArtifactMemberRangeReader,
} from "../ArtifactMemberRangeReader.js";
import { ArtifactMemberEmbeddedFormatAnnotator } from "../ArtifactMemberEmbeddedFormatAnnotator.js";

export interface PendingIntegrityContradiction {
  readonly occurrence: ArtifactOccurrence;
  readonly integrity: ArtifactIntegrityPair;
  readonly entryKind: "file" | "slice";
  readonly unpacked: boolean;
  readonly signingExplanation?: SignedAfterPackingExplanation;
}

const emptyScan = (): {
  readonly nodes: Map<string, ArtifactNode>;
  readonly occurrences: ArtifactOccurrence[];
  readonly pendingContradictions: PendingIntegrityContradiction[];
} => ({ nodes: new Map(), occurrences: [], pendingContradictions: [] });

type ScanEntries = ReturnType<typeof emptyScan>;

interface ScanContext extends ScanEntries {
  readonly acquisitionLimits: ArtifactInventoryOptions["acquisitionLimits"];
  entriesExamined: number;
  bytesRead: number;
  readonly reader: ArtifactReader;
  readonly signal: AbortSignal | undefined;
  readonly integrity: ArtifactIntegrityPolicyName;
  readonly asarHeaderAdmission: AsarHeaderAdmission | undefined;
  readonly occurrenceCountByPath: Map<string, number>;
  readonly registry: ArtifactPathRegistry;
  readonly expandedContainerIds: Set<string>;
  readonly ownedReaders: ArtifactReader[];
  readonly reconstruction:
    | {
        readonly hash: Hash;
        readonly regionOrder: string[];
        bytes: number;
      }
    | undefined;
  readonly traversal: ArtifactTraversalObservation;
  /** The root directory's tree digest, collected from its own walk only. */
  readonly tree: DirectoryTreeDigestBuilder | undefined;
  readonly standaloneBudgets: StandaloneAnnotationBudgets;
  standaloneTruncated: boolean;
  readonly standaloneLimitations: string[];
  readonly standaloneAnnotated: ArtifactOccurrence[];
  embeddedTruncated: boolean;
  readonly embeddedLimitations: string[];
  readonly embeddedAnnotated: ArtifactOccurrence[];
}

/** Special members the tree records without reading them. */
const RECORDED_SPECIAL_KINDS: ReadonlySet<string> = new Set([
  "fifo",
  "socket",
  "block-device",
  "character-device",
]);

export const scanReader = async (
  reader: ArtifactReader | undefined,
  ownedReaders: ArtifactReader[],
  signal?: AbortSignal,
  integrity: ArtifactIntegrityPolicyName = "fail",
  asarHeaderAdmission?: AsarHeaderAdmission,
  acquisitionLimits?: ArtifactInventoryOptions["acquisitionLimits"],
  // The documented defaults apply only when the caller passes no budgets;
  // the inventory always hands over its caller's resolved limits.
  standaloneBudgets: StandaloneAnnotationBudgets = nuitkaAnnotationBudgets(
    DEFAULT_NUITKA_READER_LIMITS,
  ),
): Promise<
  ScanEntries & {
    readonly caseCollisionLimitation: string | undefined;
    readonly inesRegionScan: InesRegionScan | undefined;
    readonly parentResolution: ArtifactParentResolution;
    readonly traversal: ArtifactReaderTraversal;
    /** A recorded disagreement between the root's own checksum and its bytes. */
    readonly rootContradiction: ArtifactContainerIntegrityPair | undefined;
    /** A directory root's tree digest; absent for every other root. */
    readonly rootDigest: DirectoryRootDigest | undefined;
    readonly terminalLimit: ArtifactTraversalLimitFailure | undefined;
    /** Standalone member annotation outcome: truncation state,
     * limitation notes and the occurrences with a confirmed Nuitka carrier
     * (live references; their IDs are re-read after the occurrence rekey). */
    readonly nuitkaStandalone: {
      readonly truncated: boolean;
      readonly limitations: readonly string[];
      readonly annotated: readonly ArtifactOccurrence[];
    };
    /** Nested member embedded-format annotation outcome: same
     * shape, occurrences annotated inside outer containers. */
    readonly nuitkaEmbedded: {
      readonly truncated: boolean;
      readonly limitations: readonly string[];
      readonly annotated: readonly ArtifactOccurrence[];
    };
  }
> => {
  const entries = emptyScan();
  if (reader === undefined)
    return {
      ...entries,
      caseCollisionLimitation: undefined,
      inesRegionScan: undefined,
      parentResolution: {
        unknownParentOccurrences: new Set(),
        limitations: [],
      },
      traversal: { status: "complete", limitations: [] },
      rootContradiction: undefined,
      rootDigest: undefined,
      terminalLimit: undefined,
      nuitkaStandalone: { truncated: false, limitations: [], annotated: [] },
      nuitkaEmbedded: { truncated: false, limitations: [], annotated: [] },
    };
  const maximumEntries = acquisitionLimits?.maximumEntries;
  if (
    maximumEntries !== undefined &&
    (!Number.isSafeInteger(maximumEntries) || maximumEntries < 0)
  )
    throw invariantViolation(
      "Artifact inventory maximumEntries must be a nonnegative safe integer",
    );
  const context: ScanContext = {
    acquisitionLimits,
    entriesExamined: 0,
    bytesRead: 0,
    reader,
    signal,
    integrity,
    asarHeaderAdmission,
    ...entries,
    occurrenceCountByPath: new Map<string, number>(),
    registry: new ArtifactPathRegistry(),
    expandedContainerIds: new Set<string>(),
    ownedReaders,
    reconstruction:
      reader instanceof InesArtifactReader
        ? { hash: createHash("sha256"), regionOrder: [], bytes: 0 }
        : undefined,
    traversal: new ArtifactTraversalObservation(),
    tree:
      reader instanceof DirectoryArtifactReader
        ? new DirectoryTreeDigestBuilder()
        : undefined,
    standaloneBudgets,
    standaloneTruncated: false,
    standaloneLimitations: [],
    standaloneAnnotated: [],
    embeddedTruncated: false,
    embeddedLimitations: [],
    embeddedAnnotated: [],
  };
  const terminalLimit = await visitArtifactEntries(context, reader, "");
  const rootContradiction = containerContradiction(reader, integrity);
  // Archive directories may appear after their children. Resolve containment
  // against the complete index before directory identities are materialized.
  const { occurrences } = entries;
  const byPath = indexDestinationOccurrencesByPath(occurrences);
  const parentResolution = resolveOccurrenceParents(
    occurrences,
    byPath,
    context.expandedContainerIds,
  );
  return {
    ...entries,
    caseCollisionLimitation: annotateEnglishUnicodeCaseCollisions(occurrences),
    inesRegionScan:
      context.reconstruction === undefined
        ? undefined
        : {
            region_order: context.reconstruction.regionOrder,
            bytes: context.reconstruction.bytes,
            sha256: context.reconstruction.hash.digest("hex"),
          },
    parentResolution,
    traversal: context.traversal.snapshot(),
    rootContradiction,
    rootDigest: context.tree?.finish(),
    terminalLimit,
    nuitkaStandalone: {
      truncated: context.standaloneTruncated,
      limitations: context.standaloneLimitations,
      annotated: context.standaloneAnnotated,
    },
    nuitkaEmbedded: {
      truncated: context.embeddedTruncated,
      limitations: context.embeddedLimitations,
      annotated: context.embeddedAnnotated,
    },
  };
};

/** Apply the integrity policy to a checksum the root declares over its own bytes. */
const containerContradiction = (
  reader: ArtifactReader,
  integrity: ArtifactIntegrityPolicyName,
): ArtifactContainerIntegrityPair | undefined => {
  const pair = reader.containerIntegrity?.();
  if (pair === undefined || pair.declared_crc32 === pair.observed_crc32)
    return undefined;
  if (integrity === "fail")
    throw new ArtifactReaderFailure(
      "integrity",
      "Artifact integrity metadata disagrees with content: .",
      { integrityCheck: "declared-digest" },
      artifactContainerIntegrityDetails(".", pair),
    );
  return pair;
};

class InventoryAcquisitionLimit extends ArtifactReaderFailure {
  constructor() {
    super(
      "limit",
      "Artifact inventory acquisition allowance exhausted; member coverage is incomplete.",
    );
  }
}

const admitExaminedEntry = (context: ScanContext): void => {
  if (context.acquisitionLimits === undefined) return;
  if (context.entriesExamined >= context.acquisitionLimits.maximumEntries)
    throw new InventoryAcquisitionLimit();
  context.entriesExamined += 1;
};

const inventoryEntries = (
  context: ScanContext,
  reader: ArtifactReader,
  prefix: string,
): AsyncIterator<ArtifactEntry> => {
  // Only the root directory's own walk feeds its tree digest.
  const tree = reader === context.reader ? context.tree : undefined;
  return declaredArtifactEntries(reader, context.signal, {
    onCoverage: (coverage) => {
      context.traversal.record(coverage);
      if (coverage.status !== "complete")
        for (const limitation of coverage.limitations.length === 0
          ? ["The directory walk did not declare complete coverage."]
          : coverage.limitations)
          tree?.incomplete(limitation);
    },
    ...(reader instanceof DirectoryArtifactReader &&
    context.acquisitionLimits !== undefined
      ? {
          admitExaminedEntry: () => admitExaminedEntry(context),
        }
      : {}),
    onOmission: (omission) => {
      context.traversal.omit({
        ...omission,
        path:
          prefix.length === 0 ? omission.path : `${prefix}/${omission.path}`,
      });
      if (tree === undefined) return;
      // The tree records each name's exact bytes, never a normalized form.
      const path = omission.path;
      if (RECORDED_SPECIAL_KINDS.has(omission.kind))
        tree.add({
          kind: omission.kind as
            | "fifo"
            | "socket"
            | "block-device"
            | "character-device",
          path,
        });
      else
        tree.incomplete(
          `The walk omitted ${omission.kind} at ${JSON.stringify(path)}.`,
        );
    },
  })[Symbol.asyncIterator]();
};

const visitArtifactEntries = async (
  context: ScanContext,
  currentReader: ArtifactReader,
  prefix: string,
): Promise<ArtifactTraversalLimitFailure | undefined> => {
  const stack: Array<{
    readonly reader: ArtifactReader;
    readonly prefix: string;
    readonly containerId: string | null;
    readonly iterator: AsyncIterator<ArtifactEntry>;
  }> = [
    {
      reader: currentReader,
      prefix,
      containerId: null,
      iterator: inventoryEntries(context, currentReader, prefix),
    },
  ];
  let failure: { readonly cause: unknown } | undefined;
  let terminalLimit: ArtifactTraversalLimitFailure | undefined;
  try {
    while (stack.length > 0) {
      const frame = stack.at(-1);
      if (frame === undefined) break;
      const next = await frame.iterator.next();
      if (next.done) {
        stack.pop();
        continue;
      }
      const entry = next.value;
      if (!(frame.reader instanceof DirectoryArtifactReader))
        admitExaminedEntry(context);
      const logicalPath = normalizeArtifactPath(
        frame.prefix.length === 0
          ? entry.path
          : `${frame.prefix}/${entry.path}`,
      );
      const expandableAsar = isExpandableAsar(entry, logicalPath);
      // PyInstaller rows, Bun modules, Deno virtual files, and .NET resource
      // and manifest resource names are source-distinct even when their logical destinations
      // collide, as flat keys `a` and `a/b` do.
      // Inventory retains those observations; the extraction path registry
      // remains the authority for materialization.
      if (
        frame.reader.format !== "pyinstaller" &&
        frame.reader.format !== "bun-standalone" &&
        frame.reader.format !== "deno-standalone" &&
        frame.reader.format !== "dotnet-resources" &&
        frame.reader.format !== "dotnet-assembly"
      )
        context.registry.add(
          logicalPath,
          expandableAsar ? "directory" : entry.kind,
        );
      const duplicateOrdinal =
        context.occurrenceCountByPath.get(logicalPath) ?? 0;
      context.occurrenceCountByPath.set(logicalPath, duplicateOrdinal + 1);
      const occurrence = createOccurrence(
        entry,
        logicalPath,
        entry.kind === "metadata" ? frame.containerId : null,
        { duplicateOrdinal, sourceFormat: frame.reader.format },
      );
      // Nested member embedded-format annotation: driven
      // by the same sequential hash stream as the digest, never pushed onto
      // the traversal stack, never recursed. Directory members are owned by
      // the standalone annotator above.
      const embedded =
        entry.kind !== "file" && entry.kind !== "slice"
          ? undefined
          : createEmbeddedMemberAnnotator(
              context,
              frame.reader,
              entry,
              occurrence,
            );
      let digested:
        | {
            readonly node: ArtifactNode;
            readonly mismatched: boolean;
            readonly signingExplanation:
              | SignedAfterPackingExplanation
              | undefined;
            readonly classification: ReturnType<typeof classifyArtifactContent>;
          }
        | undefined;
      try {
        try {
          digested = await digestArtifactEntry(
            context,
            frame.reader,
            entry,
            logicalPath,
            occurrence,
            embedded?.annotator,
          );
        } catch (cause: unknown) {
          if (
            !(cause instanceof DirectoryArtifactEntryAccessDenied) &&
            !(cause instanceof ArtifactEntryContentUnavailable)
          )
            throw cause;
          abortIfNeeded(context.signal);
          const limitation =
            cause instanceof ArtifactEntryContentUnavailable
              ? cause.limitation
              : cause.message;
          const traversal =
            cause instanceof ArtifactEntryContentUnavailable
              ? cause.traversal
              : { status: "unknown" as const, limitations: [limitation] };
          if (traversal !== undefined) context.traversal.record(traversal);
          occurrence.hash_status = "unavailable";
          // A reader that refuses content it already listed with a limitation
          // names the same reason on the entry and on the refusal.
          if (!occurrence.limitations.includes(limitation))
            occurrence.limitations.push(limitation);
        }
        if (digested === undefined) noteUnreadContainerSuffix(occurrence);
        else {
          context.nodes.set(digested.node.artifact_id, digested.node);
          occurrence.artifact_id = digested.node.artifact_id;
          const seaMainScript =
            entry.formatMetadata?.kind === "node-sea-entry" &&
            entry.formatMetadata.role === "main-script";
          occurrence.artifact_kind = seaMainScript
            ? "javascript"
            : digested.classification.kind;
          occurrence.artifact_format = seaMainScript
            ? "javascript-bundle"
            : digested.classification.format;
          occurrence.hash_status = digested.mismatched
            ? "mismatched"
            : "verified";
          if (digested.mismatched)
            occurrence.limitations.push(
              digested.signingExplanation === undefined
                ? "Declared integrity metadata contradicts observed bytes."
                : "Declared integrity metadata contradicts observed bytes; Authenticode signing after packing restores the declared SHA-256 when IMAGE_DIRECTORY_ENTRY_SECURITY is stripped. Bytes remain observed-untrusted.",
            );
        }
        // Nested member embedded-format annotation: single
        // hook over the digest stream's retained evidence, byte-classified
        // native members only, before dispose releases the retained window.
        // Never pushed onto the traversal stack, never recursed; directory
        // members stay with the standalone annotator below.
        if (
          embedded !== undefined &&
          digested !== undefined &&
          !digested.mismatched &&
          !context.embeddedTruncated &&
          (STANDALONE_MEMBER_CONTENT_FORMATS as readonly string[]).includes(
            digested.classification.contentFormat,
          )
        ) {
          // Annotation is enrichment over already-streamed bytes: an
          // unexpected failure discloses on the occurrence and keeps the
          // rest of the inventory intact. Only cancellation propagates.
          const outcome = await embedded.annotator
            .finish()
            .catch((cause: unknown) => {
              if (
                cause instanceof ArtifactReaderFailure &&
                cause.reason === "cancelled"
              )
                throw cause;
              abortIfNeeded(context.signal);
              const limitation = `Nested member annotation failed unexpectedly: ${errorMessage(cause)}; the member stays unannotated.`;
              occurrence.limitations.push(limitation);
              return {
                status: "absent" as const,
              };
            });
          if (outcome.status === "limited") context.embeddedTruncated = true;
          if ("limitation" in outcome)
            context.embeddedLimitations.push(outcome.limitation);
          if (outcome.status === "annotated")
            context.embeddedAnnotated.push(occurrence);
        }
      } finally {
        await embedded?.annotator.dispose();
      }
      // Standalone directory member annotation: single
      // hook, byte-classified native members only, stopped entirely once a
      // budget truncation is recorded.
      if (
        frame.reader instanceof DirectoryArtifactReader &&
        digested !== undefined &&
        !digested.mismatched &&
        !context.standaloneTruncated &&
        (STANDALONE_MEMBER_CONTENT_FORMATS as readonly string[]).includes(
          digested.classification.contentFormat,
        )
      ) {
        // Annotation is enrichment: an unexpected failure discloses on the
        // occurrence and keeps the rest of the inventory intact. Only
        // cancellation propagates.
        const outcome = await annotateStandaloneDirectoryMember({
          reader: frame.reader,
          entry,
          occurrence,
          budgets: context.standaloneBudgets,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        }).catch((cause: unknown) => {
          if (
            cause instanceof ArtifactReaderFailure &&
            cause.reason === "cancelled"
          )
            throw cause;
          abortIfNeeded(context.signal);
          const limitation = `Standalone member annotation failed unexpectedly: ${errorMessage(cause)}; the member stays unannotated.`;
          occurrence.limitations.push(limitation);
          return { status: "absent" as const };
        });
        if (outcome.status === "truncated") {
          context.standaloneTruncated = true;
          // A budget stop is disclosed only when the scan already confirmed
          // Nuitka evidence: without any annotated member there is no
          // Nuitka claim that the stop would qualify.
          if (context.standaloneAnnotated.length > 0)
            context.standaloneLimitations.push(outcome.limitation);
        } else if ("limitation" in outcome) {
          context.standaloneLimitations.push(outcome.limitation);
        }
        if (outcome.status === "annotated")
          context.standaloneAnnotated.push(occurrence);
      }
      context.occurrences.push(occurrence);
      if (frame.reader === context.reader && context.tree !== undefined)
        recordTreeMember(context.tree, entry, entry.path, digested?.node);
      if (
        expandableAsar &&
        digested !== undefined &&
        digested.classification.format === "asar" &&
        !digested.mismatched
      ) {
        const nested = new AsarArtifactReader(
          entry.adapterKey,
          context.asarHeaderAdmission === undefined
            ? {}
            : { headerAdmission: context.asarHeaderAdmission },
        );
        context.ownedReaders.push(nested);
        await nested.prepareContainer(digested.node.sha256, context.signal);
        // Only traversed containers can own members, not opaque ASAR-named files.
        context.expandedContainerIds.add(occurrence.occurrence_id);
        stack.push({
          reader: nested,
          prefix: logicalPath,
          containerId: occurrence.occurrence_id,
          iterator: inventoryEntries(context, nested, logicalPath),
        });
      }
    }
  } catch (cause: unknown) {
    if (cause instanceof InventoryAcquisitionLimit) {
      context.traversal.record({
        status: "unknown",
        limitations: [cause.message],
      });
      context.tree?.incomplete(cause.message);
    } else if (cause instanceof ArtifactTraversalLimitFailure) {
      terminalLimit = cause;
    } else failure = { cause };
  } finally {
    // Readers remain owned by the inventory until its complete observation is built.
    for (const { iterator, prefix, reader } of stack.reverse()) {
      try {
        await iterator.return?.();
      } catch (cause: unknown) {
        failure = {
          cause: ArtifactReaderFailure.withCleanup(
            failure === undefined ? (terminalLimit ?? cause) : failure.cause,
            ArtifactReaderFailure.cleanupObservation(
              cause,
              `artifact traversal for ${prefix || reader.format}`,
            ),
          ),
        };
      }
    }
  }
  if (failure !== undefined) throw failure.cause;
  return terminalLimit;
};

/** Record one root-directory member, or why it leaves the tree digest partial. */
const recordTreeMember = (
  tree: DirectoryTreeDigestBuilder,
  entry: ArtifactEntry,
  path: string,
  node: ArtifactNode | undefined,
): void => {
  if (entry.kind === "directory") tree.add({ kind: "directory", path });
  else if (entry.kind === "file" && node !== undefined)
    tree.add({ kind: "file", path, sha256: node.sha256 });
  else if (entry.kind === "symlink" && entry.linkTarget !== undefined)
    tree.add({ kind: "symlink", path, targetHex: entry.linkTarget.hex });
  else
    tree.incomplete(
      `The ${entry.kind} at ${JSON.stringify(path)} was not read, so its content is unknown.`,
    );
};

/** Builds the nested-member embedded-format annotator for one
 * container member. Directory members stay with the standalone annotator;
 * members without a declared extent cannot support the bounded replay, so
 * they are never annotated. */
const createEmbeddedMemberAnnotator = (
  context: ScanContext,
  currentReader: ArtifactReader,
  entry: ArtifactEntry,
  occurrence: ArtifactOccurrence,
):
  | { readonly annotator: ArtifactMemberEmbeddedFormatAnnotator }
  | undefined => {
  if (currentReader instanceof DirectoryArtifactReader) return undefined;
  // A recorded budget truncation ends nested annotation for the whole scan;
  // later members keep their bytes unretained instead of buffering windows
  // no probe will read.
  if (context.embeddedTruncated) return undefined;
  if (entry.encrypted || entry.declaredSize === null) return undefined;
  const budgets = context.standaloneBudgets;
  const rangeReader: ArtifactMemberRangeReader | undefined =
    openMemberStreamRangeReader(entry, currentReader, budgets);
  return {
    annotator: new ArtifactMemberEmbeddedFormatAnnotator({
      entry,
      occurrence,
      budgets,
      rangeReader,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    }),
  };
};

const digestArtifactEntry = async (
  context: ScanContext,
  currentReader: ArtifactReader,
  entry: ArtifactEntry,
  logicalPath: string,
  occurrence: ArtifactOccurrence,
  embeddedSink?: ArtifactMemberEmbeddedFormatAnnotator,
): Promise<
  | {
      readonly node: ArtifactNode;
      readonly mismatched: boolean;
      readonly signingExplanation: SignedAfterPackingExplanation | undefined;
      readonly classification: ReturnType<typeof classifyArtifactContent>;
    }
  | undefined
> => {
  if ((entry.kind !== "file" && entry.kind !== "slice") || entry.encrypted)
    return undefined;
  if (
    context.acquisitionLimits !== undefined &&
    entry.declaredSize !== null &&
    entry.declaredSize >
      context.acquisitionLimits.maximumBytes - context.bytesRead
  )
    throw new InventoryAcquisitionLimit();
  const reconstruction =
    currentReader === context.reader ? context.reconstruction : undefined;
  if (reconstruction !== undefined && entry.byteOffset !== reconstruction.bytes)
    throw new ArtifactReaderFailure("integrity", "Noncontiguous iNES regions", {
      integrityCheck: "reconstruction",
    });
  const claim = entry.declaredIntegrity;
  // A CRC-32 claim is verified over the same single read as the identity
  // digests; the running value is finalized below, before the comparison.
  let observedCrc32 = 0;
  const digest = await hashReadable(
    await currentReader.open(entry, context.signal),
    context.signal,
    claim?.algorithm === "md5" ? "md5" : "sha256",
    context.asarHeaderAdmission,
    (chunk) => {
      if (
        context.acquisitionLimits !== undefined &&
        chunk.length >
          context.acquisitionLimits.maximumBytes - context.bytesRead
      )
        throw new InventoryAcquisitionLimit();
      context.bytesRead += chunk.length;
      embeddedSink?.observe(chunk);
      if (claim?.algorithm === "nuitka-crc32")
        observedCrc32 = crc32(chunk, observedCrc32);
      if (reconstruction !== undefined) {
        reconstruction.hash.update(chunk);
        reconstruction.bytes += chunk.length;
      }
    },
  );
  reconstruction?.regionOrder.push(entry.path);
  const observedCrc32Value = observedCrc32 >>> 0;
  const observed =
    claim?.algorithm === "md5"
      ? digest.md5
      : claim?.algorithm === "nuitka-crc32"
        ? observedCrc32Value.toString(16).padStart(8, "0")
        : digest.sha256;
  if (claim !== null && observed === undefined)
    throw new ArtifactReaderFailure(
      "integrity",
      "The selected integrity digest was not computed",
      { integrityCheck: "declared-digest" },
    );
  // The producer stores `crc32 or 1`: an empty member computes 0 and is
  // stored as 1. Compare the stored form while `observed` keeps the raw
  // computed fact in the integrity details.
  const comparable =
    claim?.algorithm === "nuitka-crc32"
      ? nuitkaStoredCrc32(observedCrc32Value).toString(16).padStart(8, "0")
      : observed;
  const mismatched = claim !== null && claim.digest !== comparable;
  const sliceHeader =
    entry.kind === "slice"
      ? classifyArtifactHeader(digest, digest.bytes)
      : undefined;
  const classified =
    sliceHeader !== undefined
      ? {
          kind: "universal-slice" as const,
          format: "mach-o" as const,
          contentFormat: sliceHeader.format,
          contentArchitecture: sliceHeader.architecture,
        }
      : classifyArtifactContent(logicalPath, digest, digest.bytes);
  let signingExplanation: SignedAfterPackingExplanation | undefined;
  let explanationFailure: unknown;
  if (
    mismatched &&
    claim !== null &&
    observed !== undefined &&
    entry.unpacked &&
    claim.algorithm === "sha256" &&
    classified.contentFormat === "pe"
  ) {
    const mismatchDetails = artifactIntegrityDetails(
      logicalPath,
      claim,
      observed,
      entry.unpacked,
    );
    try {
      const attempt = await explainUnpackedPeSignedAfterPacking({
        reader: currentReader,
        entry,
        observedBytes: digest.bytes,
        observedSha256: digest.sha256,
        declaredSha256: claim.digest,
        signal: context.signal,
        context,
      });
      if (attempt.status === "explained")
        signingExplanation = attempt.explanation;
      else if (attempt.status === "skipped")
        occurrence.limitations.push(attempt.limitation);
    } catch (cause: unknown) {
      if (
        cause instanceof ArtifactReaderFailure &&
        (cause.cleanup !== undefined || (cause.cleanupLeases?.length ?? 0) > 0)
      ) {
        const cleanup = ArtifactReaderFailure.cleanupObservation(
          cause,
          `signing explanation for ${logicalPath}`,
        );
        if (context.signal?.aborted === true)
          throw ArtifactReaderFailure.withCleanup(
            new ArtifactReaderFailure(
              "cancelled",
              "Artifact inventory cancelled",
              { cause: context.signal.reason },
            ),
            cleanup,
            cause.partialObservation,
            cause.cleanupLeases,
          );
        // Keep the first mismatch digest pair when the optional read's cleanup
        // also fails; completed observations must survive later cleanup.
        throw ArtifactReaderFailure.withCleanup(
          new ArtifactReaderFailure(
            "integrity",
            `Artifact integrity metadata disagrees with content: ${logicalPath}`,
            {
              integrityCheck: "declared-digest",
              cause,
            },
            mismatchDetails,
          ),
          cleanup,
          cause.partialObservation,
          cause.cleanupLeases,
        );
      }
      abortIfNeeded(context.signal);
      if (
        !(cause instanceof ArtifactEntryContentUnavailable) &&
        !(cause instanceof DirectoryArtifactEntryAccessDenied) &&
        !(
          cause instanceof ArtifactReaderFailure &&
          (cause.reason === "io" || cause.reason === "unavailable")
        )
      )
        throw cause;
      if (cause.cancellation !== undefined) throw cause;
      explanationFailure = cause;
      occurrence.limitations.push(
        `Signing explanation unavailable: ${cause instanceof ArtifactEntryContentUnavailable ? cause.limitation : cause.message}`,
      );
    }
  }
  if (mismatched && claim !== null && observed !== undefined) {
    if (context.integrity === "fail")
      throw new ArtifactReaderFailure(
        "integrity",
        `Artifact integrity metadata disagrees with content: ${logicalPath}`,
        {
          integrityCheck: "declared-digest",
          ...(explanationFailure === undefined
            ? {}
            : { cause: explanationFailure }),
        },
        artifactIntegrityDetails(
          logicalPath,
          claim,
          observed,
          entry.unpacked,
          signingExplanation,
        ),
      );
    context.pendingContradictions.push({
      occurrence,
      integrity: artifactIntegrityPair(claim, observed),
      entryKind: entry.kind,
      unpacked: entry.unpacked,
      ...(signingExplanation === undefined ? {} : { signingExplanation }),
    });
  }
  return {
    node: createArtifactNode({
      sha256: digest.sha256,
      size: digest.bytes,
      format: classified.contentFormat,
      architecture: classified.contentArchitecture,
      contentState: "embedded",
    }),
    mismatched,
    signingExplanation,
    classification: classified,
  };
};

type SigningExplanationAttempt =
  | {
      readonly status: "explained";
      readonly explanation: SignedAfterPackingExplanation;
    }
  | { readonly status: "unexplained" }
  | { readonly status: "skipped"; readonly limitation: string };

const explainUnpackedPeSignedAfterPacking = async (input: {
  readonly reader: ArtifactReader;
  readonly entry: ArtifactEntry;
  readonly observedBytes: number;
  readonly observedSha256: string;
  readonly declaredSha256: string;
  readonly signal: AbortSignal | undefined;
  readonly context: ScanContext;
}): Promise<SigningExplanationAttempt> => {
  const {
    reader,
    entry,
    observedBytes,
    observedSha256,
    declaredSha256,
    signal,
    context,
  } = input;
  if (!Number.isSafeInteger(observedBytes) || observedBytes <= 0)
    return { status: "unexplained" };
  const remainingAcquisition =
    context.acquisitionLimits === undefined
      ? undefined
      : context.acquisitionLimits.maximumBytes - context.bytesRead;
  const budget = Math.min(
    MAX_SIGNED_AFTER_PACKING_PE_BYTES,
    remainingAcquisition ?? MAX_SIGNED_AFTER_PACKING_PE_BYTES,
  );
  if (observedBytes > budget)
    return {
      status: "skipped",
      limitation: signedAfterPackingBudgetLimitation(observedBytes, budget),
    };
  const stream = await reader.open(entry, signal);
  const chunks: Buffer[] = [];
  const hash = createHash("sha256");
  let total = 0;
  for await (const raw of stream) {
    abortIfNeeded(signal);
    const chunk = streamChunkToBuffer(raw);
    if (
      context.acquisitionLimits !== undefined &&
      chunk.length > context.acquisitionLimits.maximumBytes - context.bytesRead
    )
      return {
        status: "skipped",
        limitation: signedAfterPackingBudgetLimitation(
          observedBytes,
          context.acquisitionLimits.maximumBytes,
        ),
      };
    total += chunk.length;
    if (total > observedBytes) return { status: "unexplained" };
    if (context.acquisitionLimits !== undefined)
      context.bytesRead += chunk.length;
    hash.update(chunk);
    chunks.push(chunk);
  }
  if (total !== observedBytes || hash.digest("hex") !== observedSha256)
    return { status: "unexplained" };
  const explanation = explainPeSignedAfterPacking(
    Buffer.concat(chunks, total),
    declaredSha256,
  );
  return explanation === null
    ? { status: "unexplained" }
    : { status: "explained", explanation };
};

const isExpandableAsar = (entry: ArtifactEntry, logicalPath: string): boolean =>
  entry.kind === "file" &&
  logicalPath.toLowerCase().endsWith(".asar") &&
  isAbsolute(entry.adapterKey);
