import { isAborted } from "../domain/analysisErrorCore.js";
import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import {
  DEFAULT_ISO9660_READER_LIMITS,
  type Iso9660ReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { Budget } from "../domain/budget.js";
import type {
  Iso9660EntryMetadata,
  Iso9660Metadata,
} from "../domain/formatMetadata/androidAndSystemMetadata.js";
import type { Result } from "../domain/result.js";
import {
  admitIso9660Extent,
  extentOf,
  ISO9660_DESCRIPTOR_OFFSET,
  ISO9660_LIMITS,
  ISO9660_SECTOR_BYTES,
  iso9660DirectoryIsInterleaved,
  iso9660LimitFailure,
  parseIso9660DirectoryExtent,
  type Iso9660DirectoryLink,
  type Iso9660DirectoryRecord,
  type Iso9660Extent,
  type Iso9660ExtentLayout,
} from "../domain/iso9660/iso9660Structures.js";
import {
  continueIso9660AlternateName,
  groupIso9660Members,
  iso9660MemberIsAssociated,
  iso9660MemberIsHidden,
  iso9660PathSegment,
  type Iso9660ContinuationArea,
  type Iso9660DataLengthDisagreement,
  type Iso9660Member,
} from "../domain/iso9660/iso9660Members.js";
import {
  parseIso9660VolumeDescriptors,
  type Iso9660VolumeDescriptorSet,
} from "../domain/iso9660/iso9660VolumeDescriptors.js";
import {
  captureParseFailure,
  malformedInput,
  unsupportedInput,
  type ParseFailure,
  type ParseFailureError,
  type ParseFailureKind,
} from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactEntryContentUnavailable,
  artifactReaderLimitFailure,
  artifactParseFailure,
  artifactReadCancelledBy,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import { StoredArtifactExpansion } from "./artifactExpansionAdmission.js";
import {
  PaddingByteCounts,
  scanArtifactPadding,
} from "./ArtifactPaddingScan.js";
import {
  createExactArtifactRead,
  readArtifactFileBytes,
} from "./ArtifactFileRange.js";
import {
  decodedArtifactMemberSource,
  type ArtifactMemberLifecycle,
  type DecodedMemberReadState,
} from "./OwnedArtifactStream.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";

type IsoEntry = PositionalArtifactEntry & {
  readonly formatMetadata: Iso9660EntryMetadata;
};

const separatedExtents = new WeakMap<IsoEntry, readonly Iso9660Extent[]>();

interface PendingDirectory {
  readonly record: Pick<
    Iso9660DirectoryRecord,
    | "offset"
    | "extentLocation"
    | "extendedAttributeLength"
    | "dataLength"
    | "fileUnitSize"
    | "interleaveGapSize"
  >;
  readonly parent: Iso9660DirectoryLink;
  readonly path: string;
  readonly sourcePath: string;
  readonly depth: number;
}

interface NamedMember {
  readonly member: Iso9660Member;
  readonly limitation?: string;
}

const continuationLimitation = (
  { block, offset, length }: Iso9660ContinuationArea,
  reason: string,
): string =>
  `ISO 9660 Rock Ridge continuation area at block ${String(block)}, offset ${String(offset)}, length ${String(length)} ${reason}; rock_ridge_name is omitted and any alternate name continued there is unknown.`;

const layoutLimitation = (
  layout: Exclude<Iso9660ExtentLayout, "contiguous">,
): string =>
  layout === "interleaved"
    ? "ISO 9660 interleaved file units are listed but not read; the file's bytes were not established."
    : "ISO 9660 file bytes are assembled from separated extents in directory record order; source_location covers only its first extent.";

const systemAreaLimitations = async (
  read: ReturnType<typeof createExactArtifactRead>,
): Promise<readonly string[]> => {
  const counts = new PaddingByteCounts();
  await scanArtifactPadding({
    ranges: [{ offset: 0, length: ISO9660_DESCRIPTOR_OFFSET, counts }],
    budget: ISO9660_DESCRIPTOR_OFFSET,
    read,
  });
  return counts.firstNonzero === undefined
    ? []
    : [
        `${String(counts.nonzeroBytes)} nonzero byte(s) in the ISO 9660 system area, the first at offset ${String(counts.firstNonzero)}, were not interpreted.`,
      ];
};

/**
 * Read an ISO 9660 image offline: the volume descriptor set and the
 * directory tree, Joliet names when present. Files are served as carrier
 * ranges; nothing is mounted or executed.
 */
export class Iso9660ArtifactReader extends PositionalArtifactReader<
  Iso9660Metadata,
  IsoEntry
> {
  override readonly format = "iso9660" as const;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
    private readonly limits: Iso9660ReaderLimits = DEFAULT_ISO9660_READER_LIMITS,
  ) {
    super(path, "ISO 9660 image", admitted);
  }

  protected override contentRefusal(
    entry: IsoEntry,
  ): ArtifactReaderFailure | undefined {
    const metadata = entry.formatMetadata;
    if (
      metadata?.kind !== "iso9660-entry" ||
      metadata.extent_layout !== "interleaved"
    )
      return super.contentRefusal(entry);
    return new ArtifactEntryContentUnavailable(
      `ISO 9660 file ${entry.path} has ${metadata.extent_layout} extents that this reader does not read`,
      layoutLimitation(metadata.extent_layout),
    );
  }

  protected override entrySource(
    entry: IsoEntry,
    carrier: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    const extents = separatedExtents.get(entry);
    if (extents === undefined) return undefined;
    return decodedArtifactMemberSource(member, (onStateChange) =>
      this.#readExtents(extents, carrier, member, onStateChange),
    );
  }

  async *#readExtents(
    extents: readonly Iso9660Extent[],
    { handle, initial }: StableRegularFileDescriptor,
    { signal, cancellationFailure }: ArtifactMemberLifecycle,
    onStateChange: (state: DecodedMemberReadState) => void,
  ): AsyncIterable<Buffer> {
    for (const extent of extents) {
      const end = extent.dataOffset + extent.dataLength;
      for (let offset = extent.dataOffset; offset < end;) {
        const length = Math.min(64 * 1024, end - offset);
        onStateChange("pending");
        let chunk: Buffer;
        try {
          if (isAborted(signal)) throw cancellationFailure(signal.reason);
          chunk = await readArtifactFileBytes(
            "iso9660",
            handle,
            offset,
            length,
            initial.size,
            signal,
          );
          onStateChange("idle");
        } catch (cause: unknown) {
          onStateChange("failed");
          if (artifactReadCancelledBy(cause, signal))
            throw cancellationFailure(signal.reason);
          throw cause;
        }
        if (isAborted(signal)) throw cancellationFailure(signal.reason);
        offset += chunk.length;
        yield chunk;
      }
    }
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Iso9660Metadata, IsoEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const available = Math.max(0, fileSize - ISO9660_DESCRIPTOR_OFFSET);
    const read = createExactArtifactRead("iso9660", handle, fileSize, signal);
    const descriptorBytes = await read(
      ISO9660_DESCRIPTOR_OFFSET,
      Math.min(
        this.limits.descriptor_count * ISO9660_SECTOR_BYTES,
        available - (available % ISO9660_SECTOR_BYTES),
      ),
    );
    this.assertOpen(signal);
    const volume = unwrap(
      parseIso9660VolumeDescriptors(
        descriptorBytes,
        fileSize,
        this.limits.descriptor_count,
      ),
    );
    const tree = await this.#traverse(read, fileSize, volume, signal);
    const systemArea = await systemAreaLimitations(read);
    return {
      entries: tree.entries,
      formatMetadata: toMetadata(volume, tree),
      coverage: {
        status: systemArea.length > 0 ? "unknown" : volume.treeCoverage,
        limitations: [
          ...volume.limitations,
          ...systemArea,
          ...tree.limitations,
        ],
      },
    };
  }

  async #traverse(
    read: ReturnType<typeof createExactArtifactRead>,
    fileSize: number,
    volume: Iso9660VolumeDescriptorSet,
    signal?: AbortSignal,
  ): Promise<IsoTree> {
    const joliet = volume.nameSource === "joliet";
    const root = volume.treeRoot;
    const tree = new IsoTree(
      root.extentLocation,
      fileSize,
      volume.volumeSpaceSize * ISO9660_SECTOR_BYTES,
      this.limits,
    );
    const continuations = new RockRidgeContinuations(
      read,
      (bytes) => tree.chargeDirectoryBytes(bytes),
      fileSize,
      volume.volumeSpaceSize * ISO9660_SECTOR_BYTES,
    );
    let suspSkip: number | undefined;
    let records = 0;
    const charge = () => {
      if (++records > this.limits.record_count)
        throw iso9660LimitFailure(
          ISO9660_LIMITS.records,
          records,
          this.limits.record_count,
        );
    };
    let steps = 0;
    const stack: PendingDirectory[] = [
      {
        record: root,
        parent: root,
        path: "",
        sourcePath: "",
        depth: 0,
      },
    ];
    while (stack.length > 0) {
      const directory = stack.pop()!;
      const extent = tree.directoryExtent(directory);
      this.assertOpen(signal);
      const bytes = await read(extent.dataOffset, extent.dataLength);
      this.assertOpen(signal);
      const members = groupIso9660Members(
        parseIso9660DirectoryExtent(
          bytes,
          extent.dataOffset,
          charge,
          {
            size: volume.volumeSetSize,
            sequence: volume.volumeSequenceNumber,
          },
          {
            self: directory.record,
            parent: directory.parent,
            parentMayBeSelf: joliet,
          },
        ),
        joliet,
        (section) => tree.admitExtent(section),
        (disagreement, role) =>
          tree.limitations.push(
            dataLengthLimitation(
              disagreement,
              `${role} record in directory ${JSON.stringify(directory.path || "/")}`,
            ),
          ),
        !joliet && directory.depth === 0 ? "primary-root" : suspSkip,
      );
      const used = new Set<string>();
      const children: PendingDirectory[] = [];
      while (true) {
        const next = unwrap(captureParseFailure(() => members.next()));
        if (next.done) {
          suspSkip = next.value;
          break;
        }
        if (++steps % 256 === 0) await setImmediate();
        this.assertOpen(signal);
        if (next.value === undefined) continue;
        const { member, limitation } = await continuations.resolve(next.value);
        this.assertOpen(signal);
        const child = tree.add(member, directory, used, limitation);
        if (child !== undefined) children.push(child);
      }
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    }
    tree.admitExpansion(this.expandedBytes);
    return tree;
  }
}

