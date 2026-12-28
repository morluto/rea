import type {
  ArtifactLinkTarget,
  ArtifactTraversalOmissionKind,
} from "../artifactGraph.js";
import { BinaryReader } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import { imagePathSegment } from "../imagePathSegment.js";
import type {
  RomfsEntryMetadata,
  RomfsMetadata,
} from "../formatMetadata/firmwareMetadata.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { isStrictUtf8 } from "../strictUtf8.js";
import { observedSymlinkTarget } from "../symlinkTarget.js";
import { unaccountedBytes } from "../unaccountedBytes.js";

export const ROMFS_FORMAT = "romfs" as const;
export const ROMFS_SUPERBLOCK_MIN_BYTES = 16 as const;
export const ROMFS_HEADER_BYTES = 16 as const;
export const ROMFS_ALIGNMENT = 16 as const;
const ROMFS_IMAGE_ALIGNMENT = 1024;
const ROMFS_PADDING_READ_WINDOW_BYTES = 4096;
export const ROMFS_SUPERBLOCK_CHECKSUM_BYTES = 512 as const;

export const ROMFS_MAX_DIRECTORY_DEPTH = 64 as const;
export const ROMFS_MAX_VISITED_ENTRIES = 65_536 as const;
export const ROMFS_MAX_NAME_BYTES = 1024 as const;
export const ROMFS_MAX_PATH_BYTES = 16 * 1024 * 1024;
export const ROMFS_MAX_SYMLINK_TARGET_BYTES = 4096 as const;
export const ROMFS_MAX_SYMLINK_TARGET_TOTAL_BYTES = 16 * 1024 * 1024;

export const ROMFS_DIRECTORY_DEPTH_LIMIT = "romfs_directory_depth" as const;
export const ROMFS_VISITED_ENTRIES_LIMIT = "romfs_visited_entries" as const;
export const ROMFS_NAME_BYTES_LIMIT = "romfs_name_bytes" as const;
export const ROMFS_PATH_BYTES_LIMIT = "romfs_path_bytes" as const;
export const ROMFS_SYMLINK_TARGET_BYTES_LIMIT =
  "romfs_symlink_target_bytes" as const;

const ROMFS_MAGIC_BYTES = [
  0x2d, 0x72, 0x6f, 0x6d, 0x31, 0x66, 0x73, 0x2d,
] as const;

const SPECIAL_OMISSION_KINDS: Readonly<
  Record<number, ArtifactTraversalOmissionKind>
> = {
  4: "block-device",
  5: "character-device",
  6: "socket",
  7: "fifo",
};

export const hasRomfsMagic = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  const length =
    prefix.length >= ROMFS_MAGIC_BYTES.length
      ? ROMFS_MAGIC_BYTES.length
      : prefix.length === fileSize
        ? prefix.length
        : 0;
  for (let i = 0; i < length; i++) {
    if (prefix[i] !== ROMFS_MAGIC_BYTES[i]) return false;
  }
  return length > 0;
};

export const romfsPaddedStringBytes = (nameBytes: number): number =>
  (Math.floor(nameBytes / ROMFS_ALIGNMENT) + 1) * ROMFS_ALIGNMENT;

export const romfsWordSum = (bytes: Uint8Array): number => {
  const wordEnd = bytes.length - (bytes.length % 4);
  const reader = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, wordEnd),
    false,
    ROMFS_FORMAT,
  );
  let sum = 0;
  for (let offset = 0; offset < wordEnd; offset += 4) {
    sum = (sum + reader.u32(offset)) >>> 0;
  }
  return sum;
};

export interface RomfsEntry {
  readonly path: string;
  readonly sourcePath: string;
  readonly kind: "directory" | "file" | "symlink" | "metadata";
  readonly entryType: "directory" | "file" | "symlink" | "hardlink";
  readonly headerOffset: number;
  readonly dataOffset: number | null;
  readonly size: number | null;
  readonly specInfo: number;
  readonly executable: boolean;
  readonly headerChecksumValid: boolean;
  readonly sourceName: string;
  readonly linkTarget?: ArtifactLinkTarget;
  readonly truncated: boolean;
  readonly truncation?: {
    readonly boundary: "full_size" | "file_size";
    readonly message: string;
  };
  readonly limitations: readonly string[];
  readonly metadata: RomfsEntryMetadata;
}

export interface RomfsOmission {
  readonly path: string;
  readonly kind: ArtifactTraversalOmissionKind;
}

export type RomfsWalkFailure =
  | ParseFailureError<"malformed">
  | ParseFailureError<"limit">;

export interface RomfsImage {
  readonly metadata: RomfsMetadata;
  readonly entries: readonly RomfsEntry[];
  readonly omissions: readonly RomfsOmission[];
  readonly complete: boolean;
  readonly limitations: readonly string[];
  readonly stoppedBy?: RomfsWalkFailure;
  readonly targetResolutionLimit?: ParseFailureError<"limit">;
}

export interface RomfsParseOptions {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly checkpoint?: (yieldControl: boolean) => Promise<void>;
  readonly maxDirectoryDepth?: number;
  readonly maxVisitedEntries?: number;
  readonly maxNameBytes?: number;
  readonly maxPathBytes?: number;
  readonly maxSymlinkTargetBytes?: number;
}

interface RomfsHeader {
  readonly nextOffset: number;
  readonly executable: boolean;
  readonly rawType: number;
  readonly specInfo: number;
  readonly size: number;
  readonly headerChecksumValid: boolean;
  readonly nameIsUtf8: boolean;
  readonly sourceName: string;
  readonly sourceNameBytesHex: string | null;
  readonly dataOffset: number;
  readonly dataPaddingZero: boolean | undefined;
  readonly prefetchedSymlinkTarget: Buffer | undefined;
}

interface RomfsByteExtent {
  readonly offset: number;
  readonly size: number;
}

interface RomfsPaddingCandidate {
  readonly end: number;
  readonly zero: boolean | undefined;
}

