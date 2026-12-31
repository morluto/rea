import { crc32Complement as ubiCrc } from "./crc32Complement.js";

import {
  DEFAULT_UBI_IMAGE_READER_LIMITS,
  type UbiImageReaderLimits,
} from "../artifactReaderLimits.js";
import { readUint32At, readUint64At } from "../binaryContainer.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
  unsupportedInput,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { isStrictUtf8 } from "../strictUtf8.js";

const UBI_EC_MAGIC = "UBI#";
const UBI_VID_MAGIC = "UBI!";
const UBI_HEADER_BYTES = 64;
const UBI_VERSION = 1;
export const UBI_LAYOUT_VOLUME_ID = 0x7fff_efff;
const UBI_MAX_VOLUMES = 128;
const UBI_VTBL_RECORD_BYTES = 172;
const UBI_VOLUME_NAME_MAX = 127;
const UBI_PEB_ALIGNMENT = 512;
export const UBI_MAX_PEB_BYTES =
  DEFAULT_UBI_IMAGE_READER_LIMITS.eraseblock_bytes;
export const UBI_MAX_PEBS = DEFAULT_UBI_IMAGE_READER_LIMITS.eraseblock_count;
export const UBI_MAX_CACHED_EC_HEADERS = 65_536;
export const UBI_MAX_CACHED_GRID_POSITIONS = 65_536;
export const UBI_PEB_SIZE_LIMIT = "UBI eraseblock size";
export const UBI_PEB_COUNT_LIMIT = "UBI eraseblock count";
export const UBI_STATIC_PAYLOAD_CRC_LIMIT = "UBI static payload CRC bytes";
const UBI_SPACING_CHECK_PEBS = 4;
const SCAN_CHUNK_BYTES = 64 * 1024;

const UBI_FORMAT = "ubi-image";
const HEADER_CRC_BYTES = 60;
const VTBL_CRC_BYTES = 168;
const VOLUME_TYPE_DYNAMIC = 1;
const VOLUME_TYPE_STATIC = 2;
const VTBL_AUTORESIZE_FLAG = 0x01;

export const UBI_IMAGE_LIMITATIONS = {
  inventoryScope:
    "UBI image inventory reads erase-counter and volume-identifier headers and the volume table. Volumes are reassembled from their logical eraseblocks; UBIFS and other volume contents are not decoded, data CRCs are verified only for wear-leveling copies that compete with another copy of the same logical eraseblock, and nothing is mounted.",
  corruptPebs:
    "Physical eraseblocks with a bad header magic, version, CRC or size were skipped; corrupt_peb_count records how many.",
  volumeTableDisagreement:
    "The two volume table copies disagree; the first valid copy was used.",
  volumeTableSingleCopy:
    "Only one valid volume table copy was found; the other copy is missing or invalid.",
  ignoredLebs:
    "Logical eraseblocks whose volume has no volume table record, or whose number lies outside their volume, were ignored; ignored_leb_count records how many.",
  missingLebs:
    "A volume with missing logical eraseblocks is inventoried but not reassembled; missing bytes are not invented.",
  invalidStaticSize:
    "A static volume whose eraseblocks disagree on used_ebs, declare zero used_ebs, declare more data than a logical eraseblock holds, or hold less than a full logical eraseblock before the last one, is inventoried but not reassembled.",
  vidRecordMismatch:
    "A volume whose VID headers declare a volume type or data_pad other than its volume table record is inventoried but not reassembled.",
  interruptedCopy:
    "A newer wear-leveling copy of a logical eraseblock failed its data CRC, so the older copy was used.",
  unverifiedCopy:
    "A volume whose logical eraseblock is left with only wear-leveling copies that failed their data CRC is inventoried but not reassembled.",
  lostLebs:
    "A volume whose end cannot be established in an image with corrupt physical eraseblocks (no mapped logical eraseblocks, or a dynamic volume with fewer mapped eraseblocks than reserved_pebs) is inventoried but not reassembled, since the corrupt eraseblocks may have held its data.",
  updateMarker:
    "The volume table marks an interrupted update for this volume; its reassembled bytes may be incomplete.",
} as const;

export type UbiVolumeExtractRefusal =
  | "missing_lebs"
  | "invalid_static_size"
  | "vid_record_mismatch"
  | "unverified_copy"
  | "lost_lebs";

export const ubiVolumeExtractRefusalLimitation = (
  refusal: UbiVolumeExtractRefusal,
): string =>
  ({
    missing_lebs: UBI_IMAGE_LIMITATIONS.missingLebs,
    invalid_static_size: UBI_IMAGE_LIMITATIONS.invalidStaticSize,
    vid_record_mismatch: UBI_IMAGE_LIMITATIONS.vidRecordMismatch,
    unverified_copy: UBI_IMAGE_LIMITATIONS.unverifiedCopy,
    lost_lebs: UBI_IMAGE_LIMITATIONS.lostLebs,
  })[refusal];

export type UbiImageParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

const malformed = (detail: string, offset?: number): UbiImageParseError =>
  malformedInput(UBI_FORMAT, detail, offset === undefined ? {} : { offset });

const hasMagic = (bytes: Uint8Array, at: number, magic: string): boolean =>
  bytes.length >= at + 4 &&
  Buffer.from(bytes.buffer, bytes.byteOffset + at, 4).toString("latin1") ===
    magic;

const isErased = (bytes: Uint8Array): boolean =>
  bytes.every((byte) => byte === 0xff);

interface UbiEcHeader {
  readonly version: number;
  readonly eraseCounter: bigint;
  readonly vidHeaderOffset: number;
  readonly dataOffset: number;
  readonly imageSeq: number;
}

type EcHeaderRead =
  | { readonly state: "valid"; readonly header: UbiEcHeader }
  | { readonly state: "invalid"; readonly reason: string };

const headerDefect = (
  bytes: Uint8Array,
  name: "erase-counter" | "VID",
): string | undefined => {
  const magic = name === "erase-counter" ? UBI_EC_MAGIC : UBI_VID_MAGIC;
  if (bytes.length < UBI_HEADER_BYTES || !hasMagic(bytes, 0, magic))
    return `${name} header magic is absent`;
  const declared = readUint32At(bytes, HEADER_CRC_BYTES, false);
  const computed = ubiCrc(bytes.subarray(0, HEADER_CRC_BYTES));
  return declared === computed
    ? undefined
    : `${name} header CRC mismatch: declared 0x${declared.toString(16)}, computed 0x${computed.toString(16)}`;
};

const readEcHeader = (bytes: Uint8Array): EcHeaderRead => {
  const reason = headerDefect(bytes, "erase-counter");
  if (reason !== undefined) return { state: "invalid", reason };
  return {
    state: "valid",
    header: {
      version: bytes[4] ?? 0,
      eraseCounter: readUint64At(bytes, 8, false),
      vidHeaderOffset: readUint32At(bytes, 16, false),
      dataOffset: readUint32At(bytes, 20, false),
      imageSeq: readUint32At(bytes, 24, false),
    },
  };
};

const unsupportedVersion = (version: number): string =>
  `UBI header version ${String(version)} is unsupported; this reader supports version ${String(UBI_VERSION)} only`;

const truncatedEcHeaderDetail = (fileSize: number): string =>
  `UBI erase-counter header is truncated: the file holds ${String(fileSize)} of its ${String(UBI_HEADER_BYTES)} bytes`;

export type UbiImageRecognition =
  | { readonly state: "recognized" }
  | { readonly state: "refused"; readonly reason: string };

export const recognizeUbiImage = (
  prefix: Uint8Array,
  fileSize: number,
): UbiImageRecognition | undefined => {
  if (!hasMagic(prefix, 0, UBI_EC_MAGIC)) return undefined;
  if (fileSize < UBI_HEADER_BYTES)
    return {
      state: "refused",
      reason: truncatedEcHeaderDetail(fileSize),
    };
  if (prefix.length < UBI_HEADER_BYTES) return { state: "recognized" };
  const read = readEcHeader(prefix);
  if (read.state === "invalid")
    return { state: "refused", reason: `UBI ${read.reason} at offset 0` };
  return read.header.version === UBI_VERSION
    ? { state: "recognized" }
    : { state: "refused", reason: unsupportedVersion(read.header.version) };
};

const parseUbiFirstEcHeader = (
  bytes: Uint8Array,
  fileSize: number,
): Result<UbiEcHeader, UbiImageParseError> => {
  if (fileSize < UBI_HEADER_BYTES) {
    if (!hasMagic(bytes, 0, UBI_EC_MAGIC))
      return err(malformed("erase-counter header magic is absent", 0));
    return err(
      truncatedInput(UBI_FORMAT, truncatedEcHeaderDetail(fileSize), {
        offset: 0,
        field: "erase-counter",
        extent: {
          availableBytes: fileSize,
          requiredBytes: UBI_HEADER_BYTES,
        },
      }),
    );
  }
  const read = readEcHeader(bytes);
  if (read.state === "invalid") return err(malformed(read.reason, 0));
  const { header } = read;
  if (header.version !== UBI_VERSION)
    return err(
      unsupportedInput(UBI_FORMAT, unsupportedVersion(header.version), {
        offset: 4,
        field: "version",
      }),
    );
  if (
    header.vidHeaderOffset < UBI_HEADER_BYTES ||
    header.dataOffset < header.vidHeaderOffset + UBI_HEADER_BYTES ||
    header.dataOffset >= fileSize
  )
    return err(
      malformed(
        `erase-counter header declares vid_hdr_offset ${String(header.vidHeaderOffset)} and data_offset ${String(header.dataOffset)}, which do not fit a ${String(fileSize)}-byte image`,
        16,
      ),
    );
  return ok(header);
};

const ubiPebSearchStart = (first: UbiEcHeader): number =>
  (Math.floor(first.dataOffset / UBI_PEB_ALIGNMENT) + 1) * UBI_PEB_ALIGNMENT;

const imageSeqsAgree = (left: number, right: number): boolean =>
  left === 0 || right === 0 || left === right;

function* ubiEcHeaderOffsets(
  chunk: Uint8Array,
  chunkOffset: number,
  start: number,
  admit: (offset: number) => boolean,
): Generator<{ offset: number; header: UbiEcHeader }, void> {
  const aligned =
    Math.ceil(Math.max(chunkOffset, start) / UBI_PEB_ALIGNMENT) *
    UBI_PEB_ALIGNMENT;
  for (
    let offset = aligned;
    offset + UBI_HEADER_BYTES <= chunkOffset + chunk.length;
    offset += UBI_PEB_ALIGNMENT
  ) {
    const at = offset - chunkOffset;
    if (!admit(offset) || !hasMagic(chunk, at, UBI_EC_MAGIC)) continue;
    const read = readEcHeader(chunk.subarray(at, at + UBI_HEADER_BYTES));
    if (read.state === "valid") yield { offset, header: read.header };
  }
}