class RockRidgeContinuations {
  #block: number | undefined;
  #bytes: Buffer | undefined;

  constructor(
    private readonly read: ReturnType<typeof createExactArtifactRead>,
    private readonly charge: (bytes: number) => void,
    private readonly fileEnd: number,
    private readonly volumeEnd: number,
  ) {}

  async resolve(member: Iso9660Member): Promise<NamedMember> {
    let pending = member.rockRidgeContinuation;
    const read = new Set<number>();
    while (pending !== undefined) {
      const area = pending.continuation;
      const start = area.block * ISO9660_SECTOR_BYTES + area.offset;
      const pastEnd = (end: number) =>
        start >= end || start + area.length > end;
      const refusal = area.halvesDisagree
        ? "is stored with little-endian and big-endian copies that disagree"
        : area.offset + area.length > ISO9660_SECTOR_BYTES
          ? "crosses its logical block"
          : pastEnd(this.volumeEnd)
            ? "lies past the end of the volume"
            : pastEnd(this.fileEnd)
              ? "lies past the end of the file"
              : read.has(start)
                ? "repeats an area already read for this record"
                : undefined;
      if (refusal !== undefined)
        return { member, limitation: continuationLimitation(area, refusal) };
      read.add(start);
      this.charge(area.length);
      const block = await this.#blockBytes(area.block);
      const step = continueIso9660AlternateName(
        pending,
        block.subarray(area.offset, area.offset + area.length),
      );
      if (step.kind === "name")
        return { member: { ...member, rockRidgeName: step.name } };
      pending = step.kind === "continued" ? step.pending : undefined;
    }
    return { member };
  }

