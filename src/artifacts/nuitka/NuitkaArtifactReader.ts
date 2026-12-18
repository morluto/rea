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

export interface NuitkaMemberCheck {
  readonly entryIndex: number;
  readonly path: string;
  readonly status: "matched" | "not-declared" | "mismatched";
  readonly declaredCrc32: number | null;
  readonly actualCrc32: number | null;
}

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
  readonly toc?: Extract<NuitkaLocatedStructure, { layout: "toc" }>;
}

interface LoadedInventory {
  readonly entries: readonly ArtifactEntry[];
  readonly entryByKey: ReadonlyMap<string, ArtifactEntry>;
  readonly coverage: ArtifactReaderTraversal;
  readonly metadata: NuitkaMetadata;
  readonly structure: NuitkaAdmission["structure"];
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
      : decode.constantsPartial || counts.partial + counts.undecoded > 0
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

  #chargeExpanded = (bytes: number): void => {
    this.#expandedBudget.charge(bytes, this.#expandedLimitFailure);
  };

  #inflateFrameWithinBudget = (frame: Buffer): Buffer => {
    const remaining = this.#expandedBudget.remaining;
    if (remaining <= 0) throw this.#expandedLimitFailure();
    try {
      return inflateKayGlobalFrame(frame, remaining);
    } catch (cause) {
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
  readonly #kayGlobalFrames = new Map<string, Promise<Buffer>>();
  #retainedRepresentationBytes = 0; // not-an-allowance: aggregate tally checked by #admitProjectionPath
  readonly #projectionNodes = new Set<string>();
  #metadata: NuitkaMetadata | undefined;
  #closed = false;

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
        .then((frame) => this.#inflateFrameWithinBudget(frame))
        .then((plain) => {
          this.#chargeExpanded(plain.length);
          return plain;
        });
      this.#kayGlobalFrames.set(key, inflating);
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
    const insidePayload = structures.some(
      (structure) =>
        structure.layout !== "metadata-only" &&
        location.blobOffset >= structure.payloadOffset &&
        location.blobEnd <= structure.payloadOffset + structure.payloadLength,
    );
    if (insidePayload) {
      const memberOwned =
        "The constants blob located inside the admitted payload belongs to the payload member that stores it, not to the root; root module and constant facts stay unknown.";
      return draftFromMetadata(metadata, {
        limitations: [...truncatedLimitation, memberOwned],
        unknowns: [memberOwned],
      });
    }

    const decode = await this.#decodeLocated(image, location);
    return draftFromDecode(metadata, location, decode, limitations);
  }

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

  nuitkaChecks(): readonly NuitkaMemberCheck[] {
    return [...this.#checks.values()].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
  }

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
      if (storedMember === undefined)
        throw invariantViolation(
          `The Nuitka member owns no stream record in its inventory: ${entry.path}`,
        );
      const member = storedMember.member;
      const declaredSize = entry.declaredSize!;
      if (declaredSize > this.#limits.member_bytes)
        throw artifactReaderLimitFailure(
          "artifact_limits.nuitka.member_bytes",
          this.#limits.member_bytes,
          "bytes",
          declaredSize,
          "file-size",
        );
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
          const structure = storedMember.toc ?? loaded.structure;
          if (structure.layout !== "toc")
            throw invariantViolation(
              `A toc-body member was admitted without TOC structure facts: ${entry.path}`,
            );
          const bodyAt = structure.payloadOffset + structure.bodyOffset;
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
    this.#projectionNodes.clear();
    this.#retainedRepresentationBytes = 0;
    const structure = this.#admission.structure;
    if (structure.layout === "metadata-only")
      return this.#projectMetadata(structure);
    if (structure.payloadLength > this.#limits.payload_bytes)
      throw artifactReaderLimitFailure(
        "artifact_limits.nuitka.payload_bytes",
        this.#limits.payload_bytes,
        "bytes",
        structure.payloadLength,
        "file-size",
      );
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
    if (memberTotal > this.#limits.member_count)
      throw artifactReaderLimitFailure(
        "artifact_limits.nuitka.member_count",
        this.#limits.member_count,
        "count",
        memberTotal,
        "capacity",
      );
    return this.#projectStreams(streams, parsedStreams);
  }

  async #parseStream(
    structure: Extract<NuitkaLocatedStructure, { layout: "kax-kay-stream" }>,
    signal?: AbortSignal,
    budgets: {
      readonly memberAllowance: number;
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
      maxRecords: budgets.memberAllowance + 1,
      expandedBytesRemaining: budgets.expandedBytesRemaining,
      maxMemberBytes: this.#limits.member_bytes,
    });
    if (parsed.status === "format-error") {
      const { failure } = parsed;
      if (failure.kind === "limit") {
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

  #membersOf(
    entries: readonly ArtifactEntry[],
    members: readonly NuitkaStreamMember[],
    payloadOffset: number,
    payloadLength: number,
    trailerStripped: boolean,
    toc?: Extract<NuitkaLocatedStructure, { layout: "toc" }>,
  ): ReadonlyMap<string, LoadedMember> {
    const lookup = new Map<string, LoadedMember>();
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
    return {
      ...this.#mergeSliceInventories(projected, names),
      metadata: projected[0]!.metadata,
      structure,
      trailerStripped: false,
    };
  }

  #projectToc(
    structure: Extract<NuitkaLocatedStructure, { layout: "toc" }>,
    name: string | null,
  ): LoadedInventory {
    const members = structure.entries.map((entry) =>
      tocMemberView(entry, structure.bodyOffset),
    );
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