const ubiHasMappedSecondPeb = (
  vidBytes: Uint8Array,
  first: UbiEcHeader,
  header: UbiEcHeader,
  pebSize: number,
): boolean => {
  if (
    header.version !== UBI_VERSION ||
    header.vidHeaderOffset !== first.vidHeaderOffset ||
    header.dataOffset !== first.dataOffset ||
    !imageSeqsAgree(first.imageSeq, header.imageSeq)
  )
    return false;
  const minSize = ubiVidMinPebSize(vidBytes, first);
  return minSize > 0 && minSize <= pebSize;
};

const ubiHasValidEcHeader = (bytes: Uint8Array): boolean =>
  readEcHeader(bytes).state === "valid";

const mappedDataEnd = (geometry: UbiGeometry, vid: UbiVidHeader): number =>
  vid.volType === VOLUME_TYPE_STATIC
    ? geometry.dataOffset + vid.dataSize
    : geometry.pebSize - vid.dataPad;

const ubiOffsetInMappedLebData = (
  headerOffset: number,
  geometry: UbiGeometry,
  pebs: readonly UbiPeb[],
): boolean => {
  const pebIndex = Math.floor(headerOffset / geometry.pebSize);
  const inPeb = headerOffset % geometry.pebSize;
  if (inPeb < geometry.dataOffset) return false;
  const peb = pebs[pebIndex];
  if (peb?.state !== "mapped" || peb.vid.volId === UBI_LAYOUT_VOLUME_ID)
    return false;
  return inPeb + UBI_HEADER_BYTES <= mappedDataEnd(geometry, peb.vid);
};

function* ubiPassedOverBoundaryProbes(
  candidateOffset: number,
  geometry: UbiGeometry,
  pebs: readonly UbiPeb[],
  fileSize: number,
): Generator<{ readonly offset: number; readonly knownHeader: boolean }, void> {
  for (
    let offset = candidateOffset;
    offset + UBI_HEADER_BYTES <= fileSize;
    offset += candidateOffset
  ) {
    if (offset % geometry.pebSize === 0) continue;
    if (ubiOffsetInMappedLebData(offset, geometry, pebs)) continue;
    yield { offset, knownHeader: offset === candidateOffset };
  }
}

const ubiSmallerDivisors = (pebSize: number, dataOffset: number): number[] => {
  const units = pebSize / UBI_PEB_ALIGNMENT;
  const sizes: number[] = [];
  for (let d = 1; d * d <= units; d += 1) {
    if (units % d !== 0) continue;
    const high = d === 1 ? 0 : (units / d) * UBI_PEB_ALIGNMENT;
    if (high > dataOffset) sizes.push(high);
    const low = d * UBI_PEB_ALIGNMENT;
    if (low !== high && low < pebSize && low > dataOffset) sizes.push(low);
  }
  return sizes.sort((left, right) => right - left);
};

const ubiCandidateGridOffsets = (
  pebSize: number,
  dataOffset: number,
  admit: (smallerPebSize: number) => boolean = () => true,
): ReadonlySet<number> => {
  const offsets = new Set<number>();
  for (const size of ubiSmallerDivisors(pebSize, dataOffset)) {
    if (!admit(size)) continue;
    for (let offset = size; offset < pebSize; offset += size)
      offsets.add(offset);
  }
  return offsets;
};

const ubiSpacingCheckRange = (
  pebSize: number,
  fileSize: number,
): { readonly start: number; readonly end: number } => ({
  start: pebSize,
  end: Math.min(fileSize, (UBI_SPACING_CHECK_PEBS + 1) * pebSize),
});

const ubiSpacingConflict = (
  pebSize: number,
  headerOffset: number,
): UbiImageParseError =>
  malformed(
    `UBI erase-counter header at offset ${String(headerOffset)} contradicts the ${String(pebSize)}-byte eraseblock size found at the second erase-counter header, so the eraseblock size is ambiguous`,
    headerOffset,
  );

export interface UbiGeometry {
  readonly pebSize: number;
  readonly lebSize: number;
  readonly pebCount: number;
  readonly vidHeaderOffset: number;
  readonly dataOffset: number;
  readonly imageSeq: number;
  readonly headerReadBytes: number;
  readonly volumeTableSlots: number;
}

interface UbiBounds {
  readonly maxPebBytes: number;
  readonly maxAlignedPebBytes: number;
  readonly maxPebs: number;
}

const largestProperDividingPebSize = (fileSize: number): number => {
  if (fileSize % UBI_PEB_ALIGNMENT !== 0) return 0;
  const units = fileSize / UBI_PEB_ALIGNMENT;
  if (units < 2) return 0;
  for (let factor = 2; factor * factor <= units; factor += 1)
    if (units % factor === 0) return (units / factor) * UBI_PEB_ALIGNMENT;
  return UBI_PEB_ALIGNMENT;
};

const ubiWiderPebSizeLimit = (
  maxPebBytes: number,
): ParseFailureError<"limit"> =>
  decodeLimit(
    UBI_FORMAT,
    `UBI image has VID evidence for an eraseblock larger than the ${String(maxPebBytes)}-byte eraseblock limit`,
    { name: UBI_PEB_SIZE_LIMIT, maximum: maxPebBytes },
  );

const ubiGeometry = (
  first: UbiEcHeader,
  nextHeaderOffset: number | null,
  fileSize: number,
  conflictingHeaderOffset: number | null,
  bounds: UbiBounds,
): Result<UbiGeometry, UbiImageParseError> => {
  if (nextHeaderOffset === null)
    return err(
      fileSize > bounds.maxPebBytes
        ? decodeLimit(
            UBI_FORMAT,
            `UBI image has no second erase-counter header within the ${String(bounds.maxPebBytes)}-byte eraseblock limit`,
            { name: UBI_PEB_SIZE_LIMIT, maximum: bounds.maxPebBytes },
          )
        : malformed(
            "UBI image has no second erase-counter header, so its eraseblock size cannot be determined",
          ),
    );
  const pebSize = nextHeaderOffset;
  if (conflictingHeaderOffset !== null)
    return err(ubiSpacingConflict(pebSize, conflictingHeaderOffset));
  if (fileSize % pebSize !== 0)
    return err(
      malformed(
        `UBI image size ${String(fileSize)} is not a multiple of the ${String(pebSize)}-byte eraseblock size found at the second erase-counter header`,
      ),
    );
  const pebCount = fileSize / pebSize;
  if (pebCount > bounds.maxPebs)
    return err(
      decodeLimit(
        UBI_FORMAT,
        `UBI image eraseblock count ${String(pebCount)} exceeds the ${String(bounds.maxPebs)}-eraseblock limit`,
        {
          name: UBI_PEB_COUNT_LIMIT,
          maximum: bounds.maxPebs,
          required: pebCount,
        },
      ),
    );
  const lebSize = pebSize - first.dataOffset;
  return ok({
    pebSize,
    lebSize,
    pebCount,
    vidHeaderOffset: first.vidHeaderOffset,
    dataOffset: first.dataOffset,
    imageSeq: first.imageSeq,
    headerReadBytes: first.vidHeaderOffset + UBI_HEADER_BYTES,
    volumeTableSlots: Math.min(
      UBI_MAX_VOLUMES,
      Math.floor(lebSize / UBI_VTBL_RECORD_BYTES),
    ),
  });
};

const ubiSmallerPebSizes = (geometry: UbiGeometry): number[] =>
  ubiSmallerDivisors(geometry.pebSize, geometry.dataOffset);

const ubiSmallerGridPositionPlausible = (
  bytes: Uint8Array,
  geometry: UbiGeometry,
): boolean => {
  if (bytes.length < geometry.headerReadBytes) return false;
  const ecBytes = bytes.subarray(0, UBI_HEADER_BYTES);
  const vidBytes = bytes.subarray(
    geometry.vidHeaderOffset,
    geometry.vidHeaderOffset + UBI_HEADER_BYTES,
  );
  return (
    (isErased(ecBytes) && isErased(vidBytes)) ||
    hasMagic(ecBytes, 0, UBI_EC_MAGIC) ||
    readVidHeader(vidBytes).state === "valid"
  );
};

const ubiSmallerPebSizePlausible = async (
  ctx: UbiParseContext,
  geometry: UbiGeometry,
  pebs: readonly UbiPeb[],
  smallerPebSize: number,
  tableCopies: readonly [Uint8Array | null, Uint8Array | null],
): Promise<Result<boolean, ParseFailureError<"limit">>> => {
  const lebSize = smallerPebSize - geometry.dataOffset;
  const smaller: UbiGeometry = {
    ...geometry,
    pebSize: smallerPebSize,
    lebSize,
    pebCount: (geometry.pebCount * geometry.pebSize) / smallerPebSize,
    volumeTableSlots: Math.min(
      UBI_MAX_VOLUMES,
      Math.floor(lebSize / UBI_VTBL_RECORD_BYTES),
    ),
  };
  const tableBytes = ubiVolumeTableBytes(smaller);
  const [left, right] = tableCopies;
  const smallerTable = parseUbiVolumeTable(
    [
      left?.subarray(0, tableBytes) ?? null,
      right?.subarray(0, tableBytes) ?? null,
    ],
    smaller,
  );
  if (!smallerTable.ok) return ok(false);
  const staticRecords = new Map<number, UbiVolumeRecord>();
  for (const record of smallerTable.value.records)
    if (record.type === "static") staticRecords.set(record.id, record);
  for (const [index, peb] of pebs.entries()) {
    if (
      peb.state !== "mapped" ||
      peb.vid.volType !== VOLUME_TYPE_STATIC ||
      peb.vid.volId === UBI_LAYOUT_VOLUME_ID
    )
      continue;
    const record = staticRecords.get(peb.vid.volId);
    if (
      record === undefined ||
      peb.vid.lnum >= record.reservedPebs ||
      peb.vid.dataPad !== record.dataPad ||
      peb.vid.dataSize <= lebSize - peb.vid.dataPad
    )
      continue;
    const offset = index * geometry.pebSize + geometry.dataOffset;
    if (offset + peb.vid.dataSize > ctx.fileSize) continue;
    const matches = await verifyUbiPayload(ctx, offset, peb.vid);
    if (!matches.ok) return matches;
    if (matches.value) return ok(false);
  }
  return ok(true);
};

const ubiAmbiguousPebSize = (
  geometry: UbiGeometry,
  smallerPebSize: number,
): UbiImageParseError =>
  malformed(
    `UBI image also fits a ${String(smallerPebSize)}-byte eraseblock size, because every header position on that grid between the ${String(geometry.pebSize)}-byte eraseblocks is erased or holds a damaged UBI header, so the eraseblock size is ambiguous`,
  );

export interface UbiVidHeader {
  readonly volType: number;
  readonly copyFlag: number;
  readonly compat: number;
  readonly volId: number;
  readonly lnum: number;
  readonly dataSize: number;
  readonly usedEbs: number;
  readonly dataPad: number;
  readonly dataCrc: number;
  readonly sqnum: bigint;
}

