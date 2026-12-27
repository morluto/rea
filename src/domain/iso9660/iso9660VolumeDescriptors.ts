import { byteToHex } from "../../kernel/byteToHex.js";
import { BinaryReader } from "../binaryContainer.js";
import { NonzeroByteCounts } from "../nonzeroByteCounts.js";
import { decodeIso9660VolumeDate } from "./iso9660Dates.js";
import {
  assertIso9660Volume,
  ISO9660_DESCRIPTOR_OFFSET,
  ISO9660_DIRECTORY_RECORD_HEADER_BYTES,
  ISO9660_FLAG_DIRECTORY,
  ISO9660_FORMAT,
  ISO9660_LIMITS,
  ISO9660_MINIMUM_IMAGE_BYTES,
  ISO9660_SECTOR_BYTES,
  ISO9660_STANDARD_IDENTIFIER,
  iso9660DirectoryRecordAt,
  iso9660HalvesDisagree,
  iso9660LimitFailure,
  iso9660Malformed,
  readBothEndian16,
  readBothEndian32,
  type Iso9660DirectoryRecord,
  type Iso9660VolumeSetMember,
} from "./iso9660Structures.js";
import type { Result } from "../result.js";
import {
  captureParseFailure,
  truncatedInput,
  unsupportedInput,
  type ParseFailureError,
} from "../parseFailure.js";

type PrimaryVolume = Readonly<ReturnType<typeof primaryVolume>>;

/**
 * The ISO 9660 volume descriptor set: the primary descriptor, a Joliet
 * supplementary descriptor, and an El Torito boot record. Other
 * descriptor types are counted and skipped.
 *
 * Identifiers, sizes, dates, roots and the boot catalog sector are observed
 * in the descriptors. `jolietLevel`, `treeRoot`, `nameSource`, `elTorito`,
 * `descriptorCount` and `treeCoverage` are derived from which descriptors
 * were present and admitted.
 */
export interface Iso9660VolumeDescriptorSet extends Omit<
  PrimaryVolume,
  "offset"
> {
  readonly jolietLevel: 1 | 2 | 3 | null;
  readonly jolietRoot: Iso9660DirectoryRecord | null;
  readonly treeRoot: Iso9660DirectoryRecord;
  readonly nameSource: "primary" | "joliet";
  readonly elTorito: boolean;
  readonly bootCatalogSector: number | null;
  readonly descriptorCount: number;
  readonly treeCoverage: "complete" | "unknown";
  readonly limitations: readonly string[];
}

const EL_TORITO_IDENTIFIER = "EL TORITO SPECIFICATION";
const ROOT_RECORD_OFFSET = 156;
const ROOT_RECORD_BYTES = 34;
const RESERVED_DESCRIPTOR_RANGES: readonly (readonly [number, number])[] = [
  [882, 883],
  [1395, ISO9660_SECTOR_BYTES],
];
const JOLIET_ESCAPE_OFFSET = 88;
const JOLIET_ESCAPE_BYTES = 3;
const JOLIET_ESCAPE_FIELD_END = 120;

const descriptorFieldLimitations = (
  location: string,
  sector: Buffer,
  base: number,
  ranges: readonly (readonly [number, number])[],
): string[] => {
  const counts = new NonzeroByteCounts();
  for (const [start, end] of ranges)
    counts.observe(sector.subarray(start, end), base + start);
  return counts.firstNonzero === undefined
    ? []
    : [
        `${String(counts.nonzeroBytes)} nonzero byte(s) ${location}, the first at offset ${String(counts.firstNonzero)}, were not interpreted.`,
      ];
};

const volumeDescriptorLimitations = (
  label: "primary" | "Joliet supplementary",
  sector: Buffer,
  base: number,
): string[] => {
  const descriptor = `in the ISO 9660 ${label} volume descriptor`;
  const unused = descriptorFieldLimitations(
    `${descriptor} unused fields`,
    sector,
    base,
    label === "primary"
      ? [
          [7, 8],
          [72, 80],
          [88, 120],
        ]
      : [[72, 80]],
  );
  const reserved = descriptorFieldLimitations(
    `${descriptor} reserved fields`,
    sector,
    base,
    RESERVED_DESCRIPTOR_RANGES,
  );
  if (label === "primary") return [...unused, ...reserved];
  const padding = descriptorFieldLimitations(
    "after the Joliet escape sequence in the supplementary volume descriptor",
    sector,
    base,
    [[JOLIET_ESCAPE_OFFSET + JOLIET_ESCAPE_BYTES, JOLIET_ESCAPE_FIELD_END]],
  );
  return [...unused, ...padding, ...reserved];
};