  async #blockBytes(block: number): Promise<Buffer> {
    if (this.#block !== block || this.#bytes === undefined) {
      const offset = block * ISO9660_SECTOR_BYTES;
      const length = Math.min(ISO9660_SECTOR_BYTES, this.fileEnd - offset);
      this.charge(length);
      this.#bytes = await this.read(offset, length);
      this.#block = block;
    }
    return this.#bytes;
  }
}

class IsoTree {
  readonly entries: IsoEntry[] = [];
  readonly limitations: string[] = [];
  directoryCount = 0;
  fileCount = 0;
  readonly #visited: Set<number>;
  readonly #fileSize: number;
  readonly #volumeBytes: number;
  readonly #limits: Iso9660ReaderLimits;
  readonly #directoryBytes: Budget;
  readonly #pathBytes: Budget;
  readonly #expansion = new StoredArtifactExpansion();

  constructor(
    rootExtent: number,
    fileSize: number,
    volumeBytes: number,
    limits: Iso9660ReaderLimits,
  ) {
    this.#visited = new Set([rootExtent]);
    this.#fileSize = fileSize;
    this.#volumeBytes = volumeBytes;
    this.#limits = limits;
    this.#directoryBytes = new Budget(limits.directory_bytes);
    this.#pathBytes = new Budget(limits.path_bytes);
  }