export interface UbiPebEcFacts {
  readonly eraseCounter: bigint;
  readonly imageSeq: number;
}

export type UbiPeb =
  | { readonly state: "erased" }
  | {
      readonly state: "free";
      readonly eraseCounter: bigint;
      readonly imageSeq: number;
    }
  | {
      readonly state: "corrupt";
      readonly reason: string;
      readonly ec: UbiPebEcFacts | null;
      readonly vidMinPebSize?: number;
      readonly spanningStaticVid?: UbiVidHeader;
    }
  | {
      readonly state: "mapped";
      readonly eraseCounter: bigint;
      readonly imageSeq: number;
      readonly vid: UbiVidHeader;
    };

type VidHeaderRead =
  | { readonly state: "valid"; readonly vid: UbiVidHeader }
  | { readonly state: "invalid"; readonly reason: string };

const readVidHeader = (vidBytes: Uint8Array): VidHeaderRead => {
  const reason = headerDefect(vidBytes, "VID");
  if (reason !== undefined) return { state: "invalid", reason };
  if ((vidBytes[4] ?? 0) !== UBI_VERSION)
    return { state: "invalid", reason: unsupportedVersion(vidBytes[4] ?? 0) };
  return {
    state: "valid",
    vid: {
      volType: vidBytes[5] ?? 0,
      copyFlag: vidBytes[6] ?? 0,
      compat: vidBytes[7] ?? 0,
      volId: readUint32At(vidBytes, 8, false),
      lnum: readUint32At(vidBytes, 12, false),
      dataSize: readUint32At(vidBytes, 20, false),
      usedEbs: readUint32At(vidBytes, 24, false),
      dataPad: readUint32At(vidBytes, 28, false),
      dataCrc: readUint32At(vidBytes, 32, false),
      sqnum: readUint64At(vidBytes, 40, false),
    },
  };
};

const isVolumeType = (volType: number): boolean =>
  volType === VOLUME_TYPE_DYNAMIC || volType === VOLUME_TYPE_STATIC;

const ubiVidMinPebSize = (vidBytes: Uint8Array, ec: UbiEcHeader): number => {
  const read = readVidHeader(vidBytes.subarray(0, UBI_HEADER_BYTES));
  if (read.state === "invalid" || !isVolumeType(read.vid.volType)) return 0;
  const { dataPad, dataSize } = read.vid;
  return ec.dataOffset + dataPad + Math.max(dataSize, 1);
};

export const classifyUbiPeb = (
  bytes: Uint8Array,
  index: number,
  geometry: UbiGeometry,
): Result<UbiPeb, UbiImageParseError> => {
  const ecBytes = bytes.subarray(0, UBI_HEADER_BYTES);
  const vidBytes = bytes.subarray(
    geometry.vidHeaderOffset,
    geometry.vidHeaderOffset + UBI_HEADER_BYTES,
  );
  if (isErased(ecBytes))
    return ok(
      !isErased(vidBytes)
        ? {
            state: "corrupt",
            reason: "erased erase-counter header before a written VID header",
            ec: null,
          }
        : !isErased(bytes)
          ? {
              state: "corrupt",
              reason: "erased headers before written eraseblock bytes",
              ec: null,
            }
          : { state: "erased" },
    );
  const ec = readEcHeader(ecBytes);
  if (ec.state === "invalid")
    return ok({ state: "corrupt", reason: ec.reason, ec: null });
  if (ec.header.version !== UBI_VERSION)
    return ok({
      state: "corrupt",
      reason: unsupportedVersion(ec.header.version),
      ec: null,
    });
  if (
    ec.header.vidHeaderOffset !== geometry.vidHeaderOffset ||
    ec.header.dataOffset !== geometry.dataOffset
  )
    return err(
      malformed(
        `UBI eraseblock ${String(index)} declares vid_hdr_offset ${String(ec.header.vidHeaderOffset)} and data_offset ${String(ec.header.dataOffset)}, which differ from eraseblock 0`,
        index * geometry.pebSize,
      ),
    );
  const { eraseCounter, imageSeq } = ec.header;
  if (isErased(vidBytes)) return ok({ state: "free", eraseCounter, imageSeq });
  const facts: UbiPebEcFacts = { eraseCounter, imageSeq };
  const read = readVidHeader(vidBytes);
  if (read.state === "invalid")
    return ok({ state: "corrupt", reason: read.reason, ec: facts });
  const { vid } = read;
  if (
    !isVolumeType(vid.volType) ||
    vid.dataPad >= geometry.lebSize ||
    vid.dataSize > geometry.lebSize - vid.dataPad
  )
    return ok({
      state: "corrupt",
      reason: `VID header declares vol_type ${String(vid.volType)}, data_size ${String(vid.dataSize)} and data_pad ${String(vid.dataPad)}, which do not fit a ${String(geometry.lebSize)}-byte logical eraseblock`,
      ec: facts,
      ...(isVolumeType(vid.volType)
        ? {
            vidMinPebSize:
              geometry.dataOffset + vid.dataPad + Math.max(vid.dataSize, 1),
          }
        : {}),
      ...(vid.volType === VOLUME_TYPE_STATIC &&
      vid.volId !== UBI_LAYOUT_VOLUME_ID &&
      vid.dataSize > geometry.lebSize
        ? { spanningStaticVid: vid }
        : {}),
    });
  return ok({ state: "mapped", eraseCounter, imageSeq, vid });
};

const pebEcFacts = (peb: UbiPeb): UbiPebEcFacts | null =>
  peb.state === "corrupt" ? peb.ec : peb.state === "erased" ? null : peb;

/**
 * Linux attach-time checks across classified PEBs. Every nonzero image_seq
 * must agree (zero is unspecified), and two copies of one LEB must not share
 * a sqnum, since neither is then newer. Returns the geometry with the agreed
 * image sequence, or 0 when every PEB declares 0.
 */
const checkUbiPebs = (
  geometry: UbiGeometry,
  pebs: readonly UbiPeb[],
): Result<UbiGeometry, UbiImageParseError> => {
  let imageSeq = 0;
  const sqnums = new Map<string, number>();
  for (const [index, peb] of pebs.entries()) {
    const ec = pebEcFacts(peb);
    if (ec === null) continue;
    if (!imageSeqsAgree(imageSeq, ec.imageSeq))
      return err(
        malformed(
          `UBI eraseblock ${String(index)} declares image_seq ${String(ec.imageSeq)}, which differs from image_seq ${String(imageSeq)} of earlier eraseblocks`,
          index * geometry.pebSize,
        ),
      );
    if (imageSeq === 0) imageSeq = ec.imageSeq;
    if (peb.state !== "mapped") continue;
    const { volId, lnum, sqnum } = peb.vid;
    const key = `${String(volId)}/${String(lnum)}/${String(sqnum)}`;
    const other = sqnums.get(key);
    if (other !== undefined)
      return err(
        malformed(
          `UBI eraseblocks ${String(other)} and ${String(index)} both hold LEB ${String(lnum)} of volume ${String(volId)} with sqnum ${String(sqnum)}, so neither copy is newer`,
          index * geometry.pebSize,
        ),
      );
    sqnums.set(key, index);
  }
  return ok({ ...geometry, imageSeq });
};

export interface UbiVolumeRecord {
  readonly id: number;
  readonly reservedPebs: number;
  readonly alignment: number;
  readonly dataPad: number;
  readonly type: "dynamic" | "static";
  readonly updateMarker: boolean;
  readonly name: string;
  readonly nameBytesHex: string | null;
  readonly flags: number;
  readonly autoresize: boolean;
}

interface UbiVolumeTableReservedBytes {
  readonly record: number;
  readonly count: number;
  readonly firstOffset: number;
}

type VolumeTableCopy =
  | {
      readonly valid: true;
      readonly records: readonly UbiVolumeRecord[];
      readonly reservedBytes: UbiVolumeTableReservedBytes | null;
    }
  | { readonly valid: false; readonly reason: string };

const decodeVolumeFlags = (
  flags = 0,
): Pick<UbiVolumeRecord, "flags" | "autoresize"> => ({
  flags,
  autoresize: (flags & VTBL_AUTORESIZE_FLAG) !== 0,
});

const decodeVolumeName = (
  bytes: Uint8Array,
): Pick<UbiVolumeRecord, "name" | "nameBytesHex"> => {
  const stored = Buffer.from(bytes);
  return {
    name: stored.toString("utf8"),
    nameBytesHex: isStrictUtf8(stored) ? null : stored.toString("hex"),
  };
};

const storedVolumeName = (
  record: Uint8Array,
  nameLength: number,
): Uint8Array | null =>
  nameLength === 0 ||
  nameLength > UBI_VOLUME_NAME_MAX ||
  record.subarray(16, 17 + nameLength).indexOf(0) !== nameLength
    ? null
    : record.subarray(16, 16 + nameLength);

const parseVolumeTableCopy = (
  bytes: Uint8Array,
  geometry: UbiGeometry,
): VolumeTableCopy => {
  const records: UbiVolumeRecord[] = [];
  const namedIds = new Map<string, number>();
  let reservedBytes: {
    record: number;
    count: number;
    firstOffset: number;
  } | null = null;
  const empty = new Uint8Array(VTBL_CRC_BYTES);
  const emptyCrc = ubiCrc(empty);
  for (let id = 0; id < geometry.volumeTableSlots; id += 1) {
    const record = bytes.subarray(
      id * UBI_VTBL_RECORD_BYTES,
      (id + 1) * UBI_VTBL_RECORD_BYTES,
    );
    if (record.length < UBI_VTBL_RECORD_BYTES)
      return { valid: false, reason: `record ${String(id)} is truncated` };
    const crc = readUint32At(record, VTBL_CRC_BYTES, false);
    if (crc !== ubiCrc(record.subarray(0, VTBL_CRC_BYTES)))
      return { valid: false, reason: `record ${String(id)} CRC mismatch` };
    const reservedPebs = readUint32At(record, 0, false);
    if (reservedPebs === 0) {
      if (
        crc !== emptyCrc ||
        !record.subarray(0, VTBL_CRC_BYTES).every((byte) => byte === 0)
      )
        return {
          valid: false,
          reason: `empty record ${String(id)} is not all zero`,
        };
      continue;
    }
    const alignment = readUint32At(record, 4, false);
    const dataPad = readUint32At(record, 8, false);
    const volType = record[12] ?? 0;
    const updateMarker = record[13] ?? 0;
    const name = storedVolumeName(
      record,
      ((record[14] ?? 0) << 8) | (record[15] ?? 0),
    );
    if (
      (volType !== VOLUME_TYPE_DYNAMIC && volType !== VOLUME_TYPE_STATIC) ||
      updateMarker > 1 ||
      alignment === 0 ||
      alignment > geometry.lebSize ||
      dataPad !== geometry.lebSize % alignment ||
      name === null
    )
      return {
        valid: false,
        reason: `record ${String(id)} declares fields outside the UBI layout`,
      };
    const nameKey = Buffer.from(name).toString("hex");
    const sameNameId = namedIds.get(nameKey);
    if (sameNameId !== undefined)
      return {
        valid: false,
        reason: `records ${String(sameNameId)} and ${String(id)} have the same name`,
      };
    namedIds.set(nameKey, id);

    const reserved = record.subarray(145, VTBL_CRC_BYTES);
    for (let offset = 0; offset < reserved.length; offset += 1) {
      if (reserved[offset] === 0) continue;
      if (reservedBytes === null) {
        reservedBytes = { record: id, count: 1, firstOffset: 145 + offset };
      } else {
        reservedBytes.count += 1;
      }
    }
    records.push({
      id,
      reservedPebs,
      alignment,
      dataPad,
      type: volType === VOLUME_TYPE_STATIC ? "static" : "dynamic",
      updateMarker: updateMarker === 1,
      ...decodeVolumeName(name),
      ...decodeVolumeFlags(record[144]),
    });
  }
  return { valid: true, records, reservedBytes };
};