const textField = (bytes: Buffer, start: number, end: number): string =>
  bytes
    .subarray(start, end)
    .toString("latin1")
    .replace(/[ \0]+$/u, "");

const rootRecord = (
  sector: Buffer,
  base: number,
  volume: Iso9660VolumeSetMember,
  kind: "primary" | "joliet",
): Iso9660DirectoryRecord => {
  const declaredLength = sector[ROOT_RECORD_OFFSET] ?? 0;
  if (declaredLength < ROOT_RECORD_BYTES)
    throw iso9660Malformed(
      `root directory record declares ${String(declaredLength)} bytes, fewer than the 34 the descriptor reserves`,
      base + ROOT_RECORD_OFFSET,
      "root_directory_record",
    );
  const identifierLengthAt =
    ROOT_RECORD_OFFSET + ISO9660_DIRECTORY_RECORD_HEADER_BYTES - 1;
  const identifierAt =
    ROOT_RECORD_OFFSET + ISO9660_DIRECTORY_RECORD_HEADER_BYTES;
  const jolietNul =
    kind === "joliet" &&
    sector[identifierLengthAt] === 2 &&
    sector[identifierAt] === 0 &&
    sector[identifierAt + 1] === 0;
  const root = iso9660DirectoryRecordAt(
    sector,
    ROOT_RECORD_OFFSET,
    base,
    ROOT_RECORD_OFFSET + ROOT_RECORD_BYTES,
    {
      extent: ROOT_RECORD_BYTES,
      ...(jolietNul ? { identifierLength: 1 } : {}),
    },
  );
  if (root.dataLengthBigEndian !== null)
    throw iso9660HalvesDisagree(base + ROOT_RECORD_OFFSET + 10, "data_length");
  if (root.identifier[0] !== 0)
    throw iso9660Malformed(
      `root directory record identifier is 0x${byteToHex(root.identifier[0]!)}, not 0x00`,
      base + ROOT_RECORD_OFFSET + 33,
      "file_identifier",
    );
  if ((root.flags & ISO9660_FLAG_DIRECTORY) === 0)
    throw iso9660Malformed(
      "root directory record is not a directory",
      base + ROOT_RECORD_OFFSET + 25,
      "file_flags",
    );
  assertIso9660Volume(root, volume);
  return root;
};

/**
 * ECMA-119 and Joliet descriptors record file structure version 1; another
 * value describes records this reader does not interpret.
 */
const admitFileStructureVersion = (sector: Buffer, base: number): void => {
  if (sector[881] !== 1)
    throw unsupportedInput(
      ISO9660_FORMAT,
      `ISO 9660 file structure version ${String(sector[881])} is unsupported; this reader decodes version 1`,
      {
        offset: base + 881,
        field: "file_structure_version",
        undecodedContent: true,
      },
    );
};

const volumeSet = (sector: Buffer, base: number): Iso9660VolumeSetMember => {
  const size = readBothEndian16(sector, 120, base, "volume_set_size");
  const sequence = readBothEndian16(
    sector,
    124,
    base,
    "volume_sequence_number",
  );
  if (size === 0)
    throw iso9660Malformed(
      "volume set size is 0",
      base + 120,
      "volume_set_size",
    );
  if (sequence === 0 || sequence > size)
    throw iso9660Malformed(
      `volume sequence number ${String(sequence)} is outside the volume set of ${String(size)}`,
      base + 124,
      "volume_sequence_number",
    );
  return { size, sequence };
};