interface RomfsInteriorAccountingInput {
  readonly start: number;
  readonly end: number;
  readonly claimedExtents: readonly RomfsByteExtent[];
  readonly paddingCandidates: ReadonlyMap<number, RomfsPaddingCandidate>;
  readonly read: RomfsParseOptions["read"];
  readonly checkpoint: RomfsParseOptions["checkpoint"];
}

const romfsPaddingEnd = (
  dataOffset: number,
  size: number,
  fullSize: number,
  availableLimit: number,
): number | undefined => {
  if (size === 0 || size % ROMFS_ALIGNMENT === 0) return undefined;
  const dataEnd = dataOffset + size;
  const alignEnd =
    dataOffset + Math.ceil(size / ROMFS_ALIGNMENT) * ROMFS_ALIGNMENT;
  if (alignEnd > fullSize) return undefined;
  const padEnd = Math.min(alignEnd, availableLimit);
  return dataEnd < padEnd ? padEnd : undefined;
};

const prefetchedDataPaddingZero = (input: {
  readonly rawType: number;
  readonly currentOffset: number;
  readonly dataOffset: number;
  readonly size: number;
  readonly fullSize: number;
  readonly availableLimit: number;
  readonly headerBuf: Buffer;
}): boolean | undefined => {
  if (input.rawType !== 2 && input.rawType !== 3) return undefined;
  const padEnd = romfsPaddingEnd(
    input.dataOffset,
    input.size,
    input.fullSize,
    input.availableLimit,
  );
  if (
    padEnd === undefined ||
    padEnd > input.currentOffset + input.headerBuf.length
  )
    return undefined;
  return input.headerBuf
    .subarray(
      input.dataOffset + input.size - input.currentOffset,
      padEnd - input.currentOffset,
    )
    .every((byte) => byte === 0);
};

const romfsInteriorAccounting = async ({
  start,
  end,
  claimedExtents,
  paddingCandidates,
  read,
  checkpoint,
}: RomfsInteriorAccountingInput): Promise<string[]> => {
  if (start >= end) return [];
  const ordered = claimedExtents
    .filter((extent) => extent.size > 0)
    .sort(
      (left, right) => left.offset - right.offset || left.size - right.size,
    );
  const verifiedPadding: RomfsByteExtent[] = [];
  const pendingPadding: { readonly offset: number; readonly end: number }[] =
    [];
  let windowReads = 0;

  const flushPendingPadding = async (): Promise<void> => {
    const first = pendingPadding[0];
    const last = pendingPadding.at(-1);
    if (first === undefined || last === undefined) return;
    windowReads += 1;
    await checkpoint?.(windowReads % 256 === 0);
    const bytes = await read(first.offset, last.end - first.offset);
    await checkpoint?.(false);
    for (const item of pendingPadding) {
      const slice = bytes.subarray(
        item.offset - first.offset,
        item.end - first.offset,
      );
      if (
        slice.length === item.end - item.offset &&
        slice.every((byte) => byte === 0)
      ) {
        verifiedPadding.push({
          offset: item.offset,
          size: item.end - item.offset,
        });
      }
    }
    pendingPadding.length = 0;
  };

  const inspectPadding = async (
    offset: number,
    limit: number,
  ): Promise<void> => {
    const candidate = paddingCandidates.get(offset);
    if (candidate === undefined || candidate.end > limit) return;
    if (candidate.zero === true) {
      verifiedPadding.push({ offset, size: candidate.end - offset });
      return;
    }
    if (candidate.zero === false) return;
    const first = pendingPadding[0];
    if (
      first !== undefined &&
      candidate.end - first.offset > ROMFS_PADDING_READ_WINDOW_BYTES
    ) {
      await flushPendingPadding();
    }
    pendingPadding.push({ offset, end: candidate.end });
  };

  let reach = start;
  let overlaps = 0;
  let firstOverlap: number | null = null;
  for (const extent of ordered) {
    if (extent.offset < reach) {
      overlaps += 1;
      firstOverlap ??= extent.offset;
    } else if (extent.offset > reach) {
      await inspectPadding(reach, extent.offset);
    }
    reach = Math.max(reach, extent.offset + extent.size);
  }
  if (reach < end) await inspectPadding(reach, end);
  await flushPendingPadding();

  const interiorLimitations: string[] = [];
  const gap = unaccountedBytes(start, end, [...ordered, ...verifiedPadding]);
  if (gap.firstOffset !== null) {
    interiorLimitations.push(
      `${String(gap.bytes)} byte(s) in ${String(gap.ranges)} range(s), the first at offset ${String(gap.firstOffset)}, lie inside the declared romfs full_size outside every visited header, payload and NUL alignment padding and were not exposed as entries.`,
    );
  }
  if (firstOverlap !== null) {
    interiorLimitations.push(
      `${String(overlaps)} visited romfs header or payload range(s), the first at offset ${String(firstOverlap)}, overlap bytes already claimed by another visited header or payload.`,
    );
  }
  return interiorLimitations;
};

interface PendingDirectory {
  readonly firstHeaderOffset: number;
  readonly path: string;
  readonly sourcePath: string;
  readonly depth: number;
}

const formatHex32 = (value: number): string =>
  `0x${(value >>> 0).toString(16).padStart(8, "0")}`;

const alignError = (
  offset: number,
  field: "next_filehdr" | "spec_info",
): ParseFailureError<"malformed"> =>
  malformedInput(
    ROMFS_FORMAT,
    `romfs ${field} pointer ${formatHex32(offset)} is not 16-byte aligned`,
    { offset, field },
  );

const rangeError = (
  offset: number,
  fullSize: number,
  firstHeaderOffset: number,
  field: "next_filehdr" | "spec_info",
): ParseFailureError<"malformed"> =>
  malformedInput(
    ROMFS_FORMAT,
    `romfs ${field} pointer ${formatHex32(offset)} falls outside the header area [${formatHex32(firstHeaderOffset)}, ${formatHex32(fullSize)})`,
    { offset, field },
  );