const ubiVolumeTableBytes = (geometry: UbiGeometry): number =>
  geometry.volumeTableSlots * UBI_VTBL_RECORD_BYTES;

export interface UbiVolumeTable {
  readonly records: readonly UbiVolumeRecord[];
  readonly copiesFound: number;
  readonly copiesValid: number;
  readonly copiesAgree: boolean | null;
  readonly sourceLnum: 0 | 1;
  readonly reservedBytes: UbiVolumeTableReservedBytes | null;
  readonly limitations: readonly string[];
}

const parseUbiVolumeTable = (
  copies: readonly [Uint8Array | null, Uint8Array | null],
  geometry: UbiGeometry,
): Result<UbiVolumeTable, UbiImageParseError> => {
  const parsed = copies.map((bytes) =>
    bytes === null ? null : parseVolumeTableCopy(bytes, geometry),
  );
  const copiesFound = parsed.filter((copy) => copy !== null).length;
  const chosen = parsed.find((copy) => copy?.valid === true);
  if (chosen === undefined) {
    const reasons = parsed
      .map((copy, lnum) =>
        copy === null
          ? `copy ${String(lnum)} is missing`
          : copy.valid
            ? null
            : `copy ${String(lnum)}: ${copy.reason}`,
      )
      .filter((reason) => reason !== null);
    return err(
      malformed(`UBI image has no valid volume table (${reasons.join("; ")})`),
    );
  }
  const copiesValid = parsed.filter((copy) => copy?.valid === true).length;
  const [left, right] = copies;
  const copiesAgree =
    copiesValid === 2 && left !== null && right !== null
      ? Buffer.from(left).equals(Buffer.from(right))
      : null;
  let autoresizeId: number | undefined;
  for (const record of chosen.records) {
    if (!record.autoresize) continue;
    if (autoresizeId !== undefined)
      return err(
        malformed(
          `UBI volumes ${String(autoresizeId)} and ${String(record.id)} both request automatic resizing`,
        ),
      );
    autoresizeId = record.id;
  }
  return ok({
    records: chosen.records,
    copiesFound,
    copiesValid,
    copiesAgree,
    sourceLnum: chosen === parsed[0] ? 0 : 1,
    reservedBytes: chosen.reservedBytes,
    limitations: [
      ...(copiesValid < 2 ? [UBI_IMAGE_LIMITATIONS.volumeTableSingleCopy] : []),
      ...(copiesAgree === false
        ? [UBI_IMAGE_LIMITATIONS.volumeTableDisagreement]
        : []),
      ...(chosen.reservedBytes === null
        ? []
        : [
            `Volume table record ${String(chosen.reservedBytes.record)} has ${String(chosen.reservedBytes.count)} nonzero byte(s) in its reserved padding, the first at record offset ${String(chosen.reservedBytes.firstOffset)}; those bytes are not interpreted.`,
          ]),
    ],
  });
};

export interface UbiLebRange {
  readonly lnum: number;
  readonly peb: number;
  readonly offset: number;
  readonly length: number;
}

export interface UbiVolume extends UbiVolumeRecord {
  readonly path: string;
  readonly usableLebSize: number;
  readonly usedEbs: number | null;
  readonly mappedLebCount: number;
  readonly staleLebCopyCount: number;
  readonly missingLebCount: number;
  readonly firstMissingLeb: number | null;
  readonly dataBytes: number | null;
  readonly ranges: readonly UbiLebRange[];
  readonly extractRefusal: UbiVolumeExtractRefusal | null;
  readonly limitations: readonly string[];
}

export interface UbiImage {
  readonly geometry: UbiGeometry;
  readonly mappedPebCount: number;
  readonly freePebCount: number;
  readonly coverage: "complete" | "unknown";
  readonly erasedPebCount: number;
  readonly corruptPebCount: number;
  readonly layoutPebCount: number;
  readonly staleLebCopyCount: number;
  readonly interruptedCopyCount: number;
  readonly ignoredLebCount: number;
  readonly trailingDataPebCount: number;
  readonly minEraseCounter: number | null;
  readonly maxEraseCounter: number | null;
  readonly volumeTable: UbiVolumeTable;
  readonly volumes: readonly UbiVolume[];
  readonly limitations: readonly string[];
}

interface WinningLeb {
  readonly peb: number;
  readonly vid: UbiVidHeader;
  readonly unverified: boolean;
}

const ubiCopiesToVerify = (pebs: readonly UbiPeb[]): number[] => {
  const copies = new Map<string, number>();
  const key = (vid: UbiVidHeader): string =>
    `${String(vid.volId)}/${String(vid.lnum)}`;
  for (const peb of pebs)
    if (peb.state === "mapped")
      copies.set(key(peb.vid), (copies.get(key(peb.vid)) ?? 0) + 1);
  const indices: number[] = [];
  pebs.forEach((peb, index) => {
    if (
      peb.state === "mapped" &&
      peb.vid.copyFlag !== 0 &&
      (copies.get(key(peb.vid)) ?? 0) > 1
    )
      indices.push(index);
  });
  return indices;
};

const winningLebs = (
  pebs: readonly UbiPeb[],
  verifiedCopies: ReadonlySet<number>,
): {
  readonly lebs: Map<number, Map<number, WinningLeb>>;
  readonly stale: Map<number, number>;
  readonly interrupted: number;
} => {
  const lebs = new Map<number, Map<number, WinningLeb>>();
  const stale = new Map<number, number>();
  let interrupted = 0;
  pebs.forEach((peb, index) => {
    if (peb.state !== "mapped") return;
    const { vid } = peb;
    const volume = lebs.get(vid.volId) ?? new Map<number, WinningLeb>();
    lebs.set(vid.volId, volume);
    const current = volume.get(vid.lnum);
    const candidate = { peb: index, vid, unverified: false };
    if (current === undefined) {
      volume.set(vid.lnum, candidate);
      return;
    }
    stale.set(vid.volId, (stale.get(vid.volId) ?? 0) + 1);
    const [newer, older] =
      vid.sqnum > current.vid.sqnum
        ? [candidate, current]
        : [current, candidate];
    const winner =
      newer.vid.copyFlag !== 0 && !verifiedCopies.has(newer.peb)
        ? older
        : newer;
    if (winner === older) interrupted += 1;
    volume.set(vid.lnum, {
      ...winner,
      unverified: winner.vid.copyFlag !== 0 && !verifiedCopies.has(winner.peb),
    });
  });
  return { lebs, stale, interrupted };
};

const isValidLayoutVid = (
  vid: UbiVidHeader,
  geometry: UbiGeometry,
  tableBytes: number,
): boolean =>
  vid.volType === VOLUME_TYPE_DYNAMIC &&
  vid.dataPad === 0 &&
  geometry.lebSize - vid.dataPad >= tableBytes &&
  (vid.copyFlag === 0 || vid.dataSize >= tableBytes);

const ubiLayoutVolumePebs = (
  pebs: readonly UbiPeb[],
  verifiedCopies: ReadonlySet<number>,
  geometry: UbiGeometry,
): readonly [number | null, number | null] => {
  const layout = winningLebs(pebs, verifiedCopies).lebs.get(
    UBI_LAYOUT_VOLUME_ID,
  );
  const tableBytes = ubiVolumeTableBytes(geometry);
  const usable = (lnum: 0 | 1): number | null => {
    const winner = layout?.get(lnum);
    return winner === undefined ||
      winner.unverified ||
      !isValidLayoutVid(winner.vid, geometry, tableBytes)
      ? null
      : winner.peb;
  };
  return [usable(0), usable(1)];
};

const volumePath = (name: string, id: number, used: Set<string>): string => {
  const stem =
    name.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^\.+/u, "") ||
    `volume-${String(id)}`;
  let candidate = stem;
  for (let suffix = 1; used.has(candidate); suffix += 1)
    candidate = `${stem}-${String(suffix)}`;
  used.add(candidate);
  return `volumes/${candidate}`;
};