const admitBlockSize = (sector: Buffer, base: number): 2048 => {
  const size = readBothEndian16(sector, 128, base, "logical_block_size");
  if (size !== ISO9660_SECTOR_BYTES)
    throw unsupportedInput(
      ISO9660_FORMAT,
      `ISO 9660 logical block size ${String(size)} is unsupported; this reader decodes 2048-byte blocks`,
      {
        offset: base + 128,
        field: "logical_block_size",
        undecodedContent: true,
      },
    );
  return ISO9660_SECTOR_BYTES;
};

const jolietLevel = (sector: Buffer): 1 | 2 | 3 | null => {
  const escapes = sector
    .subarray(JOLIET_ESCAPE_OFFSET, JOLIET_ESCAPE_OFFSET + JOLIET_ESCAPE_BYTES)
    .toString("latin1");
  if (escapes === "%/E") return 3;
  if (escapes === "%/C") return 2;
  if (escapes === "%/@") return 1;
  return null;
};

const primaryVolume = (sector: Buffer, base: number) => {
  if (sector[6] !== 1)
    throw iso9660Malformed(
      `primary volume descriptor version ${String(sector[6])} is not 1`,
      base + 6,
      "version",
    );
  admitFileStructureVersion(sector, base);
  const set = volumeSet(sector, base);
  return {
    offset: base,
    systemIdentifier: textField(sector, 8, 40),
    volumeIdentifier: textField(sector, 40, 72),
    volumeSpaceSize: readBothEndian32(sector, 80, base, "volume_space_size"),
    volumeSetSize: set.size,
    volumeSequenceNumber: set.sequence,
    logicalBlockSize: admitBlockSize(sector, base),
    pathTableSize: readBothEndian32(sector, 132, base, "path_table_size"),
    primaryRoot: rootRecord(sector, base, set, "primary"),
    volumeSetIdentifier: textField(sector, 190, 318),
    publisherIdentifier: textField(sector, 318, 446),
    dataPreparerIdentifier: textField(sector, 446, 574),
    applicationIdentifier: textField(sector, 574, 702),
    creationDate: decodeIso9660VolumeDate(sector, 813),
    modificationDate: decodeIso9660VolumeDate(sector, 830),
    expirationDate: decodeIso9660VolumeDate(sector, 847),
    effectiveDate: decodeIso9660VolumeDate(sector, 864),
  };
};

const SHARED_VOLUME_FIELDS = [
  ["volumeSpaceSize", 80, "volume_space_size"],
  ["volumeSetSize", 120, "volume_set_size"],
  ["volumeSequenceNumber", 124, "volume_sequence_number"],
] as const;

interface DescriptorState {
  primarySector?: Buffer;
  primary: PrimaryVolume | undefined;
  joliet: {
    readonly level: 1 | 2 | 3;
    readonly offset: number;
    readonly volumeSpaceSize: number;
    readonly volumeSetSize: number;
    readonly volumeSequenceNumber: number;
    readonly root: Iso9660DirectoryRecord;
  } | null;
  bootCatalog: { readonly sector: number; readonly offset: number } | null;
  readonly skippedJoliet: string[];
  readonly unwalkedTrees: string[];
  readonly fieldLimitations: string[];
}

const jolietIneligibility = (sector: Buffer): string | null => {
  if (sector[6] !== 1)
    return `its descriptor version is ${String(sector[6])}, not 1`;
  if (((sector[7] ?? 0) & 0x01) !== 0)
    return "its volume flags declare unregistered escape sequences";
  return null;
};