const cycleError = (
  offset: number,
  field: "next_filehdr" | "spec_info",
): ParseFailureError<"malformed"> =>
  malformedInput(
    ROMFS_FORMAT,
    `romfs ${field} pointer ${formatHex32(offset)} creates a cycle to an already visited header`,
    { offset, field },
  );

const validateHeaderOffset = (
  offset: number,
  firstHeaderOffset: number,
  fullSize: number,
  field: "next_filehdr" | "spec_info",
): ParseFailureError<"malformed"> | undefined => {
  if (offset % ROMFS_ALIGNMENT !== 0) return alignError(offset, field);
  if (offset < firstHeaderOffset || offset + ROMFS_HEADER_BYTES > fullSize)
    return rangeError(offset, fullSize, firstHeaderOffset, field);
  return undefined;
};

export type RomfsParseFailure =
  | ParseFailureError<"unrecognized">
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">
  | ParseFailureError<"limit">;

export async function inventoryRomfsImage(
  fileSize: number,
  options: RomfsParseOptions,
): Promise<Result<RomfsImage, RomfsParseFailure>> {
  const maxDirectoryDepth =
    options.maxDirectoryDepth ?? ROMFS_MAX_DIRECTORY_DEPTH;
  const maxVisitedEntries =
    options.maxVisitedEntries ?? ROMFS_MAX_VISITED_ENTRIES;
  const maxNameBytes = options.maxNameBytes ?? ROMFS_MAX_NAME_BYTES;
  const maxPathBytes = options.maxPathBytes ?? ROMFS_MAX_PATH_BYTES;
  const maxSymlinkTargetBytes =
    options.maxSymlinkTargetBytes ?? ROMFS_MAX_SYMLINK_TARGET_TOTAL_BYTES;

  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    return err(malformedInput(ROMFS_FORMAT, "romfs file size is invalid"));

  const prefixLen = Math.min(fileSize, ROMFS_SUPERBLOCK_MIN_BYTES);
  const prefix = await options.read(0, prefixLen);
  if (fileSize < ROMFS_MAGIC_BYTES.length)
    return err(
      hasRomfsMagic(prefix, fileSize)
        ? truncatedInput(
            ROMFS_FORMAT,
            `romfs magic requires ${String(ROMFS_MAGIC_BYTES.length)} bytes but only ${String(fileSize)} are available`,
            {
              offset: 0,
              field: "magic",
              extent: {
                availableBytes: fileSize,
                requiredBytes: ROMFS_MAGIC_BYTES.length,
              },
            },
          )
        : unrecognizedInput(
            ROMFS_FORMAT,
            "Input is shorter than the 8-byte romfs magic",
            { offset: 0, field: "magic" },
          ),
    );
  for (let i = 0; i < ROMFS_MAGIC_BYTES.length; i++) {
    if (prefix[i] !== ROMFS_MAGIC_BYTES[i])
      return err(
        unrecognizedInput(
          ROMFS_FORMAT,
          "Input does not start with the -rom1fs- magic",
          { offset: 0, field: "magic" },
        ),
      );
  }
  if (fileSize < ROMFS_SUPERBLOCK_MIN_BYTES)
    return err(
      truncatedInput(
        ROMFS_FORMAT,
        `romfs superblock requires ${String(ROMFS_SUPERBLOCK_MIN_BYTES)} bytes but only ${String(fileSize)} are available`,
        {
          offset: 0,
          field: "superblock",
          extent: {
            availableBytes: fileSize,
            requiredBytes: ROMFS_SUPERBLOCK_MIN_BYTES,
          },
        },
      ),
    );

  const superblockReader = new BinaryReader(prefix, false, ROMFS_FORMAT);
  const fullSize = superblockReader.u32(8);
  const declaredChecksum = superblockReader.u32(12);
  if (fullSize < ROMFS_SUPERBLOCK_MIN_BYTES)
    return err(
      malformedInput(
        ROMFS_FORMAT,
        `romfs superblock declares full_size ${String(fullSize)} smaller than the ${String(ROMFS_SUPERBLOCK_MIN_BYTES)}-byte superblock prefix`,
        { offset: 8, field: "full_size" },
      ),
    );

  const maxPaddedNameBytes = romfsPaddedStringBytes(maxNameBytes);
  const volumeReadLen = Math.min(
    maxPaddedNameBytes,
    Math.max(0, fileSize - ROMFS_SUPERBLOCK_MIN_BYTES),
  );
  const volumeSlice =
    volumeReadLen > 0
      ? await options.read(ROMFS_SUPERBLOCK_MIN_BYTES, volumeReadLen)
      : Buffer.alloc(0);

  const volumeNul = volumeSlice.indexOf(0);
  if (volumeNul === -1) {
    if (ROMFS_SUPERBLOCK_MIN_BYTES + volumeReadLen >= fileSize)
      return err(
        truncatedInput(
          ROMFS_FORMAT,
          "romfs superblock volume name is not NUL-terminated before end of file",
          {
            offset: ROMFS_SUPERBLOCK_MIN_BYTES,
            field: "volume_name",
            extent: {
              availableBytes: volumeReadLen,
              requiredBytes: volumeReadLen + 1,
            },
          },
        ),
      );
    return err(
      decodeLimit(
        ROMFS_FORMAT,
        `romfs superblock volume name exceeds the ${String(maxNameBytes)}-byte filename allowance`,
        {
          name: ROMFS_NAME_BYTES_LIMIT,
          maximum: maxNameBytes,
          required: maxNameBytes + 1,
        },
        { offset: ROMFS_SUPERBLOCK_MIN_BYTES, field: "volume_name" },
      ),
    );
  }
  if (volumeNul > maxNameBytes)
    return err(
      decodeLimit(
        ROMFS_FORMAT,
        `romfs superblock volume name (${String(volumeNul)} bytes) exceeds the ${String(maxNameBytes)}-byte filename allowance`,
        {
          name: ROMFS_NAME_BYTES_LIMIT,
          maximum: maxNameBytes,
          required: volumeNul,
        },
        { offset: ROMFS_SUPERBLOCK_MIN_BYTES, field: "volume_name" },
      ),
    );

  const paddedVolumeBytes = romfsPaddedStringBytes(volumeNul);
  const firstHeaderOffset = ROMFS_SUPERBLOCK_MIN_BYTES + paddedVolumeBytes;
  if (firstHeaderOffset > fullSize)
    return err(
      malformedInput(
        ROMFS_FORMAT,
        `romfs superblock volume name ends at offset ${String(firstHeaderOffset)}, past declared full_size ${String(fullSize)}`,
        { offset: ROMFS_SUPERBLOCK_MIN_BYTES, field: "volume_name" },
      ),
    );
  if (firstHeaderOffset > fileSize)
    return err(
      truncatedInput(
        ROMFS_FORMAT,
        `romfs superblock volume name padding requires ${String(firstHeaderOffset)} bytes but only ${String(fileSize)} are available`,
        {
          offset: ROMFS_SUPERBLOCK_MIN_BYTES,
          field: "volume_name",
          extent: {
            availableBytes: fileSize,
            requiredBytes: firstHeaderOffset,
          },
        },
      ),
    );

  const rawVolumeName = volumeSlice.subarray(0, volumeNul);
  const volumeNameIsUtf8 = isStrictUtf8(rawVolumeName);
  const volumeName = volumeNameIsUtf8 ? rawVolumeName.toString("utf8") : null;
  const volumeNameHex = volumeNameIsUtf8 ? null : rawVolumeName.toString("hex");

  const limitations: string[] = [];
  let complete = true;
  let reportedNamePadding = false;
  const checkNamePadding = (
    name: Buffer,
    nul: number,
    padded: number,
    start: number,
  ) => {
    const index = name
      .subarray(nul + 1, padded)
      .findIndex((byte) => byte !== 0);
    if (index < 0) return;
    complete = false;
    limitations.push(
      `Nonzero romfs name padding at file offset ${String(start + nul + 1 + index)} was not exposed as an entry.`,
    );
    reportedNamePadding = true;
  };
  checkNamePadding(
    volumeSlice,
    volumeNul,
    paddedVolumeBytes,
    ROMFS_SUPERBLOCK_MIN_BYTES,
  );

  if (!volumeNameIsUtf8) {
    limitations.push(
      "romfs volume name contains non-UTF-8 bytes; raw bytes are preserved in volume_name_hex.",
    );
  }

  const checksumWindow = Math.min(ROMFS_SUPERBLOCK_CHECKSUM_BYTES, fullSize);
  let superblockChecksum: RomfsMetadata["superblock_checksum"];
  if (fileSize < checksumWindow) {
    superblockChecksum = {
      declared: declaredChecksum,
      computed_sum: null,
      valid: false,
    };
    complete = false;
    limitations.push(
      `romfs image is truncated before the ${String(checksumWindow)}-byte superblock checksum window ends; superblock checksum could not be verified.`,
    );
  } else {
    const checksumBytes = await options.read(0, checksumWindow);
    const computedSum = romfsWordSum(checksumBytes);
    const alignedWindow = checksumWindow % 4 === 0;
    const valid = alignedWindow && computedSum === 0;
    superblockChecksum = {
      declared: declaredChecksum,
      computed_sum: computedSum,
      valid,
    };
    if (!valid) {
      complete = false;
      limitations.push(
        alignedWindow
          ? `romfs superblock checksum mismatch: declared ${formatHex32(declaredChecksum)}, computed 32-bit word sum ${formatHex32(computedSum)} over ${String(checksumWindow)} bytes (expected 0x00000000).`
          : `romfs superblock checksum window (${String(checksumWindow)} bytes) is not 4-byte aligned; checksum is invalid.`,
      );
    }
  }

  const trailingBytes = fileSize > fullSize ? fileSize - fullSize : 0;
  const paddingBytes =
    (ROMFS_IMAGE_ALIGNMENT - (fullSize % ROMFS_IMAGE_ALIGNMENT)) %
    ROMFS_IMAGE_ALIGNMENT;
  let verifiedPadding = false;
  if (trailingBytes > 0 && trailingBytes === paddingBytes) {
    await options.checkpoint?.(false);
    const padding = await options.read(fullSize, trailingBytes);
    await options.checkpoint?.(false);
    verifiedPadding =
      padding.length === trailingBytes && padding.every((byte) => byte === 0);
  }
  if (fileSize < fullSize) {
    complete = false;
    limitations.push(
      `romfs image is truncated: superblock declares full_size ${String(fullSize)} bytes, but only ${String(fileSize)} bytes are present.`,
    );
  } else if (trailingBytes > 0 && !verifiedPadding) {
    complete = false;
    limitations.push(
      `romfs image has ${String(trailingBytes)} trailing byte${trailingBytes === 1 ? "" : "s"} after declared full_size (${String(fullSize)}); bytes past full_size are outside the filesystem.`,
    );
  }

  const availableLimit = Math.min(fileSize, fullSize);
  const entries: RomfsEntry[] = [];
  const omissions: RomfsOmission[] = [];
  const claimedExtents: RomfsByteExtent[] = [];
  const paddingCandidates = new Map<number, RomfsPaddingCandidate>();
  const visitedOffsets = new Set<number>();
  const pathBudget = new Budget(maxPathBytes);
  const symlinkTargetBudget = new Budget(maxSymlinkTargetBytes);

  let visitedCount = 0;
  let directoryCount = 0;
  let fileCount = 0;
  let symlinkCount = 0;
  let hardlinkCount = 0;
  let specialNodeCount = 0;
  let invalidHeaderChecksumCount = 0;
  let truncatedHeaderEncountered = false;
  let truncatedFileEncountered = false;
  let unreadSymlinkEncountered = false;
  let nonzeroSpecInfoCount = 0;
  let firstNonzeroSpecInfoOffset: number | undefined;
  let nonzeroSizeCount = 0;
  let firstNonzeroSizeOffset: number | undefined;

  const maxHeaderRead = ROMFS_HEADER_BYTES + maxPaddedNameBytes;
  const readHeader = async (
    currentOffset: number,
    pointerField: "next_filehdr" | "spec_info",
  ): Promise<
    Result<
      RomfsHeader | null,
      ParseFailureError<"malformed"> | ParseFailureError<"limit">
    >
  > => {
    const offsetError = validateHeaderOffset(
      currentOffset,
      firstHeaderOffset,
      fullSize,
      pointerField,
    );
    if (offsetError !== undefined) return err(offsetError);

    visitedCount += 1;
    if (visitedCount > maxVisitedEntries)
      return err(
        decodeLimit(
          ROMFS_FORMAT,
          `romfs entry count exceeds the ${String(maxVisitedEntries)}-entry allowance`,
          {
            name: ROMFS_VISITED_ENTRIES_LIMIT,
            maximum: maxVisitedEntries,
            required: visitedCount,
          },
          { offset: currentOffset, field: pointerField },
        ),
      );

    if (options.checkpoint !== undefined) {
      await options.checkpoint(visitedCount % 256 === 0);
    }

    if (currentOffset + ROMFS_HEADER_BYTES > availableLimit) {
      truncatedHeaderEncountered = true;
      complete = false;
      return ok(null);
    }

    const readLen = Math.min(maxHeaderRead, availableLimit - currentOffset);
    const headerBuf = await options.read(currentOffset, readLen);

    const headerReader = new BinaryReader(headerBuf, false, ROMFS_FORMAT);
    const nextFilehdr = headerReader.u32(0);
    const nextOffset = (nextFilehdr >>> 4) * ROMFS_ALIGNMENT;
    const executable = (nextFilehdr & 0x08) !== 0;
    const rawType = nextFilehdr & 0x07;
    const specInfo = headerReader.u32(4);
    const size = headerReader.u32(8);
    if (rawType !== 2 && rawType !== 3 && size !== 0) {
      nonzeroSizeCount += 1;
      firstNonzeroSizeOffset ??= currentOffset + 8;
    }

    const nameRegion = headerBuf.subarray(ROMFS_HEADER_BYTES);
    const nameNul = nameRegion.indexOf(0);
    if (nameNul === -1) {
      if (currentOffset + readLen >= availableLimit) {
        if (fileSize < fullSize) {
          truncatedHeaderEncountered = true;
          complete = false;
          return ok(null);
        }
        return err(
          malformedInput(
            ROMFS_FORMAT,
            `romfs file header name at offset ${formatHex32(currentOffset)} is not NUL-terminated before declared full_size`,
            { offset: currentOffset + ROMFS_HEADER_BYTES, field: "name" },
          ),
        );
      }
      return err(
        decodeLimit(
          ROMFS_FORMAT,
          `romfs filename at offset ${formatHex32(currentOffset)} exceeds the ${String(maxNameBytes)}-byte filename allowance`,
          {
            name: ROMFS_NAME_BYTES_LIMIT,
            maximum: maxNameBytes,
            required: maxNameBytes + 1,
          },
          { offset: currentOffset + ROMFS_HEADER_BYTES, field: "name" },
        ),
      );
    }
    if (nameNul > maxNameBytes)
      return err(
        decodeLimit(
          ROMFS_FORMAT,
          `romfs filename at offset ${formatHex32(currentOffset)} (${String(nameNul)} bytes) exceeds the ${String(maxNameBytes)}-byte filename allowance`,
          {
            name: ROMFS_NAME_BYTES_LIMIT,
            maximum: maxNameBytes,
            required: nameNul,
          },
          { offset: currentOffset + ROMFS_HEADER_BYTES, field: "name" },
        ),
      );

    const paddedNameBytes = romfsPaddedStringBytes(nameNul);
    const headerTotalBytes = ROMFS_HEADER_BYTES + paddedNameBytes;
    if (currentOffset + headerTotalBytes > fullSize)
      return err(
        malformedInput(
          ROMFS_FORMAT,
          `romfs file header at offset ${formatHex32(currentOffset)} extends past declared full_size ${String(fullSize)}`,
          { offset: currentOffset + ROMFS_HEADER_BYTES, field: "name" },
        ),
      );
    if (currentOffset + headerTotalBytes > availableLimit) {
      truncatedHeaderEncountered = true;
      complete = false;
      return ok(null);
    }

    if (!reportedNamePadding)
      checkNamePadding(
        nameRegion,
        nameNul,
        paddedNameBytes,
        currentOffset + ROMFS_HEADER_BYTES,
      );
    const headerChecksumValid =
      romfsWordSum(headerBuf.subarray(0, headerTotalBytes)) === 0;
    if (!headerChecksumValid) {
      invalidHeaderChecksumCount += 1;
      complete = false;
    }

    const rawName = nameRegion.subarray(0, nameNul);
    const nameIsUtf8 = isStrictUtf8(rawName);
    const sourceName = nameIsUtf8
      ? rawName.toString("utf8")
      : rawName.toString("latin1");
    const sourceNameBytesHex = nameIsUtf8 ? null : rawName.toString("hex");
    const dataOffset = currentOffset + headerTotalBytes;
    claimedExtents.push({ offset: currentOffset, size: headerTotalBytes });
    const dataPaddingZero = prefetchedDataPaddingZero({
      rawType,
      currentOffset,
      dataOffset,
      size,
      fullSize,
      availableLimit,
      headerBuf,
    });

    return ok({
      nextOffset,
      executable,
      rawType,
      specInfo,
      size,
      headerChecksumValid,
      nameIsUtf8,
      sourceName,
      sourceNameBytesHex,
      dataOffset,
      dataPaddingZero,
      prefetchedSymlinkTarget:
        rawType === 3 && headerTotalBytes + size <= headerBuf.length
          ? headerBuf.subarray(headerTotalBytes, headerTotalBytes + size)
          : undefined,
    });
  };

  const claimPayload = (
    dataOffset: number,
    size: number,
    dataPaddingZero: boolean | undefined,
  ): void => {
    const clampedSize = Math.min(
      size,
      Math.max(0, availableLimit - dataOffset),
    );
    if (clampedSize > 0) {
      claimedExtents.push({ offset: dataOffset, size: clampedSize });
    }
    const padEnd = romfsPaddingEnd(dataOffset, size, fullSize, availableLimit);
    if (padEnd !== undefined) {
      paddingCandidates.set(dataOffset + size, {
        end: padEnd,
        zero: dataPaddingZero,
      });
    }
  };

  const walk = async (): Promise<Result<void, RomfsWalkFailure>> => {
    const rootHeaders = new Map<number, RomfsHeader>();
    let rootDirectoryOffset: number | undefined;
    let rootChildOffset = 0;
    let rootPointerField: "next_filehdr" | "spec_info" = "next_filehdr";
    if (firstHeaderOffset < fullSize) {
      let offset = firstHeaderOffset;
      let pointerField: "next_filehdr" | "spec_info" = "next_filehdr";
      while (true) {
        if (rootHeaders.has(offset))
          return err(cycleError(offset, pointerField));
        const header = await readHeader(offset, pointerField);
        if (!header.ok) return header;
        if (header.value === null) break;
        rootHeaders.set(offset, header.value);

        if (header.value.rawType === 0) {
          offset = header.value.specInfo;
          pointerField = "spec_info";
          continue;
        }
        if (header.value.rawType === 1) {
          rootDirectoryOffset = offset;
          rootChildOffset = header.value.specInfo;
          rootPointerField = "spec_info";
        } else {
          rootChildOffset = firstHeaderOffset;
        }
        break;
      }
    }

    const stack: PendingDirectory[] =
      rootChildOffset === 0
        ? []
        : [
            {
              firstHeaderOffset: rootChildOffset,
              path: "",
              sourcePath: "",
              depth: 0,
            },
          ];

    while (stack.length > 0) {
      const directory = stack.pop()!;
      const usedNames = new Set<string>();
      const childDirectories: PendingDirectory[] = [];
      let currentOffset = directory.firstHeaderOffset;
      let pointerField: "next_filehdr" | "spec_info" =
        directory.depth === 0 ? rootPointerField : "spec_info";

      while (currentOffset !== 0) {
        if (visitedOffsets.has(currentOffset))
          return err(cycleError(currentOffset, pointerField));
        visitedOffsets.add(currentOffset);

        const cachedHeader = rootHeaders.get(currentOffset);
        const header =
          cachedHeader === undefined
            ? await readHeader(currentOffset, pointerField)
            : ok(cachedHeader);
        if (!header.ok) return header;
        if (header.value === null) break;
        const {
          nextOffset,
          executable,
          rawType,
          specInfo,
          size,
          headerChecksumValid,
          nameIsUtf8,
          sourceName,
          sourceNameBytesHex,
          dataOffset,
          dataPaddingZero,
          prefetchedSymlinkTarget,
        } = header.value;
        pointerField = "next_filehdr";
        if (
          (rawType === 2 || rawType === 3 || rawType === 6 || rawType === 7) &&
          specInfo !== 0
        ) {
          nonzeroSpecInfoCount += 1;
          firstNonzeroSpecInfoOffset ??= currentOffset + 4;
        }

        const sourceNameFacts =
          sourceNameBytesHex === null
            ? {}
            : { source_name_bytes_hex: sourceNameBytesHex };

        if (
          currentOffset === rootDirectoryOffset ||
          (nameIsUtf8 && (sourceName === "." || sourceName === ".."))
        ) {
          currentOffset = nextOffset;
          continue;
        }

        const entryIndex = entries.length + omissions.length;
        const { segment, renamed } = imagePathSegment(
          sourceName,
          entryIndex,
          usedNames,
          rawType === 1 && directory.path === "",
        );
        const logicalPath =
          directory.path === "" ? segment : `${directory.path}/${segment}`;
        const sourcePath =
          directory.sourcePath === ""
            ? sourceName
            : `${directory.sourcePath}/${sourceName}`;

        const pathCharge =
          Buffer.byteLength(logicalPath, "utf8") +
          Buffer.byteLength(sourcePath, "utf8");
        if (!pathBudget.tryCharge(pathCharge))
          return err(
            decodeLimit(
              ROMFS_FORMAT,
              `romfs expanded paths exceed the ${String(maxPathBytes)}-byte path budget`,
              {
                name: ROMFS_PATH_BYTES_LIMIT,
                maximum: maxPathBytes,
                required: pathBudget.used + pathCharge,
              },
              { offset: currentOffset + ROMFS_HEADER_BYTES, field: "name" },
            ),
          );

        const specialKind = SPECIAL_OMISSION_KINDS[rawType];
        if (specialKind !== undefined) {
          specialNodeCount += 1;
          omissions.push({ path: logicalPath, kind: specialKind });
          currentOffset = nextOffset;
          continue;
        }

        const entryLimitations: string[] = [];
        if (!headerChecksumValid) {
          entryLimitations.push(
            `romfs header checksum at offset ${formatHex32(currentOffset)} is invalid.`,
          );
        }
        if (!nameIsUtf8) {
          entryLimitations.push(
            "romfs filename contains non-UTF-8 bytes; source_name shows the raw bytes as Latin-1 and source_name_bytes_hex keeps the stored bytes.",
          );
        }
        if (renamed) {
          entryLimitations.push(
            `romfs filename is not a safe path segment and is listed as ${segment}; source_path keeps the stored name.`,
          );
        }

        if (rawType === 1) {
          directoryCount += 1;
          entries.push({
            path: logicalPath,
            sourcePath,
            kind: "directory",
            entryType: "directory",
            headerOffset: currentOffset,
            dataOffset: null,
            size: null,
            specInfo,
            executable,
            headerChecksumValid,
            sourceName,
            truncated: false,
            limitations: entryLimitations,
            metadata: {
              kind: "romfs-entry",
              header_offset: currentOffset,
              entry_type: "directory",
              spec_info: specInfo,
              executable,
              header_checksum_valid: headerChecksumValid,
              source_name: sourceName,
              ...sourceNameFacts,
            },
          });
          if (specInfo !== 0) {
            if (directory.depth + 1 > maxDirectoryDepth)
              return err(
                decodeLimit(
                  ROMFS_FORMAT,
                  `romfs directory nesting depth (${String(directory.depth + 1)}) exceeds the ${String(maxDirectoryDepth)}-level allowance`,
                  {
                    name: ROMFS_DIRECTORY_DEPTH_LIMIT,
                    maximum: maxDirectoryDepth,
                    required: directory.depth + 1,
                  },
                  { offset: currentOffset + 4, field: "spec_info" },
                ),
              );
            const childOffsetErr = validateHeaderOffset(
              specInfo,
              firstHeaderOffset,
              fullSize,
              "spec_info",
            );
            if (childOffsetErr !== undefined) return err(childOffsetErr);
            if (visitedOffsets.has(specInfo))
              return err(cycleError(specInfo, "spec_info"));
            childDirectories.push({
              firstHeaderOffset: specInfo,
              path: logicalPath,
              sourcePath,
              depth: directory.depth + 1,
            });
          }
        } else if (rawType === 2) {
          fileCount += 1;
          claimPayload(dataOffset, size, dataPaddingZero);
          const dataEnd = dataOffset + size;
          const exceedsFullSize = dataEnd > fullSize;
          const exceedsFileSize = dataEnd > fileSize;
          const truncated = exceedsFullSize || exceedsFileSize;
          let truncation: RomfsEntry["truncation"];
          if (truncated) {
            truncatedFileEncountered = true;
            complete = false;
            const range = `[${formatHex32(dataOffset)}, 0x${dataEnd.toString(16).padStart(8, "0")})`;
            truncation = exceedsFullSize
              ? {
                  boundary: "full_size",
                  message: `romfs file data range ${range} extends past declared full_size (${String(fullSize)}) and cannot be read.`,
                }
              : {
                  boundary: "file_size",
                  message: `romfs file data range ${range} is truncated past file size (${String(fileSize)}) and cannot be read.`,
                };
            entryLimitations.push(truncation.message);
          }
          entries.push({
            path: logicalPath,
            sourcePath,
            kind: "file",
            entryType: "file",
            headerOffset: currentOffset,
            dataOffset,
            size,
            specInfo,
            executable,
            headerChecksumValid,
            sourceName,
            truncated,
            ...(truncation === undefined ? {} : { truncation }),
            limitations: entryLimitations,
            metadata: {
              kind: "romfs-entry",
              header_offset: currentOffset,
              entry_type: "file",
              spec_info: specInfo,
              executable,
              header_checksum_valid: headerChecksumValid,
              source_name: sourceName,
              ...sourceNameFacts,
            },
          });
        } else if (rawType === 3) {
          symlinkCount += 1;
          claimPayload(dataOffset, size, dataPaddingZero);
          let linkTarget: ArtifactLinkTarget | undefined;
          let truncated = false;
          if (size > ROMFS_MAX_SYMLINK_TARGET_BYTES) {
            unreadSymlinkEncountered = true;
            complete = false;
            entryLimitations.push(
              `romfs symlink target declares ${String(size)} bytes, exceeding the ${String(ROMFS_MAX_SYMLINK_TARGET_BYTES)}-byte inline target bound; target was not read.`,
            );
          } else if (dataOffset + size > availableLimit) {
            truncated = true;
            unreadSymlinkEncountered = true;
            complete = false;
            entryLimitations.push(
              `romfs symlink target range extends past available image bytes (${String(availableLimit)}); target was not read.`,
            );
          } else if (!symlinkTargetBudget.tryCharge(size)) {
            return err(
              decodeLimit(
                ROMFS_FORMAT,
                `romfs symlink targets exceed the ${String(maxSymlinkTargetBytes)}-byte symlink target budget`,
                {
                  name: ROMFS_SYMLINK_TARGET_BYTES_LIMIT,
                  maximum: maxSymlinkTargetBytes,
                  required: symlinkTargetBudget.used + size,
                },
                { offset: dataOffset, field: "symlink_target" },
              ),
            );
          } else {
            const targetBytes =
              prefetchedSymlinkTarget ?? (await options.read(dataOffset, size));
            linkTarget = observedSymlinkTarget(targetBytes);
          }
          entries.push({
            path: logicalPath,
            sourcePath,
            kind: "symlink",
            entryType: "symlink",
            headerOffset: currentOffset,
            dataOffset,
            size,
            specInfo,
            executable: false,
            headerChecksumValid,
            sourceName,
            ...(linkTarget === undefined ? {} : { linkTarget }),
            truncated,
            limitations: entryLimitations,
            metadata: {
              kind: "romfs-entry",
              header_offset: currentOffset,
              entry_type: "symlink",
              spec_info: specInfo,
              executable,
              header_checksum_valid: headerChecksumValid,
              source_name: sourceName,
              ...sourceNameFacts,
            },
          });
        } else {
          hardlinkCount += 1;
          entryLimitations.push(
            `romfs hardlink references header offset ${formatHex32(specInfo)}; hardlinks are listed without dereferencing.`,
          );
          entries.push({
            path: logicalPath,
            sourcePath,
            kind: "metadata",
            entryType: "hardlink",
            headerOffset: currentOffset,
            dataOffset: null,
            size: null,
            specInfo,
            executable,
            headerChecksumValid,
            sourceName,
            truncated: false,
            limitations: entryLimitations,
            metadata: {
              kind: "romfs-entry",
              header_offset: currentOffset,
              entry_type: "hardlink",
              spec_info: specInfo,
              executable,
              header_checksum_valid: headerChecksumValid,
              source_name: sourceName,
              ...sourceNameFacts,
            },
          });
        }

        currentOffset = nextOffset;
      }

      for (let i = childDirectories.length - 1; i >= 0; i--) {
        stack.push(childDirectories[i]!);
      }
    }

    return ok(undefined);
  };
  const walked = await walk();
  let stoppedBy: RomfsWalkFailure | undefined = walked.ok
    ? undefined
    : walked.error;
  if (stoppedBy !== undefined) complete = false;
  if (walked.ok && !truncatedHeaderEncountered) {
    const interiorLimitations = await romfsInteriorAccounting({
      start: firstHeaderOffset,
      end: availableLimit,
      claimedExtents,
      paddingCandidates,
      read: options.read,
      checkpoint: options.checkpoint,
    });
    if (interiorLimitations.length > 0) {
      complete = false;
      limitations.push(...interiorLimitations);
    }
  }

  const pathsByHeaderOffset = new Map(
    entries.map((entry) => [entry.headerOffset, entry.path]),
  );
  let invalidHardlinkTargetCount = 0;
  let hardlinkTargetsExhausted = false;
  let targetResolutionLimit: ParseFailureError<"limit"> | undefined;
  const budgetSpentLimitation = `romfs hardlink target was not resolved because expanded paths reached the ${String(maxPathBytes)}-byte path budget; hardlink_target is unknown.`;
  const resolvedEntries = entries.map((entry): RomfsEntry => {
    if (entry.entryType !== "hardlink") return entry;
    const invalidTarget = validateHeaderOffset(
      entry.specInfo,
      firstHeaderOffset,
      fullSize,
      "spec_info",
    );
    const listedTarget =
      invalidTarget === undefined
        ? (pathsByHeaderOffset.get(entry.specInfo) ?? null)
        : null;
    let hardlinkTarget: string | null = null;
    let limitation: string | undefined;
    if (invalidTarget !== undefined) {
      invalidHardlinkTargetCount += 1;
      complete = false;
      limitation = `${invalidTarget.message}; hardlink_target is unknown.`;
    } else if (listedTarget === null) {
      limitation = `romfs hardlink target header ${formatHex32(entry.specInfo)} is not a listed entry; hardlink_target is unknown.`;
    } else if (hardlinkTargetsExhausted) {
      limitation = budgetSpentLimitation;
    } else {
      const targetCharge = Buffer.byteLength(listedTarget, "utf8");
      if (pathBudget.tryCharge(targetCharge)) {
        hardlinkTarget = listedTarget;
      } else {
        hardlinkTargetsExhausted = true;
        complete = false;
        const spentLimit = decodeLimit(
          ROMFS_FORMAT,
          `romfs expanded paths exceed the ${String(maxPathBytes)}-byte path budget`,
          {
            name: ROMFS_PATH_BYTES_LIMIT,
            maximum: maxPathBytes,
            required: pathBudget.used + targetCharge,
          },
          { offset: entry.headerOffset + 4, field: "spec_info" },
        );
        if (stoppedBy === undefined) stoppedBy = spentLimit;
        else targetResolutionLimit = spentLimit;
        limitation = budgetSpentLimitation;
      }
    }
    return {
      ...entry,
      limitations:
        limitation === undefined
          ? entry.limitations
          : [...entry.limitations, limitation],
      metadata: { ...entry.metadata, hardlink_target: hardlinkTarget },
    };
  });

  if (firstNonzeroSpecInfoOffset !== undefined) {
    complete = false;
    limitations.push(
      `romfs contains ${String(nonzeroSpecInfoCount)} file header${nonzeroSpecInfoCount === 1 ? "" : "s"} with nonzero spec_info where the field must be zero; the first observed field is at offset ${formatHex32(firstNonzeroSpecInfoOffset)} and was not interpreted.`,
    );
  }
  if (firstNonzeroSizeOffset !== undefined) {
    complete = false;
    limitations.push(
      `romfs contains ${String(nonzeroSizeCount)} file header${nonzeroSizeCount === 1 ? "" : "s"} with a nonzero size where only regular files and symlinks carry data; the first observed field is at offset ${formatHex32(firstNonzeroSizeOffset)} and was not interpreted.`,
    );
  }
  if (invalidHardlinkTargetCount > 0) {
    limitations.push(
      `romfs contains ${String(invalidHardlinkTargetCount)} invalid hardlink target header pointer${invalidHardlinkTargetCount === 1 ? "" : "s"}.`,
    );
  }
  if (invalidHeaderChecksumCount > 0) {
    limitations.push(
      `romfs contains ${String(invalidHeaderChecksumCount)} file header${invalidHeaderChecksumCount === 1 ? "" : "s"} with an invalid 32-bit word-sum checksum.`,
    );
  }
  if (truncatedHeaderEncountered) {
    limitations.push(
      "romfs directory walk stopped early because a file header extends past the end of the image.",
    );
  }
  if (truncatedFileEncountered) {
    limitations.push(
      "One or more romfs regular files extend past the declared or available image size and cannot be extracted.",
    );
  }
  if (unreadSymlinkEncountered) {
    limitations.push(
      "One or more romfs symlink targets could not be read within bounds.",
    );
  }
  if (stoppedBy !== undefined) {
    limitations.push(
      `romfs directory walk stopped early: ${stoppedBy.message}`,
    );
  }
  if (targetResolutionLimit !== undefined) {
    limitations.push(
      `romfs hardlink target resolution stopped early: ${targetResolutionLimit.message}`,
    );
  }

  return ok({
    metadata: {
      kind: "romfs",
      volume_name: volumeName,
      volume_name_hex: volumeNameHex,
      full_size: fullSize,
      file_size: fileSize,
      trailing_bytes: trailingBytes,
      superblock_checksum: superblockChecksum,
      first_header_offset: firstHeaderOffset,
      directory_count: directoryCount,
      file_count: fileCount,
      symlink_count: symlinkCount,
      hardlink_count: hardlinkCount,
      special_node_count: specialNodeCount,
      invalid_header_checksum_count: invalidHeaderChecksumCount,
    },
    entries: resolvedEntries,
    omissions,
    complete,
    limitations,
    ...(stoppedBy === undefined ? {} : { stoppedBy }),
    ...(targetResolutionLimit === undefined ? {} : { targetResolutionLimit }),
  });
}