const assembleVolume = (
  record: UbiVolumeRecord,
  lebs: ReadonlyMap<number, WinningLeb>,
  staleLebCopyCount: number,
  geometry: UbiGeometry,
  path: string,
  corruptPebsPresent: boolean,
): { readonly volume: UbiVolume; readonly ignored: number } => {
  const usableLebSize = geometry.lebSize - record.dataPad;
  const inRange = [...lebs.entries()]
    .filter(([lnum]) => lnum < record.reservedPebs)
    .sort(([left], [right]) => left - right);
  let ignored = lebs.size - inRange.length;
  const lost =
    corruptPebsPresent &&
    (record.type === "dynamic"
      ? inRange.length < record.reservedPebs
      : inRange.length === 0);
  const usedEbsValues = new Set(inRange.map(([, leb]) => leb.vid.usedEbs));
  const usedEbs =
    record.type === "static"
      ? usedEbsValues.size === 0
        ? lost
          ? null
          : 0
        : usedEbsValues.size === 1
          ? [...usedEbsValues][0]!
          : null
      : null;
  const vidType =
    record.type === "static" ? VOLUME_TYPE_STATIC : VOLUME_TYPE_DYNAMIC;
  let refusal: UbiVolumeExtractRefusal | null = inRange.some(
    ([, leb]) =>
      leb.vid.volType !== vidType || leb.vid.dataPad !== record.dataPad,
  )
    ? "vid_record_mismatch"
    : inRange.some(([, leb]) => leb.unverified)
      ? "unverified_copy"
      : lost
        ? "lost_lebs"
        : null;
  let contentLebs: number;
  if (record.type === "static") {
    const lastLnum = (usedEbs ?? 0) - 1;
    if (
      refusal === null &&
      (usedEbs === null ||
        (usedEbs === 0 && inRange.length > 0) ||
        usedEbs > record.reservedPebs ||
        inRange.some(
          ([lnum, leb]) =>
            leb.vid.dataSize > usableLebSize ||
            (lnum < lastLnum && leb.vid.dataSize !== usableLebSize),
        ))
    )
      refusal = "invalid_static_size";
    contentLebs = usedEbs ?? 0;
    const beyond = inRange.filter(([lnum]) => lnum >= contentLebs).length;
    ignored += refusal === null ? beyond : 0;
  } else {
    contentLebs = inRange.length === 0 ? 0 : inRange.at(-1)![0] + 1;
  }
  const ranges: UbiLebRange[] = [];
  let missingLebCount = 0;
  let firstMissingLeb: number | null = null;
  const gapSpan = Math.min(contentLebs, record.reservedPebs);
  let expected = 0;
  for (const [lnum, leb] of inRange) {
    if (lnum >= gapSpan) break;
    if (lnum > expected) {
      missingLebCount += lnum - expected;
      firstMissingLeb ??= expected;
    }
    expected = lnum + 1;
    if (refusal === null) {
      ranges.push({
        lnum,
        peb: leb.peb,
        offset: leb.peb * geometry.pebSize + geometry.dataOffset,
        length: record.type === "static" ? leb.vid.dataSize : usableLebSize,
      });
    }
  }
  if (expected < gapSpan) {
    missingLebCount += gapSpan - expected;
    firstMissingLeb ??= expected;
  }
  if (refusal === null && missingLebCount > 0) refusal = "missing_lebs";
  const dataBytes =
    refusal === null
      ? ranges.reduce((total, range) => total + range.length, 0)
      : null;
  return {
    ignored,
    volume: {
      id: record.id,
      name: record.name,
      nameBytesHex: record.nameBytesHex,
      path,
      type: record.type,
      reservedPebs: record.reservedPebs,
      alignment: record.alignment,
      dataPad: record.dataPad,
      updateMarker: record.updateMarker,
      flags: record.flags,
      autoresize: record.autoresize,
      usableLebSize,
      usedEbs,
      mappedLebCount: inRange.length,
      staleLebCopyCount,
      missingLebCount,
      firstMissingLeb,
      dataBytes,
      ranges: refusal === null ? ranges : [],
      extractRefusal: refusal,
      limitations: [
        ...(refusal === null
          ? []
          : [ubiVolumeExtractRefusalLimitation(refusal)]),
        ...(record.updateMarker ? [UBI_IMAGE_LIMITATIONS.updateMarker] : []),
      ],
    },
  };
};

const counterRange = (
  pebs: readonly UbiPeb[],
): { readonly min: number | null; readonly max: number | null } => {
  let min: bigint | null = null;
  let max: bigint | null = null;
  for (const peb of pebs) {
    const ec = pebEcFacts(peb);
    if (ec === null) continue;
    if (min === null || ec.eraseCounter < min) min = ec.eraseCounter;
    if (max === null || ec.eraseCounter > max) max = ec.eraseCounter;
  }
  const safe = (value: bigint | null): number | null =>
    value === null || value > BigInt(Number.MAX_SAFE_INTEGER)
      ? null
      : Number(value);
  return { min: safe(min), max: safe(max) };
};

const assembleUbiImage = (
  geometry: UbiGeometry,
  { pebs, writtenFree, trailingData }: UbiVerifiedBodies,
  volumeTable: UbiVolumeTable,
  verifiedCopies: ReadonlySet<number>,
): UbiImage => {
  const { lebs, stale, interrupted } = winningLebs(pebs, verifiedCopies);
  const used = new Set<string>();
  let ignoredLebCount = 0;
  const known = new Set(volumeTable.records.map((record) => record.id));
  for (const [volId, volume] of lebs)
    if (volId !== UBI_LAYOUT_VOLUME_ID && !known.has(volId))
      ignoredLebCount += volume.size;
  const stateCounts = { mapped: 0, free: 0, erased: 0, corrupt: 0 };
  let layoutPebCount = 0;
  for (const peb of pebs) {
    stateCounts[peb.state] += 1;
    if (peb.state === "mapped" && peb.vid.volId === UBI_LAYOUT_VOLUME_ID)
      layoutPebCount += 1;
  }
  const corruptPebCount = stateCounts.corrupt;
  const volumes = volumeTable.records.map((record) => {
    const assembled = assembleVolume(
      record,
      lebs.get(record.id) ?? new Map(),
      stale.get(record.id) ?? 0,
      geometry,
      volumePath(record.name, record.id, used),
      corruptPebCount > 0,
    );
    ignoredLebCount += assembled.ignored;
    return assembled.volume;
  });
  const unaccounted: string[] = [];
  if (corruptPebCount > 0) unaccounted.push(UBI_IMAGE_LIMITATIONS.corruptPebs);
  if (writtenFree !== null)
    unaccounted.push(
      `${String(writtenFree.count)} free physical eraseblock(s) hold bytes after an erased VID header, the first in the eraseblock at offset ${String(writtenFree.firstOffset)}. No volume maps them, so they were not inventoried.`,
    );
  if (trailingData !== null)
    unaccounted.push(
      `${String(trailingData.count)} physical eraseblock(s) hold unexpected bytes after a static payload or in data_pad padding, first at offset ${String(trailingData.firstOffset)}. Those bytes are outside the extracted volumes.`,
    );
  const coverage = new CoverageAccumulator().recordComplete();
  if (
    volumeTable.copiesAgree === false ||
    unaccounted.length > 0 ||
    volumeTable.reservedBytes !== null
  )
    coverage.merge("unknown");
  const { min, max } = counterRange(pebs);
  return {
    geometry,
    mappedPebCount: stateCounts.mapped,
    freePebCount: stateCounts.free,
    coverage: coverage.finalizeCompleteOrUnknown(),
    erasedPebCount: stateCounts.erased,
    corruptPebCount,
    layoutPebCount,
    staleLebCopyCount: [...stale.values()].reduce(
      (total, value) => total + value,
      0,
    ),
    interruptedCopyCount: interrupted,
    ignoredLebCount,
    trailingDataPebCount: trailingData?.count ?? 0,
    minEraseCounter: min,
    maxEraseCounter: max,
    volumeTable,
    volumes,
    limitations: [
      ...volumeTable.limitations,
      ...unaccounted,
      ...(ignoredLebCount > 0 ? [UBI_IMAGE_LIMITATIONS.ignoredLebs] : []),
      ...(interrupted > 0 ? [UBI_IMAGE_LIMITATIONS.interruptedCopy] : []),
      ...new Set(volumes.flatMap((volume) => volume.limitations)),
    ],
  };
};

interface UbiFallbackCandidate {
  readonly image: UbiImage;
  readonly minNeededPebBytes: number;
}

type UbiPebCandidateVerdict =
  | { readonly state: "accept"; readonly image: UbiImage }
  | {
      readonly state: "retry";
      readonly error: UbiImageParseError;
      readonly fallback?: UbiFallbackCandidate;
    }
  | { readonly state: "reject"; readonly error: UbiImageParseError }
  | {
      readonly state: "stop";
      readonly error:
        | ParseFailureError<"limit">
        | ParseFailureError<"truncated">;
    };

interface UbiPebCandidateCheck {
  readonly geometry: UbiGeometry;
  readonly pebs: readonly UbiPeb[];
  readonly tableCopies: readonly [Uint8Array | null, Uint8Array | null];
  readonly verifiedCopies: ReadonlySet<number>;
  readonly pebError: UbiImageParseError | null;
  readonly smallerGridError: UbiImageParseError | null;
  readonly passedOverHeaderOffset?: number | null;
}

const judgeUbiPebCandidate = async (
  ctx: UbiParseContext,
  {
    geometry,
    pebs,
    tableCopies,
    verifiedCopies,
    pebError,
    smallerGridError,
    passedOverHeaderOffset = null,
  }: UbiPebCandidateCheck,
): Promise<UbiPebCandidateVerdict> => {
  if (smallerGridError !== null)
    return { state: "reject", error: smallerGridError };
  const table = parseUbiVolumeTable(tableCopies, geometry);
  if (!table.ok) return { state: "retry", error: pebError ?? table.error };
  const errorOffset = pebError?.failure.offset;
  let undersized = -1;
  let minUndersizedPebBytes: number | null = null;
  for (const [index, peb] of pebs.entries()) {
    if (
      peb.state !== "corrupt" ||
      peb.vidMinPebSize === undefined ||
      peb.vidMinPebSize <= geometry.pebSize
    )
      continue;
    if (pebError !== null) {
      if (errorOffset === undefined) continue;
      const distance = errorOffset - index * geometry.pebSize;
      if (distance < geometry.pebSize || distance >= peb.vidMinPebSize)
        continue;
    }
    if (undersized === -1) undersized = index;
    if (
      minUndersizedPebBytes === null ||
      peb.vidMinPebSize < minUndersizedPebBytes
    )
      minUndersizedPebBytes = peb.vidMinPebSize;
  }
  if (pebError !== null) {
    if (minUndersizedPebBytes !== null) {
      recordRetryVidNeed(ctx, minUndersizedPebBytes);
      return { state: "retry", error: pebError };
    }
    let blockedByPebLimit = false;
    for (const [index, peb] of pebs.entries()) {
      if (peb.state !== "corrupt" || peb.spanningStaticVid === undefined)
        continue;
      const vid = peb.spanningStaticVid;
      const offset = index * geometry.pebSize + geometry.dataOffset;
      if (offset + vid.dataSize > ctx.fileSize) continue;
      const needed = geometry.dataOffset + vid.dataSize + vid.dataPad;
      if (needed > ctx.maxPebBytes) {
        if (canUnsearchedGridSatisfy(ctx, needed)) blockedByPebLimit = true;
        continue;
      }
      const matches = await verifyUbiPayload(ctx, offset, vid);
      if (!matches.ok) return { state: "stop", error: matches.error };
      if (matches.value) {
        recordRetryVidNeed(ctx, needed);
        return { state: "retry", error: pebError };
      }
    }
    if (blockedByPebLimit)
      return { state: "stop", error: ubiWiderPebSizeLimit(ctx.maxPebBytes) };
    return { state: "reject", error: pebError };
  }
  if (passedOverHeaderOffset !== null)
    return {
      state: "retry",
      error: ubiSpacingConflict(geometry.pebSize, passedOverHeaderOffset),
    };
  const verifiedPebs = await verifyUbiPebBodies(ctx, geometry, pebs);
  if (!verifiedPebs.ok) return { state: "stop", error: verifiedPebs.error };
  const image = assembleUbiImage(
    geometry,
    verifiedPebs.value,
    table.value,
    verifiedCopies,
  );
  if (undersized !== -1 && minUndersizedPebBytes !== null) {
    const peb = pebs[undersized];
    const needed = peb?.state === "corrupt" ? (peb.vidMinPebSize ?? 0) : 0;
    return {
      state: "retry",
      error: malformed(
        `UBI eraseblock ${String(undersized)} has a valid VID header that needs a ${String(needed)}-byte eraseblock, larger than ${String(geometry.pebSize)} bytes`,
        undersized * geometry.pebSize,
      ),
      fallback: { image, minNeededPebBytes: minUndersizedPebBytes },
    };
  }
  return { state: "accept", image };
};