const recordDescriptor = (
  state: DescriptorState,
  sector: Buffer,
  base: number,
): void => {
  const type = sector[0];
  if (type === 0) {
    if (textField(sector, 7, 39) === EL_TORITO_IDENTIFIER) {
      if (sector[6] !== 1)
        throw unsupportedInput(
          ISO9660_FORMAT,
          `El Torito boot record version ${String(sector[6])} is unsupported`,
          { offset: base + 6, field: "version", undecodedContent: true },
        );
      const catalogSector = new BinaryReader(sector, true, ISO9660_FORMAT).u32(
        71,
      );
      if (
        state.bootCatalog !== null &&
        state.bootCatalog.sector !== catalogSector
      )
        throw iso9660Malformed(
          `El Torito catalog sector ${String(catalogSector)} conflicts with the first declaration of sector ${String(state.bootCatalog.sector)}`,
          base + 71,
          "boot_catalog_sector",
        );
      state.bootCatalog ??= { sector: catalogSector, offset: base + 71 };
    }
    return;
  }
  if (type === 1) {
    if (state.primarySector) {
      if (!state.primarySector.equals(sector))
        throw iso9660Malformed(
          "repeated primary volume descriptor differs from its first recording",
          base,
          "primary_volume_descriptor",
        );
      return;
    }
    state.primarySector = sector;
    state.primary = primaryVolume(sector, base);
    state.fieldLimitations.push(
      ...volumeDescriptorLimitations("primary", sector, base),
    );
    return;
  }
  if (type === 3) {
    if (sector[6] === 1)
      state.fieldLimitations.push(
        ...descriptorFieldLimitations(
          "in the ISO 9660 volume partition descriptor unused field",
          sector,
          base,
          [[7, 8]],
        ),
      );
    return;
  }
  if (type !== 2)
    throw iso9660Malformed(
      `reserved volume descriptor type ${String(type)}`,
      base,
      "volume_descriptor_type",
    );
  const level = jolietLevel(sector);
  if (level === null || state.joliet !== null) {
    state.unwalkedTrees.push(
      `The directory tree of the ${level === null ? "non-Joliet supplementary" : "additional Joliet"} descriptor at byte ${String(base)} was not walked; files listed only there are not reported.`,
    );
    return;
  }
  const ineligible = jolietIneligibility(sector);
  if (ineligible !== null) {
    state.skippedJoliet.push(
      `A supplementary descriptor at byte ${String(base)} carries a Joliet escape sequence but was not used because ${ineligible}.`,
    );
    return;
  }
  admitFileStructureVersion(sector, base);
  admitBlockSize(sector, base);
  const set = volumeSet(sector, base);
  state.joliet = {
    level,
    offset: base,
    volumeSpaceSize: readBothEndian32(sector, 80, base, "volume_space_size"),
    volumeSetSize: set.size,
    volumeSequenceNumber: set.sequence,
    root: rootRecord(sector, base, set, "joliet"),
  };
  state.fieldLimitations.push(
    ...volumeDescriptorLimitations("Joliet supplementary", sector, base),
  );
};

const completedSet = (
  state: DescriptorState,
  base: number,
  descriptorCount: number,
  fileSize: number,
): Iso9660VolumeDescriptorSet => {
  const volume = state.primary;
  if (volume === undefined)
    throw iso9660Malformed(
      "the volume descriptor set has no primary volume descriptor",
      base,
      "type",
    );
  const setEnd =
    ISO9660_DESCRIPTOR_OFFSET / ISO9660_SECTOR_BYTES + descriptorCount;
  if (volume.volumeSpaceSize < setEnd)
    throw iso9660Malformed(
      `volume space size ${String(volume.volumeSpaceSize)} ends before the volume descriptor set terminator at block ${String(setEnd - 1)}`,
      volume.offset + 80,
      "volume_space_size",
    );
  const { joliet, bootCatalog } = state;
  if (bootCatalog !== null && bootCatalog.sector >= volume.volumeSpaceSize)
    throw iso9660Malformed(
      `El Torito boot catalog sector ${String(bootCatalog.sector)} is outside the volume space of ${String(volume.volumeSpaceSize)} blocks`,
      bootCatalog.offset,
      "boot_catalog_sector",
    );
  if (joliet !== null)
    for (const [key, at, field] of SHARED_VOLUME_FIELDS)
      if (joliet[key] !== volume[key])
        throw iso9660Malformed(
          `Joliet ${field.replaceAll("_", " ")} ${String(joliet[key])} disagrees with the primary descriptor's ${String(volume[key])}`,
          joliet.offset + at,
          field,
        );
  const { offset: _offset, ...facts } = volume;
  const volumeBytes = volume.volumeSpaceSize * ISO9660_SECTOR_BYTES;
  const limitations = [
    ...(volumeBytes > fileSize
      ? [
          `The primary volume descriptor declares ${String(volume.volumeSpaceSize)} blocks; the image holds ${String(fileSize)} bytes.`,
        ]
      : []),
    ...(fileSize > volumeBytes
      ? [
          `${String(fileSize - volumeBytes)} byte(s) after the declared ISO 9660 volume space, starting at offset ${String(volumeBytes)}, were not exposed as entries.`,
        ]
      : []),
    ...state.fieldLimitations,
    ...state.skippedJoliet,
    ...(state.joliet === null && state.skippedJoliet.length > 0
      ? [
          "Names come from the primary tree, and whether the skipped Joliet tree applies is unknown.",
        ]
      : []),
    ...(joliet === null
      ? []
      : [
          `The primary directory tree (root extent at block ${String(volume.primaryRoot.extentLocation)}) was not walked; files listed only there are not reported.`,
        ]),
    ...state.unwalkedTrees,
  ];
  return {
    ...facts,
    jolietLevel: joliet?.level ?? null,
    jolietRoot: joliet?.root ?? null,
    treeRoot: joliet?.root ?? volume.primaryRoot,
    nameSource: joliet === null ? "primary" : "joliet",
    elTorito: bootCatalog !== null,
    bootCatalogSector: bootCatalog?.sector ?? null,
    descriptorCount,
    treeCoverage: limitations.length === 0 ? "complete" : "unknown",
    limitations,
  };
};

