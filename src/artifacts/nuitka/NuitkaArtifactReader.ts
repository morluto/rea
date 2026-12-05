/** Nuitka artifact reader inventory.
 *
 * The load phase re-reads the admitted payload range and resolves the
 * complete KAX/KAY member stream with `parseKaxKayStream` (CRC evidence
 * grading); recognition stays bounded and never repeats it. Members map to
 * file/symlink occurrences plus derived directory occurrences (KAX/KAY
 * carries no directory records), the root metadata follows the owned
 * `nuitka` schema, and a stream that cannot fully parse fails typed
 * instead of publishing a partial inventory. Every budget of the
 * `artifact_limits.nuitka` group is enforced at its effect
 * point with a structured `reader_limit` recovery; callers always pass
 * resolved limits, so there are no reader-local defaults.
 */
import type { Readable } from "node:stream";
import type { FileHandle } from "node:fs/promises";

import {
  abortIfNeeded,
  artifactFixedLimitFailure,
  artifactFormatFailure,
  artifactReadCancelledBy,
  assertProducedEntry,
  artifactReaderLimitFailure,
  ArtifactFileSource,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  malformedArtifact,
  truncatedArtifact,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOptions,
} from "../../resources/index.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { invariantViolation } from "../../domain/internalInvariant.js";
import {
  NUITKA_EXPANDED_BYTES_LIMIT_NAME,
  NUITKA_MEMBER_BYTES_LIMIT_NAME,
  NUITKA_MEMBER_COUNT_LIMIT_NAME,
  parseKaxKayStream,
} from "../../domain/nuitka/NuitkaKaxKayStreamParser.js";
import { nuitkaStoredCrc32 } from "../../domain/nuitka/NuitkaWireFormat.js";
import type { NuitkaStreamMember } from "../../domain/nuitka/NuitkaKaxKayStreamParser.js";
import type { NuitkaTocEntryFacts } from "../../domain/nuitka/NuitkaTocParser.js";
import type { NuitkaLocatedStructure } from "../../domain/nuitka/NuitkaStructureProbe.js";
import { observedSymlinkTarget } from "../../domain/symlinkTarget.js";
import { Budget } from "../../domain/budget.js";
import type { NuitkaReaderLimits } from "../../domain/artifactReaderLimits.js";
import type { ArtifactIntegrityPolicyName } from "../../domain/artifactIntegrityPolicy.js";
import type { NuitkaPartialObservation } from "../../domain/nuitka/nuitkaPartialObservation.js";
import {
  artifactContainerIntegrityDetails,
  type ArtifactContainerIntegrityPair,
} from "../../domain/artifactIntegrity.js";
import {
  nuitkaEntryMetadataSchema,
  nuitkaMetadataSchema,
  type NuitkaConstantsBlobFacts,
  type NuitkaEntryMetadata,
  type NuitkaInventoryDraft,
  type NuitkaInventoryModuleDraft,
  type NuitkaMetadata,
} from "../../domain/nuitka/nuitkaFacts.js";
import {
  decodeNuitkaConstantsBlob,
  type NuitkaModuleDecodeResult,
} from "../../domain/nuitka/NuitkaModuleDecoder.js";
import { locateNuitkaConstantsBlob } from "./NuitkaConstantsBlobLocator.js";
import type { NuitkaLocatedConstantsBlob } from "./NuitkaConstantsBlobProbe.js";
import type { NuitkaAdmission } from "./NuitkaAdmission.js";
import {
  inflateKayGlobalFrame,
  nuitkaKaxMemberStream,
  nuitkaKayGlobalMemberStream,
  nuitkaPerFileFrameMemberStream,
  readKayGlobalFrame,
} from "./NuitkaMemberStream.js";
import { nuitkaMetadataOnlyMetadata } from "./NuitkaStandaloneAnnotation.js";
import {
  deriveParentDirectories,
  safeNuitkaLogicalPath,
  splitNuitkaPath,
} from "./NuitkaMemberPath.js";

const DERIVED_DIRECTORY_LIMITATION =
  "This directory occurrence was derived from member logical paths; the payload declares no directory records.";

const WINDOWS_FLAGS_LIMITATION =
  "The Windows payload layout carries no flags byte; executable and symlink facts are undeclared and never inferred from names.";

const ZERO_CRC_LIMITATION =
  "The member declares a CRC32 field value of 0; the producer never stores that value (crc32 or 1), so no checksum is declared.";

const CRC32_HEX_DIGITS = 8;

/** CRC32 verification outcome for one member opened through `open()`. */
export interface NuitkaMemberCheck {
  readonly entryIndex: number;
  readonly path: string;
  readonly status: "matched" | "not-declared" | "mismatched";
  readonly declaredCrc32: number | null;
  readonly actualCrc32: number | null;
}

/**
 * Reader-side CRC32 policy for one opened member: records the
 * outcome before a mismatch fails the stream typed under `fail`, so
 * `nuitkaChecks()` keeps the declared/actual facts even when the open
 * rejects; `record-and-continue` records and keeps the bytes flowing.
 */
export const nuitkaMemberCrcVerifier = (
  declaredCrc32: number,
  entryIndex: number,
  path: string,
  record: (check: NuitkaMemberCheck) => void,
  integrityPolicy: ArtifactIntegrityPolicyName = "fail",
): ((actualCrc32: number) => void) => {
  const hex = (value: number): string =>
    `0x${value.toString(16).padStart(CRC32_HEX_DIGITS, "0")}`;
  return (actualCrc32: number): void => {
    // The producer stores `crc32 or 1`: an empty member computes 0 and is
    // stored as 1. The observed pair keeps the raw computed value.
    if (nuitkaStoredCrc32(actualCrc32) === declaredCrc32) {
      record({
        entryIndex,
        path,
        status: "matched",
        declaredCrc32,
        actualCrc32,
      });
      return;
    }
    record({
      entryIndex,
      path,
      status: "mismatched",
      declaredCrc32,
      actualCrc32,
    });
    if (integrityPolicy === "record-and-continue") return;
    throw new ArtifactReaderFailure(
      "integrity",
      `The Nuitka member ${path} declares CRC32 ${hex(declaredCrc32)} but its content computes ${hex(actualCrc32)}`,
      { integrityCheck: "declared-digest" },
      artifactContainerIntegrityDetails(path, {
        algorithm: "nuitka-crc32",
        declared_crc32: declaredCrc32.toString(16).padStart(8, "0"),
        observed_crc32: actualCrc32.toString(16).padStart(8, "0"),
      } satisfies ArtifactContainerIntegrityPair),
    );
  };
};

const KAX_KAY_MAGIC_LENGTH = 3;
const PAYLOAD_LENGTH_TRAILER_SIZE = 8;

interface LoadedMember {
  readonly member: NuitkaStreamMember;
  readonly payloadOffset: number;
  readonly payloadLength: number;
  readonly trailerStripped: boolean;
  /** The TOC slice this member belongs to: a fat container addresses each
   * body through the structure of the slice that declares it. */
  readonly toc?: Extract<NuitkaLocatedStructure, { layout: "toc" }>;
}

interface LoadedInventory {
  readonly entries: readonly ArtifactEntry[];
  /** The same entries indexed by adapter key, so `open()` is a lookup
   * rather than a scan of the inventory. */
  readonly entryByKey: ReadonlyMap<string, ArtifactEntry>;
  readonly coverage: ArtifactReaderTraversal;
  readonly metadata: NuitkaMetadata;
  readonly structure: NuitkaAdmission["structure"];
  /** Stream member lookup by entry adapter key; keys stay unique across fat
   * slices because every slice prefixes its entries. */
  readonly members: ReadonlyMap<string, LoadedMember>;
  readonly trailerStripped: boolean;
}

const indexEntries = (
  entries: readonly ArtifactEntry[],
): ReadonlyMap<string, ArtifactEntry> =>
  new Map(entries.map((entry) => [entry.adapterKey, entry] as const));

const contentOrigin = (
  magic: "KAX" | "KAY",
  archiveMode: "none" | "single-stream" | "per-file-zstd",
): NuitkaEntryMetadata["content_origin"] => {
  if (magic === "KAX") return "kax-stream";
  return archiveMode === "per-file-zstd" ? "kay-per-file" : "kay-stream";
};