export type UbiImageRead = (
  offset: number,
  length: number,
) => Promise<Uint8Array> | Uint8Array;

export interface UbiErasedBodyVerificationStats {
  readonly erasedRangeCount: number;
  readonly nonErasedOffsetCount: number;
  readonly rangeWalkSteps: number;
}

export interface UbiEcHeaderCacheStats {
  readonly cachedHeaderCount: number;
  readonly ecHeaderScanEnd: number;
  readonly cacheCapped: boolean;
}

export interface UbiSmallerGridCacheStats {
  readonly cachedPositionCount: number;
}

export interface ParseUbiImageOptions {
  readonly limits?: UbiImageReaderLimits;
  readonly checkpoint?: (yieldControl: boolean) => Promise<void> | void;
  readonly onErasedBodyVerification?: (
    stats: UbiErasedBodyVerificationStats,
  ) => void;
  readonly onEcHeaderCacheStats?: (stats: UbiEcHeaderCacheStats) => void;
  readonly onSmallerGridCacheStats?: (stats: UbiSmallerGridCacheStats) => void;
}

interface UbiErasedRange {
  readonly start: number;
  readonly end: number;
}

const recordRetryVidNeed = (ctx: UbiParseContext, needed: number): void => {
  if (ctx.minRetryVidPebBytes === null || needed < ctx.minRetryVidPebBytes)
    ctx.minRetryVidPebBytes = needed;
};

const canUnsearchedGridSatisfy = (
  ctx: UbiParseContext,
  needed: number | null,
): boolean =>
  needed !== null &&
  ctx.maxDividingPebBytes > ctx.maxAlignedPebBytes &&
  needed <= ctx.maxDividingPebBytes;

interface UbiParseContext extends UbiBounds {
  readonly fileSize: number;
  readonly candidateScanEnd: number;
  readonly maxDividingPebBytes: number;
  minRetryVidPebBytes: number | null;
  staticPayloadCrcBytes: number;
  readonly payloadCrcs: Map<string, number | null>;
  erasedRanges: UbiErasedRange[];
  nonErasedOffsets: number[];
  ecHeaderScanEnd: number;
  ecHeaderCacheCapped: boolean;
  readonly validEcHeaderOffsets: number[];
  readonly validEcHeaderOffsetSet: Set<number>;
  readonly pendingCandidateHeaders: Map<number, UbiEcHeader>;
  readonly smallerGridPositions: Map<number, boolean>;
  readonly first: UbiEcHeader;
  readonly read: UbiImageRead;
  readonly checkpoint:
    | ((yieldControl: boolean) => Promise<void> | void)
    | undefined;
  readonly onErasedBodyVerification:
    | ((stats: UbiErasedBodyVerificationStats) => void)
    | undefined;
  readonly onEcHeaderCacheStats:
    | ((stats: UbiEcHeaderCacheStats) => void)
    | undefined;
  readonly onSmallerGridCacheStats:
    | ((stats: UbiSmallerGridCacheStats) => void)
    | undefined;
}

const verifyUbiPayload = async (
  ctx: UbiParseContext,
  offset: number,
  vid: UbiVidHeader,
): Promise<Result<boolean, ParseFailureError<"limit">>> => {
  const key = `${String(offset)}/${String(vid.dataSize)}`;
  const cached = ctx.payloadCrcs.get(key);
  if (cached !== undefined) return ok(cached === vid.dataCrc);
  if (vid.volType === VOLUME_TYPE_STATIC) {
    const maximum = 2 * ctx.fileSize;
    if (vid.dataSize > maximum - ctx.staticPayloadCrcBytes)
      return err(
        decodeLimit(
          UBI_FORMAT,
          `UBI static payload CRC verification exceeds the ${String(maximum)}-byte per-image budget`,
          { name: UBI_STATIC_PAYLOAD_CRC_LIMIT, maximum },
          { offset },
        ),
      );
    ctx.staticPayloadCrcBytes += vid.dataSize;
  }
  await ctx.checkpoint?.(true);
  const data = await ctx.read(offset, vid.dataSize);
  const crc = data.length === vid.dataSize ? ubiCrc(data) : null;
  ctx.payloadCrcs.set(key, crc);
  return ok(crc === vid.dataCrc);
};

type PendingCandidateFailure =
  | { readonly kind: "error"; readonly error: UbiImageParseError }
  | { readonly kind: "non-dividing"; readonly candidate: number };

const scanNextEcHeaderChunk = async (
  ctx: UbiParseContext,
  limit: number,
  yieldControl: boolean,
): Promise<number> => {
  const start = ctx.ecHeaderScanEnd;
  const boundedLimit = Math.min(ctx.fileSize, limit);
  const previousCount = ctx.validEcHeaderOffsets.length;
  if (
    start >= boundedLimit ||
    ctx.validEcHeaderOffsets.length >= UBI_MAX_CACHED_EC_HEADERS
  )
    return previousCount;
  await ctx.checkpoint?.(yieldControl);
  const readEnd = Math.min(
    ctx.fileSize,
    Math.min(
      start + SCAN_CHUNK_BYTES,
      Math.max(boundedLimit, start + UBI_HEADER_BYTES),
    ),
  );
  const length = readEnd - start;
  if (length < UBI_HEADER_BYTES) {
    ctx.ecHeaderScanEnd = ctx.fileSize;
    return previousCount;
  }
  const chunk = await ctx.read(start, length);
  for (const { offset, header } of ubiEcHeaderOffsets(
    chunk,
    start,
    start,
    () => true,
  )) {
    if (ctx.validEcHeaderOffsets.length >= UBI_MAX_CACHED_EC_HEADERS) {
      ctx.ecHeaderCacheCapped = true;
      ctx.ecHeaderScanEnd = offset;
      return previousCount;
    }
    ctx.validEcHeaderOffsets.push(offset);
    ctx.validEcHeaderOffsetSet.add(offset);
    if (offset + UBI_HEADER_BYTES <= ctx.candidateScanEnd)
      ctx.pendingCandidateHeaders.set(offset, header);
  }
  const lastChecked =
    start +
    Math.floor((length - UBI_HEADER_BYTES) / UBI_PEB_ALIGNMENT) *
      UBI_PEB_ALIGNMENT;
  ctx.ecHeaderScanEnd = Math.min(ctx.fileSize, lastChecked + UBI_PEB_ALIGNMENT);
  return previousCount;
};

const streamEcHeader = async (
  ctx: UbiParseContext,
  start: number,
  end: number,
  admit: (offset: number) => boolean,
  initialChunks: number,
): Promise<number | null> => {
  const boundedEnd = Math.min(ctx.fileSize, end);
  let chunks = initialChunks;
  let scan = Math.ceil(start / UBI_PEB_ALIGNMENT) * UBI_PEB_ALIGNMENT;
  while (scan < boundedEnd) {
    const readEnd = Math.min(
      ctx.fileSize,
      Math.min(
        scan + SCAN_CHUNK_BYTES,
        Math.max(boundedEnd, scan + UBI_HEADER_BYTES),
      ),
    );
    const length = readEnd - scan;
    if (length < UBI_HEADER_BYTES) return null;
    await ctx.checkpoint?.(chunks % 16 === 0);
    chunks += 1;
    const chunk = await ctx.read(scan, length);
    for (const { offset } of ubiEcHeaderOffsets(chunk, scan, scan, admit)) {
      if (offset >= boundedEnd) return null;
      return offset;
    }
    const lastChecked =
      scan +
      Math.floor((length - UBI_HEADER_BYTES) / UBI_PEB_ALIGNMENT) *
        UBI_PEB_ALIGNMENT;
    scan = lastChecked + UBI_PEB_ALIGNMENT;
  }
  return null;
};

const findCachedEcHeader = async (
  ctx: UbiParseContext,
  start: number,
  end: number,
  admit: (offset: number) => boolean,
): Promise<number | null> => {
  const boundedEnd = Math.min(ctx.fileSize, end);
  if (start >= boundedEnd) return null;
  for (const offset of ctx.validEcHeaderOffsets) {
    if (offset >= boundedEnd) return null;
    if (offset >= start && admit(offset)) return offset;
  }
  let chunks = 0;
  while (
    ctx.ecHeaderScanEnd < boundedEnd &&
    ctx.validEcHeaderOffsets.length < UBI_MAX_CACHED_EC_HEADERS
  ) {
    const fromIndex = await scanNextEcHeaderChunk(
      ctx,
      boundedEnd,
      chunks % 16 === 0,
    );
    chunks += 1;
    for (
      let index = fromIndex;
      index < ctx.validEcHeaderOffsets.length;
      index += 1
    ) {
      const offset = ctx.validEcHeaderOffsets[index]!;
      if (offset >= boundedEnd) return null;
      if (offset >= start && admit(offset)) return offset;
    }
  }
  if (ctx.ecHeaderScanEnd < boundedEnd) {
    ctx.ecHeaderCacheCapped = true;
    return streamEcHeader(
      ctx,
      Math.max(start, ctx.ecHeaderScanEnd),
      boundedEnd,
      admit,
      chunks,
    );
  }
  return null;
};

const findSpacingConflict = (
  ctx: UbiParseContext,
  pebSize: number,
  candidates: ReadonlySet<number>,
): Promise<number | null> => {
  const { start, end } = ubiSpacingCheckRange(pebSize, ctx.fileSize);
  return findCachedEcHeader(ctx, start, end, (offset) =>
    candidates.has(offset % pebSize),
  );
};

const findPassedOverBoundary = async (
  ctx: UbiParseContext,
  geometry: UbiGeometry,
  pebs: readonly UbiPeb[],
  passedOver: readonly number[],
): Promise<number | null> => {
  let probes = 0;
  for (const candidateOffset of passedOver) {
    for (const probe of ubiPassedOverBoundaryProbes(
      candidateOffset,
      geometry,
      pebs,
      ctx.fileSize,
    )) {
      if (probe.knownHeader) return probe.offset;
      if (probe.offset < ctx.ecHeaderScanEnd) {
        if (ctx.validEcHeaderOffsetSet.has(probe.offset)) return probe.offset;
        continue;
      }
      await ctx.checkpoint?.(probes % 256 === 0);
      probes += 1;
      const bytes = await ctx.read(probe.offset, UBI_HEADER_BYTES);
      if (ubiHasValidEcHeader(bytes)) return probe.offset;
    }
  }
  return null;
};