const descriptorExtent = (fileSize: number, start: number) => {
  const availableBytes = Math.max(0, fileSize - start);
  return availableBytes < ISO9660_SECTOR_BYTES
    ? { extent: { availableBytes, requiredBytes: ISO9660_SECTOR_BYTES } }
    : {};
};

export const parseIso9660VolumeDescriptors = (
  bytes: Buffer,
  fileSize: number,
  maxDescriptors = ISO9660_LIMITS.descriptors.maximum,
): Result<Iso9660VolumeDescriptorSet, ParseFailureError> =>
  captureParseFailure(() => {
    if (fileSize < ISO9660_MINIMUM_IMAGE_BYTES)
      throw truncatedInput(
        ISO9660_FORMAT,
        "ISO 9660 image is truncated: it ends before its first volume descriptor",
        {
          offset: fileSize,
          field: "volume_descriptor",
          ...descriptorExtent(fileSize, ISO9660_DESCRIPTOR_OFFSET),
        },
      );
    const state: DescriptorState = {
      primary: undefined,
      joliet: null,
      bootCatalog: null,
      skippedJoliet: [],
      unwalkedTrees: [],
      fieldLimitations: [],
    };
    const sectors = Math.floor(bytes.length / ISO9660_SECTOR_BYTES);
    const limit = ISO9660_LIMITS.descriptors;
    for (let index = 0; index < maxDescriptors; index++) {
      const base = ISO9660_DESCRIPTOR_OFFSET + index * ISO9660_SECTOR_BYTES;
      if (index >= sectors)
        throw truncatedInput(
          ISO9660_FORMAT,
          "ISO 9660 image is truncated: the volume descriptor set has no terminator",
          {
            offset: base,
            field: "volume_descriptor",
            ...descriptorExtent(fileSize, base),
          },
        );
      const sector = bytes.subarray(
        index * ISO9660_SECTOR_BYTES,
        (index + 1) * ISO9660_SECTOR_BYTES,
      );
      if (!sector.subarray(1, 6).equals(ISO9660_STANDARD_IDENTIFIER))
        throw iso9660Malformed(
          `volume descriptor ${String(index)} lacks the CD001 identifier`,
          base + 1,
          "standard_identifier",
        );
      if (sector[0] === 255) {
        if (sector[6] !== 1)
          throw iso9660Malformed(
            `volume descriptor set terminator version ${String(sector[6])} is not 1`,
            base + 6,
            "version",
          );
        state.fieldLimitations.push(
          ...descriptorFieldLimitations(
            "in the ISO 9660 volume descriptor set terminator reserved field",
            sector,
            base,
            [[7, ISO9660_SECTOR_BYTES]],
          ),
        );
        return completedSet(state, base, index + 1, fileSize);
      }
      recordDescriptor(state, sector, base);
    }
    throw iso9660LimitFailure(limit, maxDescriptors + 1, maxDescriptors);
  });