  admitExpansion(expandedBytes: number | undefined): void {
    this.#expansion.admit(
      Math.min(this.#fileSize, this.#volumeBytes),
      expandedBytes,
    );
  }

  directoryExtent(directory: PendingDirectory): Iso9660Extent {
    const { record } = directory;
    if (iso9660DirectoryIsInterleaved(record))
      throw parseFailure(
        unsupportedInput(
          "iso9660",
          `ISO 9660 directory ${directory.path || "/"} is interleaved, which this reader does not decode`,
          {
            offset: record.offset + 26,
            field: "file_unit_size",
            undecodedContent: true,
          },
        ),
      );
    const extent = extentOf(record);
    this.admitExtent(extent);
    this.chargeDirectoryBytes(record.dataLength);
    return extent;
  }

  chargeDirectoryBytes(bytes: number): void {
    this.#directoryBytes.charge(bytes, () =>
      parseFailure(
        iso9660LimitFailure(
          ISO9660_LIMITS.directoryBytes,
          this.#directoryBytes.used + bytes,
          this.#limits.directory_bytes,
        ),
      ),
    );
  }

  admitExtent(extent: Iso9660Extent): void {
    unwrap(admitIso9660Extent(extent, this.#fileSize, this.#volumeBytes));
  }

  add(
    member: Iso9660Member,
    directory: PendingDirectory,
    used: Set<string>,
    limitation?: string,
  ): PendingDirectory | undefined {
    const index = this.entries.length;
    const { segment, renamed } = iso9660PathSegment(
      member.name,
      index,
      used,
      member.directory && directory.path === "",
    );
    const path =
      directory.path === "" ? segment : `${directory.path}/${segment}`;
    const sourcePath =
      directory.sourcePath === ""
        ? member.identifier
        : `${directory.sourcePath}/${member.identifier}`;
    const pathBytes =
      Buffer.byteLength(path, "utf8") +
      Buffer.byteLength(sourcePath, "utf8") +
      Buffer.byteLength(member.rockRidgeName ?? "", "utf8");
    this.#pathBytes.charge(pathBytes, () =>
      parseFailure(
        iso9660LimitFailure(
          ISO9660_LIMITS.pathBytes,
          this.#pathBytes.used + pathBytes,
          this.#limits.path_bytes,
        ),
      ),
    );
    this.entries.push(
      entryFor(member, { index, path, sourcePath, renamed, limitation }),
    );
    if (!member.directory) {
      this.fileCount += 1;
      if (member.layout !== "interleaved")
        this.#expansion.add(member.dataLength);
      return undefined;
    }
    this.directoryCount += 1;
    const first = member.extents[0]!;
    if (this.#visited.has(first.location))
      throw parseFailure(
        malformedInput(
          "iso9660",
          `ISO 9660 image is malformed: directory ${path} revisits the extent at block ${String(first.location)}`,
          { offset: member.recordOffset + 2, field: "extent_location" },
        ),
      );
    this.#visited.add(first.location);
    if (directory.depth + 1 > this.#limits.directory_depth)
      throw parseFailure(
        iso9660LimitFailure(
          ISO9660_LIMITS.depth,
          directory.depth + 1,
          this.#limits.directory_depth,
        ),
      );
    return {
      record: {
        offset: member.recordOffset,
        extentLocation: first.location,
        extendedAttributeLength: first.extendedAttributeLength,
        dataLength: first.dataLength,
        fileUnitSize: member.fileUnitSize,
        interleaveGapSize: member.interleaveGapSize,
      },
      parent: directory.record,
      path,
      sourcePath,
      depth: directory.depth + 1,
    };
  }
}

const unwrap = <T>(result: Result<T, ParseFailureError>): T => {
  if (!result.ok) throw parseFailure(result.error);
  return result.value;
};

const ISO9660_LIMIT_BY_NAME = new Map(
  Object.values(ISO9660_LIMITS).map((limit) => [limit.name, limit] as const),
);

const parseFailure = <Kind extends ParseFailureKind>(
  failure: ParseFailureError<Kind>,
): Error => {
  const facts: ParseFailure = failure.failure;
  if (facts.kind === "limit") {
    const spec = ISO9660_LIMIT_BY_NAME.get(facts.limit.name);
    if (spec !== undefined)
      return artifactReaderLimitFailure(
        spec.parameter,
        facts.limit.maximum,
        spec.unit,
        facts.limit.required,
      );
  }
  const mapped = artifactParseFailure(failure, undefined, () => "capacity");
  return mapped instanceof Error ? mapped : failure;
};

const dataLengthLimitation = (
  { recordOffset, littleEndian, bigEndian }: Iso9660DataLengthDisagreement,
  subject = "entry",
): string =>
  `ISO 9660 directory record at byte ${String(recordOffset)} stores data_length ${String(littleEndian)} in its little-endian half and ${String(bigEndian)} in its big-endian copy; the ${subject} uses the little-endian value, and which half is correct is unknown.`;

const entryFor = (
  member: Iso9660Member,
  {
    index,
    path,
    sourcePath,
    renamed,
    limitation,
  }: {
    readonly index: number;
    readonly path: string;
    readonly sourcePath: string;
    readonly renamed: boolean;
    readonly limitation: string | undefined;
  },
): IsoEntry => {
  const first = member.extents[0]!;
  const layout = member.directory ? "contiguous" : member.layout;
  const entry: IsoEntry = {
    path,
    sourcePath,
    kind: member.directory ? "directory" : "file",
    declaredSize: member.dataLength,
    compressedSize: null,
    executable: false,
    encrypted: false,
    byteOffset: first.dataOffset,
    ...(layout === "contiguous" ? {} : { byteLength: first.leadingRunBytes }),
    declaredIntegrity: null,
    unpacked: false,
    limitations: [
      ...(layout === "contiguous" ? [] : [layoutLimitation(layout)]),
      ...(!member.directory &&
      member.dataLength === 0 &&
      first.extendedAttributeLength === 0 &&
      first.dataOffset >= ISO9660_SECTOR_BYTES * 0xfffffff0
        ? [
            "ISO 9660 empty file records the unallocated extent sentinel; source_location repeats the declared block and names no stored bytes.",
          ]
        : []),
      ...member.dataLengthDisagreements.map((disagreement) =>
        dataLengthLimitation(disagreement),
      ),
      ...(member.identifierCharset === "undeclared"
        ? [
            "ISO 9660 primary identifier has bytes above 0x7F, which ECMA-119 does not assign; they are shown as Latin-1 and the intended characters are unknown.",
          ]
        : []),
      ...(renamed
        ? [
            `ISO 9660 identifier is not a safe path segment and is listed as ${path.slice(path.lastIndexOf("/") + 1)}; source_path keeps the stored identifier.`,
          ]
        : []),
      ...(limitation === undefined ? [] : [limitation]),
    ],
    adapterKey: `iso9660:${String(index)}`,
    formatMetadata: {
      kind: "iso9660-entry",
      index,
      identifier: member.identifier,
      ...(member.rockRidgeName === undefined
        ? {}
        : { rock_ridge_name: member.rockRidgeName }),
      extent_location: first.location,
      extended_attribute_length: first.extendedAttributeLength,
      extent_count: member.extents.length,
      extent_layout: layout,
      file_flags: member.flags,
      hidden: iso9660MemberIsHidden(member),
      associated: iso9660MemberIsAssociated(member),
      recording_date: member.recordingDate,
      file_unit_size: member.fileUnitSize,
      interleave_gap_size: member.interleaveGapSize,
    },
  };
  if (layout === "fragmented") separatedExtents.set(entry, member.extents);
  return entry;
};

const toMetadata = (
  volume: Iso9660VolumeDescriptorSet,
  tree: { readonly directoryCount: number; readonly fileCount: number },
): Iso9660Metadata => ({
  kind: "iso9660",
  system_identifier: volume.systemIdentifier,
  volume_identifier: volume.volumeIdentifier,
  volume_set_identifier: volume.volumeSetIdentifier,
  publisher_identifier: volume.publisherIdentifier,
  data_preparer_identifier: volume.dataPreparerIdentifier,
  application_identifier: volume.applicationIdentifier,
  volume_space_size: volume.volumeSpaceSize,
  logical_block_size: volume.logicalBlockSize,
  volume_set_size: volume.volumeSetSize,
  volume_sequence_number: volume.volumeSequenceNumber,
  path_table_size: volume.pathTableSize,
  root_directory_extent: volume.treeRoot.extentLocation,
  creation_date: volume.creationDate,
  modification_date: volume.modificationDate,
  expiration_date: volume.expirationDate,
  effective_date: volume.effectiveDate,
  volume_descriptor_count: volume.descriptorCount,
  el_torito_boot_record: volume.elTorito,
  boot_catalog_sector: volume.bootCatalogSector,
  joliet_level: volume.jolietLevel,
  name_source: volume.nameSource,
  directory_count: tree.directoryCount,
  file_count: tree.fileCount,
});