const findSmallerGridError = async (
  ctx: UbiParseContext,
  measured: UbiGeometry,
  pebs: readonly UbiPeb[],
  tableCopies: readonly [Uint8Array | null, Uint8Array | null],
): Promise<Result<UbiImageParseError | null, ParseFailureError<"limit">>> => {
  const plausibleSizes: number[] = [];
  for (const smaller of ubiSmallerPebSizes(measured)) {
    const holds = await ubiSmallerPebSizePlausible(
      ctx,
      measured,
      pebs,
      smaller,
      tableCopies,
    );
    if (!holds.ok) return holds;
    if (holds.value) plausibleSizes.push(smaller);
  }
  if (plausibleSizes.length === 0) return ok(null);
  const plausibleOffsets = new Set<number>();
  for (const size of plausibleSizes)
    for (let offset = size; offset < measured.pebSize; offset += size)
      plausibleOffsets.add(offset);
  const header = await findCachedEcHeader(
    ctx,
    ubiPebSearchStart(ctx.first),
    ctx.fileSize,
    (offset) => plausibleOffsets.has(offset % measured.pebSize),
  );
  if (header !== null) return ok(ubiSpacingConflict(measured.pebSize, header));
  for (const smaller of plausibleSizes) {
    let fits = true;
    let probes = 0;
    for (
      let offset = smaller;
      fits && offset < ctx.fileSize;
      offset += smaller, probes += 1
    ) {
      if (offset % measured.pebSize === 0) continue;
      await ctx.checkpoint?.(probes % 256 === 0);
      const cached = ctx.smallerGridPositions.get(offset);
      if (cached !== undefined) {
        fits = cached;
      } else {
        fits = ubiSmallerGridPositionPlausible(
          await ctx.read(offset, measured.headerReadBytes),
          measured,
        );
        // This memoization must not grow with every 512-byte slot in a dump.
        // Missing entries are still checked above; the cap never admits a
        // geometry by skipping its remaining probes.
        if (ctx.smallerGridPositions.size < UBI_MAX_CACHED_GRID_POSITIONS)
          ctx.smallerGridPositions.set(offset, fits);
      }
    }
    if (fits) return ok(ubiAmbiguousPebSize(measured, smaller));
  }
  return ok(null);
};

const firstNonErasedByte = (bytes: Uint8Array): number => {
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i] !== 0xff) return i;
  return -1;
};

const appendErasedRange = (
  ranges: UbiErasedRange[],
  start: number,
  end: number,
): void => {
  if (start >= end) return;
  const last = ranges.at(-1);
  if (last !== undefined && last.end >= start) {
    if (end > last.end) ranges[ranges.length - 1] = { start: last.start, end };
    return;
  }
  ranges.push({ start, end });
};

const mergeSorted = <Item>(
  left: readonly Item[],
  right: readonly Item[],
  key: (item: Item) => number,
  append: (merged: Item[], item: Item) => void,
): Item[] => {
  if (left.length === 0) return [...right];
  if (right.length === 0) return [...left];
  const merged: Item[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length || rightIndex < right.length) {
    const takeLeft =
      rightIndex === right.length ||
      (leftIndex < left.length &&
        key(left[leftIndex]!) <= key(right[rightIndex]!));
    append(merged, takeLeft ? left[leftIndex++]! : right[rightIndex++]!);
  }
  return merged;
};

const mergeErasedRanges = (
  left: readonly UbiErasedRange[],
  right: readonly UbiErasedRange[],
): UbiErasedRange[] =>
  mergeSorted(
    left,
    right,
    ({ start }) => start,
    (merged, { start, end }) => appendErasedRange(merged, start, end),
  );

const mergeSortedNumbers = (
  left: readonly number[],
  right: readonly number[],
): number[] =>
  mergeSorted(
    left,
    right,
    (offset) => offset,
    (merged, offset) => {
      if (merged.at(-1) !== offset) merged.push(offset);
    },
  );

interface UbiWrittenPebs {
  readonly count: number;
  readonly firstOffset: number;
}

interface UbiVerifiedBodies {
  readonly pebs: readonly UbiPeb[];
  readonly writtenFree: UbiWrittenPebs | null;
  readonly trailingData: UbiWrittenPebs | null;
}

const includeWrittenPeb = (
  prior: UbiWrittenPebs | null,
  offset: number,
): UbiWrittenPebs => ({
  count: (prior?.count ?? 0) + 1,
  firstOffset: prior?.firstOffset ?? offset,
});

const createTrailingDataScan = (ctx: UbiParseContext) => {
  let chunks = 0;
  return async (
    start: number,
    paddingStart: number,
    end: number,
  ): Promise<Result<number | null, ParseFailureError<"truncated">>> => {
    let erasedSeen = false;
    for (let offset = start; offset < end; offset += SCAN_CHUNK_BYTES) {
      await ctx.checkpoint?.(chunks % 16 === 0);
      chunks++;
      const length = Math.min(SCAN_CHUNK_BYTES, end - offset);
      const chunk = await ctx.read(offset, length);
      if (chunk.length < length)
        return err(
          truncatedInput(
            UBI_FORMAT,
            "UBI eraseblock trailing data ended before its admitted extent",
            {
              offset,
              field: "eraseblock-trailing-data",
              extent: { availableBytes: chunk.length, requiredBytes: length },
            },
          ),
        );
      for (let i = 0; i < length; i += 1) {
        const byte = chunk[i]!;
        if (byte === 0xff) erasedSeen = true;
        else if (byte !== 0 || erasedSeen || offset + i >= paddingStart)
          return ok(offset + i);
      }
    }
    return ok(null);
  };
};

const trackErasedRanges = (ctx: UbiParseContext) => {
  let erasedCursor = 0;
  let nonErasedCursor = 0;
  let chunks = 0;
  let rangeWalkSteps = 0;
  const newErasedRanges: UbiErasedRange[] = [];
  const newNonErasedOffsets: number[] = [];
  const isErased = async (
    headerStart: number,
    start: number,
    end: number,
  ): Promise<Result<boolean, ParseFailureError<"truncated">>> => {
    appendErasedRange(newErasedRanges, headerStart, start);
    rangeWalkSteps++;
    while (
      nonErasedCursor < ctx.nonErasedOffsets.length &&
      ctx.nonErasedOffsets[nonErasedCursor]! < start
    ) {
      nonErasedCursor++;
      rangeWalkSteps++;
    }
    const written = ctx.nonErasedOffsets[nonErasedCursor];
    if (written !== undefined && written < end) return ok(false);
    let offset = start;
    while (offset < end) {
      const known = ctx.erasedRanges[erasedCursor];
      if (known !== undefined && known.start <= offset) {
        rangeWalkSteps++;
        offset = Math.max(offset, known.end);
        if (known.end <= end) erasedCursor++;
        continue;
      }
      const through = Math.min(end, known?.start ?? end);
      const length = Math.min(SCAN_CHUNK_BYTES, through - offset);
      await ctx.checkpoint?.(chunks % 16 === 0);
      chunks++;
      const chunk = await ctx.read(offset, length);
      if (chunk.length < length)
        return err(
          truncatedInput(
            UBI_FORMAT,
            "The eraseblock body ended before its erased bytes could be verified.",
            {
              offset,
              field: "eraseblock-body",
              extent: {
                availableBytes: chunk.length,
                requiredBytes: length,
              },
            },
          ),
        );
      const nonErased = firstNonErasedByte(chunk);
      rangeWalkSteps++;
      if (nonErased !== -1) {
        appendErasedRange(newErasedRanges, offset, offset + nonErased);
        newNonErasedOffsets.push(offset + nonErased);
        return ok(false);
      }
      appendErasedRange(newErasedRanges, offset, offset + length);
      offset += length;
    }
    return ok(true);
  };
  const commit = (): void => {
    if (newErasedRanges.length > 0) {
      rangeWalkSteps += ctx.erasedRanges.length + newErasedRanges.length;
      ctx.erasedRanges = mergeErasedRanges(ctx.erasedRanges, newErasedRanges);
    }
    if (newNonErasedOffsets.length > 0) {
      rangeWalkSteps +=
        ctx.nonErasedOffsets.length + newNonErasedOffsets.length;
      ctx.nonErasedOffsets = mergeSortedNumbers(
        ctx.nonErasedOffsets,
        newNonErasedOffsets,
      );
    }
    ctx.onErasedBodyVerification?.({
      erasedRangeCount: ctx.erasedRanges.length,
      nonErasedOffsetCount: ctx.nonErasedOffsets.length,
      rangeWalkSteps,
    });
  };
  return { isErased, commit };
};

const verifyUbiPebBodies = async (
  ctx: UbiParseContext,
  geometry: UbiGeometry,
  pebs: readonly UbiPeb[],
): Promise<Result<UbiVerifiedBodies, ParseFailureError<"truncated">>> => {
  let verified: UbiPeb[] | null = null;
  let writtenFree: UbiWrittenPebs | null = null;
  let trailingData: UbiWrittenPebs | null = null;
  const scanTail = createTrailingDataScan(ctx);
  const ranges = trackErasedRanges(ctx);
  for (let index = 0; index < pebs.length; index += 1) {
    const peb = pebs[index]!;
    if (peb.state === "corrupt") continue;
    const pebStart = index * geometry.pebSize;
    const pebEnd = pebStart + geometry.pebSize;
    if (peb.state === "mapped") {
      const start = pebStart + mappedDataEnd(geometry, peb.vid);
      if (start === pebEnd) continue;
      const tail = await scanTail(start, pebEnd - peb.vid.dataPad, pebEnd);
      if (!tail.ok) return tail;
      if (tail.value !== null)
        trailingData = includeWrittenPeb(trailingData, tail.value);
      continue;
    }
    const bodyStart = pebStart + geometry.headerReadBytes;
    const headerStart =
      peb.state === "erased" ? pebStart : pebStart + geometry.vidHeaderOffset;
    const body = await ranges.isErased(headerStart, bodyStart, pebEnd);
    if (!body.ok) return body;
    if (body.value) continue;
    if (peb.state === "free") {
      writtenFree = includeWrittenPeb(writtenFree, pebStart);
    } else {
      verified ??= [...pebs];
      verified[index] = {
        state: "corrupt",
        reason: "erased headers before written eraseblock bytes",
        ec: null,
      };
    }
  }
  ranges.commit();
  return ok({
    pebs: verified ?? pebs,
    writtenFree,
    trailingData,
  });
};

const readVerifiedUbiTableCopies = async (
  ctx: UbiParseContext,
  geometry: UbiGeometry,
  pebs: readonly UbiPeb[],
): Promise<
  Result<
    {
      readonly verifiedCopies: ReadonlySet<number>;
      readonly tableCopies: readonly [Uint8Array | null, Uint8Array | null];
    },
    ParseFailureError<"limit">
  >
> => {
  const verifiedCopies = new Set<number>();
  for (const index of ubiCopiesToVerify(pebs)) {
    const peb = pebs[index];
    if (peb?.state !== "mapped") continue;
    const matches = await verifyUbiPayload(
      ctx,
      index * geometry.pebSize + geometry.dataOffset,
      peb.vid,
    );
    if (!matches.ok) return matches;
    if (matches.value) verifiedCopies.add(index);
  }
  const tableBytes = ubiVolumeTableBytes(geometry);
  const copies: (Uint8Array | null)[] = [];
  for (const peb of ubiLayoutVolumePebs(pebs, verifiedCopies, geometry))
    copies.push(
      peb === null
        ? null
        : await ctx.read(
            peb * geometry.pebSize + geometry.dataOffset,
            tableBytes,
          ),
    );
  return ok({
    verifiedCopies,
    tableCopies: [copies[0] ?? null, copies[1] ?? null],
  });
};