/** Target bytes for the shared symlink field. The wire spelling is
 * NUL-terminated and stays complete in the entry metadata's
 * `link_target_hex`; the shared field carries the target bytes only, so the
 * same link compares equal across readers. */
const symlinkTargetBytes = (text: string, wireHex: string | null): Buffer => {
  if (wireHex === null) return Buffer.from(text, "utf8");
  const wire = Buffer.from(wireHex, "hex");
  return wire.length > 0 && wire[wire.length - 1] === 0
    ? wire.subarray(0, wire.length - 1)
    : wire;
};

const entryMetadata = (
  member: NuitkaStreamMember,
  dialect: "posix" | "windows",
  origin: NuitkaEntryMetadata["content_origin"],
  linkTargetHex: string | null = null,
): NuitkaEntryMetadata => ({
  kind: "nuitka-entry",
  entry_index: member.entryIndex,
  source_name: member.sourceName,
  source_name_hex: member.sourceNameHex,
  encoding: dialect === "posix" ? "utf-8" : "windows-utf16le",
  flags: member.flags,
  executable: member.executable,
  symlink: member.symlink,
  link_target: member.linkTarget,
  link_target_hex: linkTargetHex,
  checksum_declared: member.checksumDeclared,
  crc32: member.crc32,
  compressed_size: member.compressedSize,
  content_origin: origin,
  relative_offset: member.contentOffset,
});

/**
 * TOC layout facts projected into the stream-member shape the entry builder
 * consumes. Content offsets are normalized to body-relative
 * coordinates (`relative_offset` is relative to the body). A TOC
 * CRC field value of 0 means "not declared"; body compression
 * never yields a per-member compressed size.
 */
const tocMemberView = (
  entry: NuitkaTocEntryFacts,
  bodyOffset: number,
): NuitkaStreamMember => ({
  entryIndex: entry.index,
  flags: entry.flags,
  executable: entry.executable,
  symlink: entry.symlink,
  linkTarget: entry.linkTarget,
  linkTargetHex: entry.linkTargetHex,
  checksumDeclared: entry.crc32 !== null && entry.crc32 !== 0,
  crc32: entry.crc32,
  crcStatus:
    entry.crc32 === null
      ? "absent"
      : entry.crc32 === 0
        ? "not-declared"
        : "declared",
  declaredSize: entry.declaredSize,
  sourceName: entry.sourceName,
  sourceNameHex: entry.sourceNameHex,
  compressedSize: null,
  contentOffset:
    entry.contentOffset === null ? null : entry.contentOffset - bodyOffset,
});

const evidenceSource = (
  carrier: Extract<
    NuitkaLocatedStructure,
    { layout: "kax-kay-stream" | "toc" }
  >["carrier"],
): NuitkaMetadata["evidence_source"] => {
  switch (carrier) {
    case "pe-resource":
      return "pe-resource";
    case "pe-section":
      return "pe-section";
    case "elf-section":
    case "macho-section":
      return "named-section";
    default:
      return "carrier-layout";
  }
};

const MODULE_LISTING_STATUS: Record<
  NuitkaModuleDecodeResult["moduleListing"],
  NuitkaInventoryDraft["module_listing"]["status"]
> = { decoded: "complete", unknown: "unknown" };

const moduleKindUnknowns = (moduleCount: number): readonly string[] =>
  moduleCount === 0
    ? []
    : [
        "Module kind stays unknown: no flags, entry, or runtime-dependency evidence is validated for any module.",
      ];

const draftFromMetadata = (
  metadata: NuitkaMetadata,
  facts: {
    readonly limitations: readonly string[];
    readonly unknowns: readonly string[];
  },
): NuitkaInventoryDraft => ({
  layout_family: metadata.layout_family,
  carrier: metadata.carrier,
  compile_mode: metadata.compile_mode,
  nuitka_version: metadata.nuitka_version,
  python_version: metadata.python_version,
  entry_module: metadata.entry_module,
  payload:
    metadata.payload_size === null
      ? null
      : {
          size: metadata.payload_size,
          archive_mode: metadata.payload_archive_mode,
          checksum_layout: metadata.payload_checksum_layout,
        },
  constants_blob: null,
  modules: [],
  constants: [],
  unattributed_constant_blobs: [],
  // No blob was identified, so neither fact has a note of its own: the
  // notes qualify the blob search and are published once, at the top level.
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
  limitations: [...facts.limitations],
  unknowns: [...facts.unknowns],
});

const draftFromDecode = (
  metadata: NuitkaMetadata,
  location: NuitkaLocatedConstantsBlob,
  decode: NuitkaModuleDecodeResult,
  extraLimitations: readonly string[],
): NuitkaInventoryDraft => {
  const blobCarrier: NuitkaConstantsBlobFacts["carrier"] =
    location.source === "pe-resource-3"
      ? "pe-rt-rcdata-3"
      : "headerless-incbin";
  // Module names are the DataComposer chunk names themselves — never file
  // names: a blob carries no module table, so a named chunk is a module
  // whatever the name.
  const chunkByName = new Map(
    decode.chunks
      .filter((chunk) => chunk.kind === "constants")
      .map((chunk) => [chunk.name, chunk]),
  );
  const constantBlobOf = (
    moduleName: string,
  ): NuitkaConstantsBlobFacts | null => {
    const chunk = chunkByName.get(moduleName);
    if (chunk === undefined) return null;
    return {
      carrier: blobCarrier,
      // The decoder reports chunk offsets relative to the blob; the public
      // facts carry absolute file positions, as the root blob does.
      offset: location.blobOffset + chunk.offset,
      size: chunk.size,
      crc32: location.declaredCrc32,
      crc_status: decode.crcStatus,
      protection: decode.protection,
      chunk_count: 1,
      chunk_name: chunk.name,
      bytecode_chunk: null,
      limitations: [],
    };
  };
  const modules: NuitkaInventoryModuleDraft[] = decode.modules.map(
    (name, record_index) => ({
      record_index,
      module_name: name,
      source_filename: null,
      architecture: null,
      module_kind: "unknown",
      constant_blob: constantBlobOf(name),
      protection: decode.protection,
      evidence_source: "constants-chunk",
      limitations: [],
    }),
  );
  // Every note has one owner: the sub-objects carry only the notes about
  // their own fact, and the top level is their ordered union. Repeating the
  // whole list in each sub-object multiplied the inventory text fourfold.
  const grouped = new Set([
    ...decode.listingLimitations,
    ...decode.decodingLimitations,
  ]);
  const blobLimitations = [
    ...extraLimitations,
    ...decode.limitations.filter((note) => !grouped.has(note)),
  ];
  const listingLimitations = [...decode.listingLimitations];
  const decodingLimitations = [...decode.decodingLimitations];
  const limitationText = [...extraLimitations, ...decode.limitations];
  const counts = {
    decoded: decode.constants.filter((c) => c.decoded === "complete").length,
    partial: decode.constants.filter((c) => c.decoded === "partial").length,
    undecoded: decode.constants.filter((c) => c.decoded === "undecoded").length,
  };
  const decodingStatus: NuitkaInventoryDraft["constant_decoding"]["status"] =
    decode.moduleListing === "unknown"
      ? "undecoded"
      : // A chunk that stopped early may publish no partial row of its own,
        // so the chunk-level flag decides as much as the published rows do.
        decode.constantsPartial || counts.partial + counts.undecoded > 0
        ? "partial"
        : "complete";
  return {
    layout_family: metadata.layout_family,
    carrier: metadata.carrier,
    compile_mode: metadata.compile_mode,
    nuitka_version: metadata.nuitka_version,
    python_version: metadata.python_version,
    entry_module: metadata.entry_module,
    payload:
      metadata.payload_size === null
        ? null
        : {
            size: metadata.payload_size,
            archive_mode: metadata.payload_archive_mode,
            checksum_layout: metadata.payload_checksum_layout,
          },
    constants_blob: {
      carrier: blobCarrier,
      offset: location.blobOffset,
      size: location.blobEnd - location.blobOffset,
      crc32: location.declaredCrc32,
      crc_status: decode.crcStatus,
      protection: decode.protection,
      chunk_count: decode.chunkCount,
      chunk_name: decode.chunks[0]?.name ?? (location.firstChunkName || null),
      bytecode_chunk:
        decode.bytecodeChunk === null
          ? null
          : {
              present: decode.bytecodeChunk.exists,
              size: decode.bytecodeChunk.size,
              code_object_count: decode.bytecodeChunk.codeObjectCount,
            },
      limitations: blobLimitations,
    },
    modules,
    constants: decode.constants.map((fact) => ({
      module_name: fact.moduleRef,
      index: fact.index,
      decoded: fact.decoded,
      source_offset: fact.sourceOffset,
      value: fact.value,
      repeats_previous: fact.repeatsPrevious,
      limitations: [],
    })),
    unattributed_constant_blobs: [],
    module_listing: {
      status: MODULE_LISTING_STATUS[decode.moduleListing],
      examined_count: modules.length,
      limitations: listingLimitations,
    },
    constant_decoding: {
      status: decodingStatus,
      decoded_count: counts.decoded,
      partial_count: counts.partial,
      undecoded_count: counts.undecoded,
      limitations: decodingLimitations,
    },
    limitations: limitationText,
    unknowns: [...moduleKindUnknowns(modules.length)],
  };
};