const evaluateUbiPebCandidate = async (
  ctx: UbiParseContext,
  candidate: number,
  passedOver: readonly number[],
): Promise<UbiPebCandidateVerdict> => {
  const measured = ubiGeometry(ctx.first, candidate, ctx.fileSize, null, ctx);
  if (!measured.ok) return { state: "retry", error: measured.error };
  const pebs: UbiPeb[] = [];
  let pebError: UbiImageParseError | null = null;
  for (let index = 0; index < measured.value.pebCount; index += 1) {
    await ctx.checkpoint?.(index % 256 === 0);
    const peb = classifyUbiPeb(
      await ctx.read(
        index * measured.value.pebSize,
        measured.value.headerReadBytes,
      ),
      index,
      measured.value,
    );
    if (peb.ok) {
      pebs.push(peb.value);
    } else {
      pebError ??= peb.error;
      pebs.push({ state: "corrupt", reason: peb.error.message, ec: null });
    }
  }
  let geometry = measured.value;
  if (pebError === null) {
    const checked = checkUbiPebs(measured.value, pebs);
    if (checked.ok) geometry = checked.value;
    else pebError = checked.error;
  }
  const copies = await readVerifiedUbiTableCopies(ctx, geometry, pebs);
  if (!copies.ok) return { state: "stop", error: copies.error };
  const { verifiedCopies, tableCopies } = copies.value;
  const smallerGrid = await findSmallerGridError(
    ctx,
    measured.value,
    pebs,
    tableCopies,
  );
  if (!smallerGrid.ok) return { state: "stop", error: smallerGrid.error };
  const smallerGridError = smallerGrid.value;
  const passedOverHeaderOffset =
    smallerGridError === null &&
    pebError === null &&
    (tableCopies[0] !== null || tableCopies[1] !== null) &&
    passedOver.length > 0
      ? await findPassedOverBoundary(ctx, geometry, pebs, passedOver)
      : null;
  return judgeUbiPebCandidate(ctx, {
    geometry,
    pebs,
    tableCopies,
    verifiedCopies,
    pebError,
    smallerGridError,
    passedOverHeaderOffset,
  });
};

const resolvePendingFailure = async (
  ctx: UbiParseContext,
  failure: PendingCandidateFailure,
): Promise<UbiImageParseError> => {
  if (failure.kind === "error") return failure.error;
  const conflict = await findSpacingConflict(
    ctx,
    failure.candidate,
    ubiCandidateGridOffsets(failure.candidate, ctx.first.dataOffset),
  );
  const measured = ubiGeometry(
    ctx.first,
    failure.candidate,
    ctx.fileSize,
    conflict,
    ctx,
  );
  if (!measured.ok) return measured.error;
  return malformed("UBI image eraseblock size could not be determined");
};

const resolveUnacceptedUbiImage = async (
  ctx: UbiParseContext,
  firstFailure: PendingCandidateFailure | null,
  anyNext: number | null,
): Promise<Result<UbiImage, UbiImageParseError>> => {
  if (firstFailure !== null)
    return err(await resolvePendingFailure(ctx, firstFailure));
  const conflict =
    anyNext === null
      ? null
      : await findSpacingConflict(
          ctx,
          anyNext,
          ubiCandidateGridOffsets(anyNext, ctx.first.dataOffset),
        );
  const measured = ubiGeometry(ctx.first, anyNext, ctx.fileSize, conflict, ctx);
  if (!measured.ok) return measured;
  return err(malformed("UBI image eraseblock size could not be determined"));
};

export const parseUbiImage = async (
  fileSize: number,
  read: UbiImageRead,
  options?: ParseUbiImageOptions,
): Promise<Result<UbiImage, UbiImageParseError>> => {
  const first = parseUbiFirstEcHeader(
    await read(0, Math.min(fileSize, UBI_HEADER_BYTES)),
    fileSize,
  );
  if (!first.ok) return first;
  const maxPebBytes = options?.limits?.eraseblock_bytes ?? UBI_MAX_PEB_BYTES;
  const maxPebs = options?.limits?.eraseblock_count ?? UBI_MAX_PEBS;
  const maxAlignedPebBytes =
    Math.floor(maxPebBytes / UBI_PEB_ALIGNMENT) * UBI_PEB_ALIGNMENT;
  const candidateScanEnd =
    maxAlignedPebBytes === 0
      ? 0
      : Math.min(fileSize, maxAlignedPebBytes + UBI_HEADER_BYTES);
  const ctx: UbiParseContext = {
    fileSize,
    maxPebBytes,
    maxAlignedPebBytes,
    maxPebs,
    candidateScanEnd,
    maxDividingPebBytes: largestProperDividingPebSize(fileSize),
    minRetryVidPebBytes: null,
    staticPayloadCrcBytes: 0,
    payloadCrcs: new Map(),
    erasedRanges: [],
    nonErasedOffsets: [],
    ecHeaderScanEnd: Math.min(fileSize, ubiPebSearchStart(first.value)),
    ecHeaderCacheCapped: false,
    validEcHeaderOffsets: [],
    validEcHeaderOffsetSet: new Set(),
    pendingCandidateHeaders: new Map(),
    smallerGridPositions: new Map(),
    first: first.value,
    read,
    checkpoint: options?.checkpoint,
    onErasedBodyVerification: options?.onErasedBodyVerification,
    onEcHeaderCacheStats: options?.onEcHeaderCacheStats,
    onSmallerGridCacheStats: options?.onSmallerGridCacheStats,
  };
  const retained: { fallback: UbiFallbackCandidate | null } = {
    fallback: null,
  };
  let anyNext: number | null = null;
  let firstFailure: PendingCandidateFailure | null = null;
  const passedOver: number[] = [];
  let candidateIndex = 0;
  let reachedCandidateEnd = false;
  const evaluateCandidateAt = async (
    candidate: number,
    header: UbiEcHeader | undefined,
  ): Promise<Result<UbiImage, UbiImageParseError> | undefined> => {
    anyNext ??= candidate;
    if (fileSize % candidate === 0) {
      const verdict = await evaluateUbiPebCandidate(ctx, candidate, passedOver);
      if (verdict.state === "stop") return err(verdict.error);
      if (verdict.state === "accept") return ok(verdict.image);
      if (verdict.state === "reject")
        return retained.fallback !== null
          ? ok(retained.fallback.image)
          : err(
              firstFailure === null
                ? verdict.error
                : await resolvePendingFailure(ctx, firstFailure),
            );
      retained.fallback ??= verdict.fallback ?? null;
      firstFailure ??= { kind: "error", error: verdict.error };
      passedOver.push(candidate);
      return undefined;
    }
    const candidateVid = candidate + first.value.vidHeaderOffset;
    if (
      header !== undefined &&
      candidateVid + UBI_HEADER_BYTES <= fileSize &&
      ubiHasMappedSecondPeb(
        await read(candidateVid, UBI_HEADER_BYTES),
        first.value,
        header,
        candidate,
      )
    ) {
      firstFailure ??= { kind: "non-dividing", candidate };
      passedOver.push(candidate);
    }
    return undefined;
  };
  try {
    let scanChunks = 0;
    for (;;) {
      if (candidateIndex >= ctx.validEcHeaderOffsets.length) {
        if (
          ctx.ecHeaderScanEnd >= ctx.candidateScanEnd ||
          ctx.validEcHeaderOffsets.length >= UBI_MAX_CACHED_EC_HEADERS
        )
          break;
        await scanNextEcHeaderChunk(
          ctx,
          ctx.candidateScanEnd,
          scanChunks % 16 === 0,
        );
        scanChunks += 1;
        continue;
      }
      const candidate = ctx.validEcHeaderOffsets[candidateIndex]!;
      candidateIndex += 1;
      if (candidate + UBI_HEADER_BYTES > ctx.candidateScanEnd) {
        reachedCandidateEnd = true;
        break;
      }
      const header = ctx.pendingCandidateHeaders.get(candidate);
      ctx.pendingCandidateHeaders.delete(candidate);
      const outcome = await evaluateCandidateAt(candidate, header);
      if (outcome !== undefined) return outcome;
    }
    if (!reachedCandidateEnd && ctx.ecHeaderScanEnd < ctx.candidateScanEnd) {
      ctx.ecHeaderCacheCapped = true;
      let streamChunks = 0;
      let scan =
        Math.ceil(ctx.ecHeaderScanEnd / UBI_PEB_ALIGNMENT) * UBI_PEB_ALIGNMENT;
      while (scan < ctx.candidateScanEnd) {
        const readEnd = Math.min(
          fileSize,
          Math.min(
            scan + SCAN_CHUNK_BYTES,
            Math.max(ctx.candidateScanEnd, scan + UBI_HEADER_BYTES),
          ),
        );
        const length = readEnd - scan;
        if (length < UBI_HEADER_BYTES) break;
        await ctx.checkpoint?.(streamChunks % 16 === 0);
        streamChunks += 1;
        const chunk = await read(scan, length);
        for (const { offset, header } of ubiEcHeaderOffsets(
          chunk,
          scan,
          scan,
          () => true,
        )) {
          if (offset + UBI_HEADER_BYTES > ctx.candidateScanEnd) {
            reachedCandidateEnd = true;
            break;
          }
          const outcome = await evaluateCandidateAt(offset, header);
          if (outcome !== undefined) return outcome;
        }
        if (reachedCandidateEnd) break;
        const lastChecked =
          scan +
          Math.floor((length - UBI_HEADER_BYTES) / UBI_PEB_ALIGNMENT) *
            UBI_PEB_ALIGNMENT;
        scan = Math.min(fileSize, lastChecked + UBI_PEB_ALIGNMENT);
      }
    }
    const finalFallback = retained.fallback;
    if (finalFallback !== null)
      return canUnsearchedGridSatisfy(ctx, finalFallback.minNeededPebBytes)
        ? err(ubiWiderPebSizeLimit(maxPebBytes))
        : ok(finalFallback.image);
    if (canUnsearchedGridSatisfy(ctx, ctx.minRetryVidPebBytes))
      return err(ubiWiderPebSizeLimit(maxPebBytes));
    return await resolveUnacceptedUbiImage(ctx, firstFailure, anyNext);
  } finally {
    ctx.onSmallerGridCacheStats?.({
      cachedPositionCount: ctx.smallerGridPositions.size,
    });
    ctx.onEcHeaderCacheStats?.({
      cachedHeaderCount: ctx.validEcHeaderOffsets.length,
      ecHeaderScanEnd: ctx.ecHeaderScanEnd,
      cacheCapped: ctx.ecHeaderCacheCapped,
    });
  }
};