export class NuitkaArtifactReader implements ArtifactReader {
  readonly format = "nuitka" as const;
  readonly #source: ArtifactFileSource;
  readonly #admission: NuitkaAdmission;
  readonly #limits: NuitkaReaderLimits;
  readonly #memberBytesLimit: number;
  readonly #expandedBudget: Budget;
  readonly #integrityPolicy: ArtifactIntegrityPolicyName;
  readonly #scope = new ArtifactResourceScope();
  readonly #lifecycle = new AbortController();
  constructor(
    path: string,
    admission: NuitkaAdmission,
    limits: NuitkaReaderLimits,
    integrityPolicy: ArtifactIntegrityPolicyName = "fail",
  ) {
    this.#admission = admission;
    this.#limits = limits;
    this.#memberBytesLimit = limits.member_bytes;
    this.#integrityPolicy = integrityPolicy;
    // Recognition (KAY global prefix / per-file first frame) decompression
    // is charged before any inventory work so the budget covers the whole
    // reader lifecycle (expanded_bytes spans zstd work).
    this.#expandedBudget = new Budget(limits.expanded_bytes);
    this.#expandedBudget.charge(admission.structure.expandedBytesUsed, () =>
      this.#expandedLimitFailure(),
    );
    this.#source = new ArtifactFileSource(path, "Nuitka", admission.source);
  }

  #expandedLimitFailure = (): ArtifactReaderFailure =>
    artifactReaderLimitFailure(
      "artifact_limits.nuitka.expanded_bytes",
      this.#limits.expanded_bytes,
      "bytes",
      undefined,
      "capacity",
    );

  /** Charged for every decompressed byte across recognition, load and all
   * opens of this reader (skipped members included). */
  #chargeExpanded = (bytes: number): void => {
    this.#expandedBudget.charge(bytes, this.#expandedLimitFailure);
  };

  /** Inflate a retained frame under the remaining expanded allowance. The
   * parser's fixed-ceiling report is a parser limit; callers need the public
   * adjustable `artifact_limits.nuitka.expanded_bytes` refusal instead. */
  #inflateFrameWithinBudget = (frame: Buffer): Buffer => {
    const remaining = this.#expandedBudget.remaining;
    if (remaining <= 0) throw this.#expandedLimitFailure();
    try {
      return inflateKayGlobalFrame(frame, remaining);
    } catch (cause) {
      // `NuitkaMemberStream.inflateKayGlobalFrame` reports its cap as a
      // fixed parser allowance; our cap is the adjustable reader budget.
      if (cause instanceof ArtifactReaderFailure && cause.reason === "limit")
        throw this.#expandedLimitFailure();
      if (
        cause instanceof ParseFailureError &&
        cause.failure.kind === "limit" &&
        cause.failure.limit.name === NUITKA_EXPANDED_BYTES_LIMIT_NAME
      )
        throw this.#expandedLimitFailure();
      throw cause;
    }
  };
  #loaded:
    | {
        readonly signal: AbortSignal | undefined;
        readonly promise: Promise<LoadedInventory>;
      }
    | undefined;
  readonly #checks = new Map<string, NuitkaMemberCheck>();
  /** KAY global (and compressed TOC body) frames inflated once per reader,
   * keyed by frame position; each value is the retained plaintext. */
  readonly #kayGlobalFrames = new Map<string, Promise<Buffer>>();
  /** Representation bytes the member paths retained under
   * `representation_bytes`; one reader-wide counter keeps the constants and
   * every fat slice inside the same allowance. */
  #retainedRepresentationBytes = 0; // not-an-allowance: aggregate tally checked by #admitProjectionPath
  /** Final logical path nodes retained by every projected slice. */
  readonly #projectionNodes = new Set<string>();
  #metadata: NuitkaMetadata | undefined;
  #closed = false;

  /**
   * The retained plaintext of one zstd frame. zstd cannot seek, so the frame
   * is read and inflated in full the first time a member needs it and then
   * kept: every further open slices this buffer instead of replaying the
   * frame prefix up to its member, which charged (and decompressed) the
   * whole prefix again for every member. The retained plaintext is charged
   * to `expanded_bytes` once, when it comes into existence.
   */
  #kayGlobalPlain = (
    handle: FileHandle,
    frameAt: number,
    frameLength: number,
    active: AbortSignal,
  ): Promise<Buffer> => {
    const key = `${frameAt}:${frameLength}`;
    let inflating = this.#kayGlobalFrames.get(key);
    if (inflating === undefined) {
      inflating = readKayGlobalFrame(handle, frameAt, frameLength, active)
        // The remaining allowance binds the inflate itself, before its
        // output exists; the charge below records the output that fit.
        .then((frame) => this.#inflateFrameWithinBudget(frame))
        .then((plain) => {
          this.#chargeExpanded(plain.length);
          return plain;
        });
      this.#kayGlobalFrames.set(key, inflating);
      // A cancelled inflation says nothing about the frame: drop it so a
      // later open under a fresh signal inflates again instead of
      // inheriting the old cancellation.
      void inflating.catch((cause: unknown) => {
        if (
          cause instanceof ArtifactReaderFailure &&
          cause.reason === "cancelled"
        )
          this.#kayGlobalFrames.delete(key);
      });
    }
    return inflating;
  };

  formatMetadata(): NuitkaMetadata | undefined {
    return this.#metadata === undefined ? undefined : { ...this.#metadata };
  }

  /**
   * Root module/constant facts before inventory aggregation. Reads
   * the carrier image bounded by `metadata_read_bytes`, locates the
   * constants blob, and decodes it; a budget-truncated image stays
   * fail-closed unknown instead of reporting a false blob absence. A
   * payload carrier owns no module constants: a blob stored inside an
   * admitted payload belongs to the member that stores it. The
   * scan owns subject/owner occurrence IDs and `module_ref` assignment,
   * so no occurrence identities appear here.
   */
  async nuitkaInventoryDraft(
    signal?: AbortSignal,
  ): Promise<NuitkaInventoryDraft | undefined> {
    const active = this.#signal(signal);
    const metadata = (await this.#load(active)).metadata;
    const budget = this.#limits.metadata_read_bytes;
    const { handle, initial } = await this.#source.read(active);
    const readBytes = Math.min(initial.size, budget);
    const image = Buffer.alloc(readBytes);
    let filled = 0;
    while (filled < image.length) {
      abortIfNeeded(active);
      const read = await handle.read(
        image,
        filled,
        image.length - filled,
        filled,
      );
      // The image never exceeds the measured file size, so an early end means
      // the carrier changed under the read rather than a truncated structure.
      if (read.bytesRead === 0)
        throw new ArtifactReaderFailure(
          "integrity",
          `The carrier image ended after ${filled} of ${image.length} expected bytes during constants blob examination`,
          { integrityCheck: "read-coverage" },
        );
      filled += read.bytesRead;
    }
    const truncatedLimitation =
      initial.size > budget
        ? [
            `The carrier image exceeds artifact_limits.nuitka.metadata_read_bytes (${budget} of ${initial.size} bytes examined); constants blob presence stays unknown and was not scanned.`,
          ]
        : [];
    const structures = [
      this.#admission.structure,
      ...(this.#admission.slices ?? []),
    ];
    // Compressed payload ranges (KAY, zstd TOC body) can carry no readable
    // anchor: when every admitted structure is one, the whole-image scan is
    // work that cannot find a root-owned blob.
    const compressedPayload = (structure: NuitkaLocatedStructure): boolean =>
      structure.layout === "toc"
        ? structure.compression === "zstd"
        : structure.layout === "kax-kay-stream" &&
          structure.archiveMode !== "none";
    const allCompressed =
      structures.length > 0 && structures.every(compressedPayload);
    const location = allCompressed
      ? ({ kind: "absent" } as const)
      : truncatedLimitation.length > 0
        ? ({ kind: "unknown", limitations: [] } as const)
        : await locateNuitkaConstantsBlob(image, {
            metadataReadBytes: budget,
          });
    // A located blob still carries how its boundary was fixed (bytes that
    // follow the last chunk record), so consumers never read the carve as
    // more certain than it is.
    const limitations = [
      ...truncatedLimitation,
      ...("limitations" in location ? location.limitations : []),
    ];
    const unidentifiable =
      "The constants blob is not identifiable from the examined carrier bytes; module and constant facts stay unknown.";
    if (location.kind !== "located")
      return draftFromMetadata(metadata, {
        limitations: [...limitations, unidentifiable],
        unknowns: [unidentifiable],
      });
    // A KAX onefile member can be a compiled binary whose own constants
    // blob sits inside the payload range: that blob belongs to the member
    // occurrence, never to the root that carries the payload.
    const insidePayload = structures.some(
      (structure) =>
        structure.layout !== "metadata-only" &&
        location.blobOffset >= structure.payloadOffset &&
        location.blobEnd <= structure.payloadOffset + structure.payloadLength,
    );
    if (insidePayload) {
      const memberOwned =
        "The constants blob located inside the admitted payload belongs to the payload member that stores it, not to the root; root module and constant facts stay unknown.";
      // The blob is not published as the root's, so its own boundary notes
      // (trailing bytes, CRC state) would only describe facts the root
      // does not claim.
      return draftFromMetadata(metadata, {
        limitations: [...truncatedLimitation, memberOwned],
        unknowns: [memberOwned],
      });
    }

    const decode = await this.#decodeLocated(image, location);
    return draftFromDecode(metadata, location, decode, limitations);
  }

  /**
   * Decodes the blob the carrier holds at `location`. A stop where
   * `module_count`, `constant_count`, `constant_value_bytes` or
   * `representation_bytes` binds is this reader's structured limit, never a
   * partial inventory. The constants share `representation_bytes` with the
   * member paths already retained. An integer beyond the fixed digit ceiling
   * is a release-fixed refusal: no setting raises it, because the decimal
   * conversion behind the representation grows with the square of the digit
   * count.
   */
  async #decodeLocated(
    image: Buffer,
    location: NuitkaLocatedConstantsBlob,
  ): Promise<NuitkaModuleDecodeResult> {
    const decode = await decodeNuitkaConstantsBlob(
      image.subarray(location.blobOffset, location.blobEnd),
      {
        ...(location.declaredCrc32 === null
          ? {}
          : { declaredCrc32: location.declaredCrc32 }),
        ...(location.declaredSize === null
          ? {}
          : { declaredSize: location.declaredSize }),
        protection: location.protection,
        limits: this.#limits,
        retainedRepresentationBytes: this.#retainedRepresentationBytes,
      },
    );
    if (decode.limit !== null)
      throw artifactReaderLimitFailure(
        decode.limit.parameter,
        decode.limit.maximum,
        decode.limit.unit,
        decode.limit.required,
        decode.limit.parameter === "artifact_limits.nuitka.representation_bytes"
          ? "memory"
          : decode.limit.unit === "bytes"
            ? "file-size"
            : "capacity",
      );
    if (decode.ceiling !== null)
      throw artifactFixedLimitFailure(
        {
          name: "The Nuitka constant integer digit ceiling",
          kind: "parser",
          limit: decode.ceiling.limit,
          unit: decode.ceiling.unit,
        },
        `A constants chunk holds an integer of at least ${decode.ceiling.required} decimal digits, beyond the fixed ceiling of ${decode.ceiling.limit}; its decimal representation is not materialized.`,
        "capacity",
      );
    return decode;
  }

  /**
   * CRC32 check outcomes for members opened through `open()` on this reader,
   * sorted by path. The record-and-continue result channel
   * consumes these.
   */
  nuitkaChecks(): readonly NuitkaMemberCheck[] {
    return [...this.#checks.values()].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
  }

  /** The check outcome recorded for one member path, without materializing
   * the sorted whole: the extraction loop asks once per member. */
  nuitkaCheck(path: string): NuitkaMemberCheck | undefined {
    return this.#checks.get(path);
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const active = this.#signal(signal);
    await this.#scope.run(async () => {
      await this.#source.bindSelectedPathSha256(expectedSha256, active);
    });
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    const active = this.#signal(signal);
    const loaded = await this.#scope.run(async () => {
      const value = await this.#load(active);
      await this.#source.readSelectedPath();
      return value;
    });
    this.#signal(signal);
    options?.onCoverage?.({
      ...loaded.coverage,
      limitations: [...loaded.coverage.limitations],
    });
    for (const entry of loaded.entries) {
      abortIfNeeded(active);
      yield { ...entry, limitations: [...entry.limitations] };
    }
    this.#signal(signal);
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    const active = this.#signal(signal);
    return this.#scope.run(async () => {
      const loaded = await this.#load(active);
      const stored = loaded.entryByKey.get(entry.adapterKey);
      const storedMember = loaded.members.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        stored,
        `Nuitka entry does not match its owning inventory: ${entry.path}`,
      );
      // A metadata-only structure produces no entries, so an open() can
      // only reach payload structures; reaching one is a reader defect.
      if (loaded.structure.layout === "metadata-only")
        throw invariantViolation(
          `A metadata-only Nuitka structure declares no members to open: ${entry.path}`,
        );
      if (entry.kind !== "file")
        throw new ArtifactReaderFailure(
          "path",
          `The Nuitka entry kind ${entry.kind} cannot be materialized; only regular file members carry content: ${entry.path}`,
        );
      const metadata = entry.formatMetadata as NuitkaEntryMetadata;
      // The entry matched the reader's own inventory above, so a produced
      // file member without its stream record is a reader defect.
      if (storedMember === undefined)
        throw invariantViolation(
          `The Nuitka member owns no stream record in its inventory: ${entry.path}`,
        );
      const member = storedMember.member;
      // Structured member_bytes admission before the stream is built; the
      // member stream keeps its own typed guard as a defensive backstop.
      const declaredSize = entry.declaredSize!;
      if (declaredSize > this.#limits.member_bytes)
        throw artifactReaderLimitFailure(
          "artifact_limits.nuitka.member_bytes",
          this.#limits.member_bytes,
          "bytes",
          declaredSize,
          "file-size",
        );
      // A member without a usable declared CRC value (no field, the
      // unusable stream 0, or the TOC "not declared" 0) reports
      // not-declared without any verification.
      const verifyMemberCrc32 =
        metadata.checksum_declared && metadata.crc32 !== null
          ? nuitkaMemberCrcVerifier(
              metadata.crc32,
              metadata.entry_index,
              entry.path,
              (check) => {
                this.#checks.set(check.path, check);
              },
              this.#integrityPolicy,
            )
          : this.#recordNotDeclared(entry, metadata.entry_index);
      const limits = {
        memberBytesLimit: this.#memberBytesLimit,
        chargeExpanded: this.#chargeExpanded,
        verifyMemberCrc32,
      };
      const { handle } = await this.#source.readSelectedPath(active);
      abortIfNeeded(active);
      const magicAt = storedMember.payloadOffset + KAX_KAY_MAGIC_LENGTH;
      switch (metadata.content_origin) {
        case "kax-stream":
          return nuitkaKaxMemberStream(
            handle,
            magicAt + (member.contentOffset ?? 0),
            entry.declaredSize!,
            active,
            limits,
          );
        case "kay-per-file":
          return nuitkaPerFileFrameMemberStream(
            handle,
            magicAt + (member.contentOffset ?? 0),
            entry.compressedSize!,
            entry.declaredSize!,
            active,
            limits,
          );
        case "kay-stream": {
          const frameLength =
            storedMember.payloadLength -
            (storedMember.trailerStripped ? PAYLOAD_LENGTH_TRAILER_SIZE : 0) -
            KAX_KAY_MAGIC_LENGTH;
          const plain = await this.#kayGlobalPlain(
            handle,
            magicAt,
            frameLength,
            active,
          );
          return nuitkaKayGlobalMemberStream(
            plain,
            member.contentOffset ?? 0,
            entry.declaredSize!,
            active,
            limits,
          );
        }
        case "toc-body": {
          // A fat container addresses each member through its own slice.
          const structure = storedMember.toc ?? loaded.structure;
          if (structure.layout !== "toc")
            throw invariantViolation(
              `A toc-body member was admitted without TOC structure facts: ${entry.path}`,
            );
          const bodyAt = structure.payloadOffset + structure.bodyOffset;
          // An uncompressed body is a plain file range; a compressed body is
          // one zstd frame retained like a KAY global frame.
          if (structure.compression === "none")
            return nuitkaKaxMemberStream(
              handle,
              bodyAt + (metadata.relative_offset ?? 0),
              entry.declaredSize!,
              active,
              limits,
            );
          const plain = await this.#kayGlobalPlain(
            handle,
            bodyAt,
            structure.storedBodySize,
            active,
          );
          return nuitkaKayGlobalMemberStream(
            plain,
            metadata.relative_offset ?? 0,
            entry.declaredSize!,
            active,
            limits,
          );
        }
        default:
          // The owned metadata schema admits only the origins switched above.
          throw invariantViolation(
            `Nuitka entry declares an unknown content origin: ${entry.path}`,
          );
      }
    });
  }

  provenance(): readonly [] {
    return [];
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#lifecycle.abort(
      new ArtifactReaderFailure("unavailable", "Nuitka reader closed"),
    );
    await this.#scope.close();
    // This reader owns its source wrapper: closing it drains the admitted
    // descriptor's scope, so member streams still reading the carrier fail
    // promptly instead of waiting for their next read.
    await this.#source.close();
    this.#loaded = undefined;
    this.#checks.clear();
    this.#kayGlobalFrames.clear();
    this.#metadata = undefined;
  }

  #signal(signal?: AbortSignal): AbortSignal {
    abortIfNeeded(signal);
    if (this.#closed)
      throw new ArtifactReaderFailure("unavailable", "Nuitka reader is closed");
    return signal === undefined
      ? this.#lifecycle.signal
      : AbortSignal.any([signal, this.#lifecycle.signal]);
  }

  #recordNotDeclared = (
    entry: ArtifactEntry,
    entryIndex: number,
  ): ((actualCrc32: number) => void) => {
    this.#checks.set(entry.path, {
      entryIndex,
      path: entry.path,
      status: "not-declared",
      declaredCrc32: null,
      actualCrc32: null,
    });
    // Nothing to verify; the member stream needs no CRC callback.
    return () => undefined;
  };

  async #load(signal?: AbortSignal): Promise<LoadedInventory> {
    for (;;) {
      abortIfNeeded(signal);
      const pending = (this.#loaded ??= {
        signal,
        promise: this.#parseAttempt(signal),
      });
      try {
        const loaded = await pending.promise;
        this.#metadata = loaded.metadata;
        return loaded;
      } catch (cause: unknown) {
        if (artifactReadCancelledBy(cause, pending.signal)) {
          if (this.#loaded === pending) this.#loaded = undefined;
          if (pending.signal !== signal && signal?.aborted !== true) continue;
        }
        throw cause;
      }
    }
  }

  async #parseAttempt(signal?: AbortSignal): Promise<LoadedInventory> {
    // A cancelled attempt may have admitted part of a projection before a
    // retry starts; the reader-wide budgets describe only the retained
    // inventory, never a discarded attempt.
    this.#projectionNodes.clear();
    this.#retainedRepresentationBytes = 0;
    const structure = this.#admission.structure;
    // Structured payload_bytes admission before any payload byte is read.
    if (structure.layout === "metadata-only")
      // A metadata-only module/accelerated target declares no payload and
      // therefore no members; the load phase projects only the root facts
      return this.#projectMetadata(structure);
    if (structure.payloadLength > this.#limits.payload_bytes)
      throw artifactReaderLimitFailure(
        "artifact_limits.nuitka.payload_bytes",
        this.#limits.payload_bytes,
        "bytes",
        structure.payloadLength,
        "file-size",
      );
    // TOC facts (entries, offsets, body accounting) were fully resolved by
    // the recognition admission; the load phase reuses them and never
    // re-parses the same structure (4.1.4).
    if (structure.layout === "toc") return this.#loadToc(structure);
    const admitted = this.#admission.slices;
    const streams =
      admitted === undefined || admitted.length <= 1
        ? [structure]
        : admitted.filter(
            (
              slice,
            ): slice is Extract<
              NuitkaLocatedStructure,
              { layout: "kax-kay-stream" }
            > => slice.layout === "kax-kay-stream",
          );
    for (const stream of streams)
      if (stream.payloadLength > this.#limits.payload_bytes)
        throw artifactReaderLimitFailure(
          "artifact_limits.nuitka.payload_bytes",
          this.#limits.payload_bytes,
          "bytes",
          stream.payloadLength,
          "file-size",
        );
    const parsedStreams: Extract<
      ReturnType<typeof parseKaxKayStream>,
      { status: "parsed" }
    >[] = [];
    let memberTotal = 0;
    // Fat slices share one expanded allowance: each slice receives what the
    // previous slices have not spent, never a fresh copy of the same
    // remaining budget. Charging each successful parse before the next
    // stream starts is what makes the next admission bound match.
    for (const stream of streams) {
      const parsed = await this.#parseStream(stream, signal, {
        memberAllowance: this.#limits.member_count - memberTotal,
        expandedBytesRemaining: this.#expandedBudget.remaining,
      });
      parsedStreams.push(parsed);
      memberTotal += parsed.entries.length;
      this.#chargeExpanded(parsed.decompressedBytes);
    }
    if (memberTotal === 0)
      throw malformedArtifact(
        "nuitka",
        "Nuitka member stream terminates without a single member record",
      );
    // member_count binds where the records come into existence: the parser
    // stops one record past the allowance, so at most one record beyond the
    // budget is ever materialized before this structured failure.
    if (memberTotal > this.#limits.member_count)
      throw artifactReaderLimitFailure(
        "artifact_limits.nuitka.member_count",
        this.#limits.member_count,
        "count",
        memberTotal,
        "capacity",
      );
    // Load-phase decompression (per-file frames, KAY global frames) joins
    // the same expanded_bytes ledger as recognition and content streams;
    // each parsed stream was charged before the next one drew its bound.
    return this.#projectStreams(streams, parsedStreams);
  }

  /** One admitted stream structure: read its payload, parse the member
   * stream, and translate structural failures. Slice prefixes keep fat
   * member records distinct in the reader's CRC check map. */
  async #parseStream(
    structure: Extract<NuitkaLocatedStructure, { layout: "kax-kay-stream" }>,
    signal?: AbortSignal,
    budgets: {
      /** Members this stream may still add under `member_count`. */
      readonly memberAllowance: number;
      /** Expanded bytes the reader still admits for per-file frames. */
      readonly expandedBytesRemaining: number;
    } = {
      memberAllowance: Number.POSITIVE_INFINITY,
      expandedBytesRemaining: Number.MAX_SAFE_INTEGER,
    },
  ): Promise<
    Extract<ReturnType<typeof parseKaxKayStream>, { status: "parsed" }>
  > {
    const prefix =
      structure.sliceName === null ? "" : `slices/${structure.sliceName}/`;
    const { handle } = await this.#source.read(signal);
    abortIfNeeded(signal);
    const payload = Buffer.alloc(structure.payloadLength);
    let filled = 0;
    while (filled < payload.length) {
      abortIfNeeded(signal);
      const read = await handle.read(
        payload,
        filled,
        payload.length - filled,
        structure.payloadOffset + filled,
      );
      if (read.bytesRead === 0)
        throw truncatedArtifact(
          "nuitka",
          `Nuitka payload ended after ${filled} of ${payload.length} declared bytes at offset ${structure.payloadOffset}`,
          {
            offset: structure.payloadOffset,
            availableBytes: filled,
            requiredBytes: payload.length,
          },
        );
      filled += read.bytesRead;
    }
    const parsed = parseKaxKayStream({
      payload,
      dialect: structure.dialect,
      closedCarrier: structure.carrier === "pe-resource",
      carrierLength: structure.payloadLength,
      crcMismatchPolicy: this.#integrityPolicy,
      // One record past the allowance proves member_count is exceeded
      // without reading the rest of an oversized stream.
      maxRecords: budgets.memberAllowance + 1,
      expandedBytesRemaining: budgets.expandedBytesRemaining,
      maxMemberBytes: this.#limits.member_bytes,
    });
    if (parsed.status === "format-error") {
      const { failure } = parsed;
      if (failure.kind === "limit") {
        // A stop under a reader budget is the reader's own structured limit,
        // never a parser allowance; the record count is a lower bound
        // because the walk stopped at the allowance instead of counting on.
        if (failure.limit.name === NUITKA_MEMBER_COUNT_LIMIT_NAME)
          throw artifactReaderLimitFailure(
            "artifact_limits.nuitka.member_count",
            this.#limits.member_count,
            "count",
            parsed.entryIndex === null
              ? undefined
              : budgets.memberAllowance + parsed.entryIndex + 1,
            "capacity",
          );
        if (failure.limit.name === NUITKA_MEMBER_BYTES_LIMIT_NAME)
          throw artifactReaderLimitFailure(
            "artifact_limits.nuitka.member_bytes",
            this.#limits.member_bytes,
            "bytes",
            failure.limit.required,
            "file-size",
          );
        if (failure.limit.name === NUITKA_EXPANDED_BYTES_LIMIT_NAME)
          throw this.#expandedLimitFailure();
      }
      // The partial observation keeps the confirmed prefix explicit instead
      // of letting the failure read as "no members": bounded facts stay
      // typed, coverage stays unknown, and the unchecked range is never
      // reported absent.
      const partialObservation = {
        kind: "nuitka-partial-observation",
        phase: "inventory",
        layout_family: "kax-kay-stream",
        confirmed_range: null,
        parsed_member_count:
          parsed.entryIndex === null ? 0 : parsed.entryIndex + 1,
        member_facts: [],
        completed_member_checks: [],
        mismatches: [],
        stopped_at: {
          entry_index: parsed.entryIndex,
          offset: parsed.offset,
          reason: failure.kind,
        },
        coverage: "unknown",
        limitations: [
          `The Nuitka member stream could not be fully parsed: ${failure.detail}`,
          "Member facts confirmed before the failure are not retained in this observation; only the count, stop point and coverage survive.",
        ],
      } satisfies NuitkaPartialObservation;
      const cause = new ParseFailureError(failure);
      // A named parser allowance stopped the walk; the input is not shown invalid.
      if (failure.kind === "limit")
        throw new ArtifactReaderFailure(
          "limit",
          `Nuitka member stream failed at offset ${parsed.offset}${parsed.entryIndex === null ? "" : ` after entry ${parsed.entryIndex}`}: ${failure.detail}`,
          {
            parserLimit: failure.limit,
            fixedAllowance: {
              name: failure.limit.name,
              kind: "parser" as const,
              limit: failure.limit.maximum,
              unit: "bytes",
            },
            cause,
            partialObservation,
          },
        );
      throw artifactFormatFailure(failure, { cause, partialObservation });
    }
    if (parsed.status === "integrity-error") {
      // The whole-stream reading rejects before any per-member open, so this
      // failure carries the first declared/actual pair for the caller (spec
      // 5.2.3.3: expected and actual values in the integrity error).
      const [first] = parsed.mismatches;
      throw new ArtifactReaderFailure(
        "integrity",
        `The with-CRC32 reading parsed ${parsed.entries.length} members but ${parsed.mismatches.length} declared CRC32 values do not match their content; the reading is never downgraded to no-CRC`,
        { integrityCheck: "declared-digest" },
        first === undefined
          ? undefined
          : artifactContainerIntegrityDetails(`entry ${first.entryIndex}`, {
              algorithm: "nuitka-crc32",
              declared_crc32: first.declaredCrc32.toString(16).padStart(8, "0"),
              observed_crc32: first.actualCrc32.toString(16).padStart(8, "0"),
            }),
      );
    }
    if (parsed.mismatches !== undefined) {
      // Record-and-continue: the stream is structurally sound, so keep every
      // mismatched member as an explicitly untrusted observation; `open()`
      // re-verifies each selected member and overwrites these with the
      // mapped logical paths.
      const sourceNameByIndex = new Map(
        parsed.entries.map((member) => [member.entryIndex, member] as const),
      );
      for (const mismatch of parsed.mismatches) {
        const path = `${prefix}${
          sourceNameByIndex.get(mismatch.entryIndex)?.sourceName ??
          `entry ${mismatch.entryIndex}`
        }`;
        this.#checks.set(path, {
          entryIndex: mismatch.entryIndex,
          path,
          status: "mismatched",
          declaredCrc32: mismatch.declaredCrc32,
          actualCrc32: mismatch.actualCrc32,
        });
      }
    }
    // The load phase already inflated the KAY global frame and charged it
    // once through #chargeExpanded; seed the per-reader frame cache so the
    // first open() reuses this plaintext instead of inflating and charging
    // the same frame a second time. The cache is keyed by frame position,
    // so every slice of a fat image seeds its own frame: seeding only the
    // first one left later slices to inflate (and be charged) again.
    const frame = parsed.kayGlobalFrame;
    if (frame !== undefined) {
      const frameLength =
        structure.payloadLength -
        (parsed.trailerStripped ? PAYLOAD_LENGTH_TRAILER_SIZE : 0) -
        KAX_KAY_MAGIC_LENGTH;
      this.#kayGlobalFrames.set(
        `${String(structure.payloadOffset + KAX_KAY_MAGIC_LENGTH)}:${String(frameLength)}`,
        Promise.resolve(frame.plain),
      );
    }
    return parsed;
  }

  /** One reader-wide path admission: both retained-memory budgets are
   * charged as each final logical path is admitted, across every fat slice,
   * so slices cannot each pass the same allowance independently. */
  #admitProjectionPath(path: string, retainedBytes: number): void {
    this.#retainedRepresentationBytes += retainedBytes;
    if (this.#retainedRepresentationBytes > this.#limits.representation_bytes)
      throw artifactReaderLimitFailure(
        "artifact_limits.nuitka.representation_bytes",
        this.#limits.representation_bytes,
        "bytes",
        this.#retainedRepresentationBytes,
        "memory",
      );
    const segments = path.split("/");
    for (let depth = 1; depth <= segments.length; depth += 1) {
      this.#projectionNodes.add(segments.slice(0, depth).join("/"));
      if (this.#projectionNodes.size > this.#limits.path_nodes)
        throw artifactReaderLimitFailure(
          "artifact_limits.nuitka.path_nodes",
          this.#limits.path_nodes,
          "count",
          this.#projectionNodes.size,
          "memory",
        );
    }
  }

  /** Shared member→entry projection for both layout families: safe path
   * mapping, derived directories, path-node and representation limits. The
   * final path includes the fat-slice prefix, so the reader-wide budgets
   * count exactly what the merged inventory retains. */
  #projectEntries(
    members: readonly NuitkaStreamMember[],
    dialect: "posix" | "windows",
    origin: NuitkaEntryMetadata["content_origin"],
    fileOffsetFor: (member: NuitkaStreamMember) => number | null,
    linkTargetHexFor: (member: NuitkaStreamMember) => string | null = () =>
      null,
    prefixName: string | null = null,
  ): {
    entries: readonly ArtifactEntry[];
    derivedDirectories: readonly string[];
  } {
    const entries: ArtifactEntry[] = [];
    const memberPaths: string[] = [];
    const prefix = prefixName === null ? "" : `slices/${prefixName}/`;
    for (const member of members) {
      const mapped = safeNuitkaLogicalPath(
        member.sourceName,
        dialect,
        member.entryIndex,
      );
      // path_parts admission: too many logical components map
      // to an indexed safe path with a limitation instead of failing whole.
      let path = `${prefix}${mapped.path}`;
      let mappedReason = mapped.reason;
      if (
        splitNuitkaPath(mapped.path, dialect).length > this.#limits.path_parts
      ) {
        path = `${prefix}__nuitka_unsafe__/${member.entryIndex}-${member.sourceNameHex.slice(0, 8)}`;
        mappedReason =
          "path components exceed artifact_limits.nuitka.path_parts";
      }
      const metadata = entryMetadata(
        member,
        dialect,
        origin,
        linkTargetHexFor(member) ?? member.linkTargetHex ?? null,
      );
      const limitations: string[] = [];
      if (mappedReason !== null)
        limitations.push(
          `Member name was mapped to a safe logical path (${mappedReason}); the original spelling stays in the entry metadata.`,
        );
      if (dialect === "windows") limitations.push(WINDOWS_FLAGS_LIMITATION);
      if (member.crcStatus === "not-declared")
        limitations.push(ZERO_CRC_LIMITATION);
      const symlink = member.symlink === true;
      // Retained representation per member: source spelling, its reversible
      // hex form, the final logical path, and a symlink target.
      this.#admitProjectionPath(
        path,
        Buffer.byteLength(member.sourceName) +
          member.sourceNameHex.length +
          Buffer.byteLength(path) +
          (member.linkTarget === null
            ? 0
            : Buffer.byteLength(member.linkTarget)),
      );
      memberPaths.push(path);
      entries.push({
        path,
        sourcePath: member.sourceName,
        kind: symlink ? "symlink" : "file",
        declaredSize: member.declaredSize,
        compressedSize: member.compressedSize,
        executable: member.executable,
        encrypted: false,
        byteOffset: fileOffsetFor(member),
        ...(member.linkTarget === null
          ? {}
          : {
              linkTarget: observedSymlinkTarget(
                symlinkTargetBytes(member.linkTarget, metadata.link_target_hex),
              ),
            }),
        ...(member.compressedSize === null
          ? {}
          : { byteLength: member.compressedSize }),
        // A declared CRC32 is carried as the entry's integrity claim, so the
        // inventory derives `hash_status` (and an integrity contradiction
        // under record-and-continue) from the member's own content.
        declaredIntegrity:
          member.crcStatus === "declared" && member.crc32 !== null
            ? {
                algorithm: "nuitka-crc32",
                digest: member.crc32.toString(16).padStart(8, "0"),
              }
            : null,
        formatMetadata: nuitkaEntryMetadataSchema.parse(metadata),
        unpacked: false,
        limitations,
        adapterKey:
          prefixName === null
            ? `nuitka:${member.entryIndex}`
            : `nuitka:${prefixName}:${member.entryIndex}`,
      });
    }
    const derivedDirectories = deriveParentDirectories(memberPaths);
    for (const directory of derivedDirectories) {
      this.#admitProjectionPath(directory, Buffer.byteLength(directory));
      entries.push({
        path: directory,
        kind: "directory",
        declaredSize: null,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: null,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [DERIVED_DIRECTORY_LIMITATION],
        adapterKey: `nuitka:directory:${directory}`,
      });
    }
    return { entries, derivedDirectories };
  }

  #projectStreams(
    structures: readonly Extract<
      NuitkaLocatedStructure,
      { layout: "kax-kay-stream" }
    >[],
    parsedStreams: readonly Extract<
      ReturnType<typeof parseKaxKayStream>,
      { status: "parsed" }
    >[],
  ): LoadedInventory {
    const names = structures.map(
      (structure, index) =>
        structure.sliceName ??
        (structures.length > 1 ? `slice-${index}` : null),
    );
    const projected = structures.map((structure, index) =>
      this.#projectStream(names[index]!, structure, parsedStreams[index]!),
    );
    if (structures.length === 1) return projected[0]!;
    return {
      ...this.#mergeSliceInventories(projected, names),
      metadata: this.#fatRootMetadataOf(projected[0]!.metadata),
      structure: structures[0]!,
      trailerStripped: parsedStreams[0]!.trailerStripped,
    };
  }

  /** Fat slices stay separate occurrences; each slice's members sit under
   * their own prefix, so no member record is merged across slices. */
  #mergeSliceInventories(
    projected: readonly LoadedInventory[],
    names: readonly (string | null)[],
  ): Pick<LoadedInventory, "entries" | "entryByKey" | "coverage" | "members"> {
    const sliceEntries: ArtifactEntry[] = [];
    const memberEntries: ArtifactEntry[] = [];
    const members = new Map<string, LoadedMember>();
    const limitations: string[] = [];
    for (let index = 0; index < projected.length; index += 1) {
      const name = names[index] ?? `slice-${index}`;
      const slicePath = `slices/${name}`;
      const slice = projected[index]!;
      // The artifact path tree keeps only directories as containers, so a
      // parsed fat slice is a directory carrying the slice payload facts,
      // never a leaf that owns member paths. Its path is retained once for
      // all slices under the reader-wide budgets.
      this.#admitProjectionPath(slicePath, Buffer.byteLength(slicePath));
      sliceEntries.push({
        path: slicePath,
        kind: "directory",
        declaredSize: null,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: null,
        declaredIntegrity: null,
        formatMetadata: slice.metadata,
        unpacked: true,
        limitations: [],
        adapterKey: `nuitka:slice:${name}`,
      });
      for (const entry of slice.entries)
        if (!(entry.kind === "directory" && entry.path === slicePath))
          memberEntries.push(entry);
      for (const [key, value] of slice.members) members.set(key, value);
      limitations.push(...slice.coverage.limitations);
    }
    // Repeated same-kind member paths are real stored files and must stay
    // separate occurrences. Only the derived slice directories are
    // deduplicated across the merged projection.
    const seenDirectories = new Set<string>();
    const merged = [...sliceEntries, ...memberEntries].filter((entry) => {
      if (entry.kind !== "directory") return true;
      if (seenDirectories.has(entry.path)) return false;
      seenDirectories.add(entry.path);
      return true;
    });
    return {
      entries: merged,
      entryByKey: indexEntries(merged),
      coverage: {
        status: "complete",
        limitations: [
          `The fat container exposes ${projected.length} independent Nuitka carriers; each slice is inventoried under its own occurrence.`,
          ...limitations,
        ],
      },
      members,
    };
  }

  /** Root facts for a fat container: the root names the format but does not
   * claim one payload; each slice occurrence carries its own payload facts. */
  #fatRootMetadataOf(projected: NuitkaMetadata): NuitkaMetadata {
    return nuitkaMetadataSchema.parse({
      ...projected,
      payload_offset: null,
      payload_size: null,
      payload_end: null,
      payload_compression: "unknown",
      payload_archive_mode: "unknown",
      payload_checksum_layout: "unknown",
      entry_layout: null,
      toc_offset: null,
      toc_size: null,
      body_offset: null,
      body_size: null,
    });
  }

  /** Member records by entry adapter key; fat slices keep their own stream
   * coordinates, so the payload facts travel with each record. */
  #membersOf(
    entries: readonly ArtifactEntry[],
    members: readonly NuitkaStreamMember[],
    payloadOffset: number,
    payloadLength: number,
    trailerStripped: boolean,
    toc?: Extract<NuitkaLocatedStructure, { layout: "toc" }>,
  ): ReadonlyMap<string, LoadedMember> {
    const lookup = new Map<string, LoadedMember>();
    // One index over the records instead of a scan per entry: member
    // counts reach the member_count budget, where that scan is quadratic.
    const memberByEntryIndex = new Map(
      members.map((member) => [member.entryIndex, member] as const),
    );
    for (const entry of entries) {
      if (entry.kind === "directory" || entry.formatMetadata === undefined)
        continue;
      const metadata = entry.formatMetadata as NuitkaEntryMetadata;
      const member = memberByEntryIndex.get(metadata.entry_index);
      if (member === undefined) continue;
      lookup.set(entry.adapterKey, {
        member,
        payloadOffset,
        payloadLength,
        trailerStripped,
        ...(toc === undefined ? {} : { toc }),
      });
    }
    return lookup;
  }

  #projectStream(
    name: string | null,
    structure: Extract<NuitkaLocatedStructure, { layout: "kax-kay-stream" }>,
    parsed: Extract<ReturnType<typeof parseKaxKayStream>, { status: "parsed" }>,
  ): LoadedInventory {
    const dialect = structure.dialect;
    const origin = contentOrigin(parsed.magic, parsed.archiveMode);
    const magicAt = structure.payloadOffset + KAX_KAY_MAGIC_LENGTH;
    // Only KAX and KAY per-file members have a carrier file offset; the
    // KAY global frame decompresses forward, so content coordinates are
    // decompressed-stream coordinates without a file offset.
    const { entries, derivedDirectories } = this.#projectEntries(
      parsed.entries,
      dialect,
      origin,
      (member) =>
        member.contentOffset === null || parsed.archiveMode === "single-stream"
          ? null
          : magicAt + member.contentOffset,
      undefined,
      name,
    );
    const coverage: ArtifactReaderTraversal = {
      status: "complete",
      limitations: [
        ...structure.carrierLimitations,
        ...(derivedDirectories.length === 0
          ? []
          : [
              `${derivedDirectories.length} directory occurrences were derived from member logical paths; the payload declares no directory records.`,
            ]),
      ],
    };
    const checksumLayout = parsed.checksumLayout;
    const metadata: NuitkaMetadata = {
      kind: "nuitka",
      layout_family: "kax-kay-stream",
      layout_revision: null,
      carrier: structure.carrier,
      carrier_resource_type: structure.carrier === "pe-resource" ? 10 : null,
      carrier_resource_id: structure.resourceId,
      carrier_section: null,
      compile_mode: "onefile",
      nuitka_version: null,
      python_version: null,
      entry_module: null,
      payload_offset: structure.payloadOffset,
      payload_size: structure.payloadLength,
      payload_end: structure.payloadOffset + structure.payloadLength,
      payload_compression: parsed.archiveMode === "none" ? "none" : "zstd",
      payload_archive_mode: parsed.archiveMode,
      payload_checksum_layout: checksumLayout,
      payload_encrypted: false,
      toc_offset: null,
      toc_size: null,
      body_offset: null,
      body_size: null,
      zero_padding_bytes: parsed.zeroPaddingBytes,
      trailing_carrier_bytes: null,
      entry_layout:
        checksumLayout === "with-crc32"
          ? "stream-with-crc32"
          : "stream-without-crc32",
      certificate_table_offset: structure.certificateTableOffset,
      machine: structure.machine,
      evidence_source: evidenceSource(structure.carrier),
    };
    return {
      entries,
      entryByKey: indexEntries(entries),
      coverage,
      metadata: nuitkaMetadataSchema.parse(metadata),
      structure,
      members: this.#membersOf(
        entries,
        parsed.entries,
        structure.payloadOffset,
        structure.payloadLength,
        parsed.trailerStripped,
      ),
      trailerStripped: parsed.trailerStripped,
    };
  }

  /** TOC inventory across the admitted slices: one structure is projected
   * as is; a fat container projects every TOC slice and merges them the way
   * stream slices are merged. */
  #loadToc(
    structure: Extract<NuitkaLocatedStructure, { layout: "toc" }>,
  ): LoadedInventory {
    const admitted = this.#admission.slices;
    const tocs =
      admitted === undefined || admitted.length <= 1
        ? [structure]
        : admitted.filter(
            (
              slice,
            ): slice is Extract<NuitkaLocatedStructure, { layout: "toc" }> =>
              slice.layout === "toc",
          );
    for (const toc of tocs)
      if (toc.payloadLength > this.#limits.payload_bytes)
        throw artifactReaderLimitFailure(
          "artifact_limits.nuitka.payload_bytes",
          this.#limits.payload_bytes,
          "bytes",
          toc.payloadLength,
          "file-size",
        );
    const names = tocs.map(
      (toc, index) =>
        toc.sliceName ?? (tocs.length > 1 ? `slice-${index}` : null),
    );
    // member_count binds for TOC layouts exactly as it does for member
    // streams: the count is checked across every admitted slice before any
    // entry is projected. Recognition already stopped one record past the
    // allowance, so the total is a lower bound.
    const memberTotal = tocs.reduce(
      (total, toc) => total + toc.entries.length,
      0,
    );
    if (memberTotal > this.#limits.member_count)
      throw artifactReaderLimitFailure(
        "artifact_limits.nuitka.member_count",
        this.#limits.member_count,
        "count",
        memberTotal,
        "capacity",
      );
    const projected = tocs.map((toc, index) =>
      this.#projectToc(toc, names[index]!),
    );
    if (projected.length === 1) return projected[0]!;
    // The root keeps the first slice's payload facts, as a thin TOC does.
    return {
      ...this.#mergeSliceInventories(projected, names),
      metadata: projected[0]!.metadata,
      structure,
      trailerStripped: false,
    };
  }

  /** TOC projection: the recognition admission already resolved every entry
   * and the body accounting, so the load phase only maps facts. */
  #projectToc(
    structure: Extract<NuitkaLocatedStructure, { layout: "toc" }>,
    name: string | null,
  ): LoadedInventory {
    const members = structure.entries.map((entry) =>
      tocMemberView(entry, structure.bodyOffset),
    );
    // An uncompressed body member addresses its file range directly; a
    // compressed body is one zstd frame without per-member offsets.
    const bodyAt = structure.payloadOffset + structure.bodyOffset;
    const linkTargetHexByIndex = new Map(
      structure.entries.map(
        (entry) => [entry.index, entry.linkTargetHex] as const,
      ),
    );
    const { entries, derivedDirectories } = this.#projectEntries(
      members,
      "posix",
      "toc-body",
      (member) =>
        member.contentOffset === null || structure.compression === "zstd"
          ? null
          : bodyAt + member.contentOffset,
      (member) => linkTargetHexByIndex.get(member.entryIndex) ?? null,
      name,
    );
    const coverage: ArtifactReaderTraversal = {
      status: "complete",
      limitations: [
        ...structure.carrierLimitations,
        ...(derivedDirectories.length === 0
          ? []
          : [
              `${derivedDirectories.length} directory occurrences were derived from member logical paths; the payload declares no directory records.`,
            ]),
      ],
    };
    const metadata: NuitkaMetadata = {
      kind: "nuitka",
      layout_family: "toc",
      layout_revision: null,
      carrier: structure.carrier,
      carrier_resource_type: structure.carrier === "pe-resource" ? 10 : null,
      carrier_resource_id: structure.resourceId,
      carrier_section: null,
      compile_mode: "onefile",
      nuitka_version: null,
      python_version: null,
      entry_module: null,
      payload_offset: structure.payloadOffset,
      payload_size: structure.payloadLength,
      // Body accounting fixed the payload end exactly during recognition.
      payload_end: structure.payloadOffset + structure.payloadLength,
      payload_compression: structure.compression === "zstd" ? "zstd" : "none",
      payload_archive_mode:
        structure.compression === "zstd" ? "single-stream" : "none",
      payload_checksum_layout:
        structure.entryLayout === "toc-with-crc32"
          ? "with-crc32"
          : "without-crc32",
      payload_encrypted: false,
      toc_offset: structure.tocOffset,
      toc_size: structure.tocSize,
      body_offset: structure.bodyOffset,
      body_size: structure.bodySize,
      zero_padding_bytes: 0,
      trailing_carrier_bytes: null,
      entry_layout: structure.entryLayout,
      certificate_table_offset: structure.certificateTableOffset,
      machine: structure.machine,
      evidence_source: evidenceSource(structure.carrier),
    };
    return {
      entries,
      entryByKey: indexEntries(entries),
      coverage,
      metadata: nuitkaMetadataSchema.parse(metadata),
      structure,
      members: this.#membersOf(
        entries,
        members,
        structure.payloadOffset,
        structure.payloadLength,
        false,
        structure,
      ),
      trailerStripped: false,
    };
  }

  /** Metadata-only module/accelerated projection: the format declares no
   * payload members, so an empty entry list is complete coverage, not
   * absence; the root facts come from the constants-blob recognition only
   * and are spelled once, shared with the member annotators. */
  #projectMetadata(
    structure: Extract<NuitkaLocatedStructure, { layout: "metadata-only" }>,
  ): LoadedInventory {
    const limitation =
      "This metadata-only Nuitka structure carries a verifiable constants blob but declares no payload members; there is nothing to list or extract.";
    return {
      entries: [],
      entryByKey: new Map(),
      coverage: {
        status: "complete",
        limitations: [limitation, ...structure.limitations],
      },
      metadata: nuitkaMetadataOnlyMetadata(structure.compileMode),
      structure,
      members: new Map(),
      trailerStripped: false,
    };
  }
}
