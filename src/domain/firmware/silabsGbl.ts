import { crc32 } from "node:zlib";

import { flagNames } from "../../kernel/flagNames.js";
import { hexWord as hex32 } from "../../kernel/hexWord.js";
import { readUint32At } from "../binaryContainer.js";
import { boundedList, describeBoundedList } from "../boundedList.js";
import type { SilabsGblMetadata } from "../formatMetadata/firmwareMetadata.js";
import { err, ok, type Result } from "../result.js";
import {
  createBufferedRegionDecoder,
  regionFileSizeLimit,
  type RegionDecodeFailure,
  type RegionDecoder,
} from "./regionDecoder.js";

const TAG_HEADER_BYTES = 8;
const HEADER_BODY_BYTES = 8;
const END_BODY_BYTES = 4;
const SPEC_MAJOR_MASK = 0xff00_0000;
const SPEC_MAJOR = 0x0300_0000;
const TYPE_ENCRYPTED = 0x0000_0001;
const TYPE_SIGNED = 0x0000_0100;
const APPLICATION_BODY_BYTES = 28;
const ADDRESS_SPACE = 0x1_0000_0000;
const SMALLEST_FLASH_PAGE_BYTES = 2048;
const NAMED_REGIONS = 4;

const TAG = {
  header: 0x03a6_17eb,
  bootloader: 0xf509_09f5,
  application: 0xf40a_0af4,
  metadata: 0xf608_08f6,
  program: 0xfe01_01fe,
  eraseProgram: 0xfd03_03fd,
  programLz4: 0xfd05_05fd,
  programLzma: 0xfd07_07fd,
  delta: 0xf80a_0af8,
  deltaLz4: 0xf80b_0bf8,
  deltaLzma: 0xf80c_0cf8,
  end: 0xfc04_04fc,
  secureElementUpgrade: 0x5ea6_17eb,
  versionDependency: 0x76a6_17eb,
  encryptionHeader: 0xfb05_05fb,
  encryptionInit: 0xfa06_06fa,
  encryptedData: 0xf907_07f9,
  signature: 0xf70a_0af7,
  certificate: 0xf30b_0bf3,
} as const;

const TAG_NAMES: ReadonlyMap<number, string> = new Map([
  [TAG.header, "header"],
  [TAG.bootloader, "bootloader"],
  [TAG.application, "application"],
  [TAG.metadata, "metadata"],
  [TAG.program, "program"],
  [TAG.eraseProgram, "erase-program"],
  [TAG.programLz4, "program-lz4"],
  [TAG.programLzma, "program-lzma"],
  [TAG.delta, "delta"],
  [TAG.deltaLz4, "delta-lz4"],
  [TAG.deltaLzma, "delta-lzma"],
  [TAG.end, "end"],
  [TAG.secureElementUpgrade, "secure-element-upgrade"],
  [TAG.versionDependency, "version-dependency"],
  [TAG.encryptionHeader, "encryption-header"],
  [TAG.encryptionInit, "encryption-init"],
  [TAG.encryptedData, "encrypted-data"],
  [TAG.signature, "ecdsa-p256-signature"],
  [TAG.certificate, "ecdsa-p256-certificate"],
]);

const APPLICATION_TYPES = [
  [0x01, "zigbee"],
  [0x02, "thread"],
  [0x04, "flex"],
  [0x08, "bluetooth"],
  [0x10, "mcu"],
  [0x20, "bluetooth-app"],
  [0x40, "bootloader"],
  [0x80, "z-wave"],
] as const;

export const SILABS_GBL_INLINE_TAG_LIMIT = 32;
export const SILABS_GBL_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const SILABS_GBL_MAX_TAGS = 65_536;

export const SILABS_GBL_INVENTORY_SCOPE =
  "Silicon Labs GBL inventory lists the version 3 tags, joins plain program tags into regions at their flash addresses and checks the file CRC-32. It does not name the chip. Signatures and certificates are listed, not verified. Encrypted tags are not decrypted, and LZ4, LZMA and delta payloads are served as stored bytes.";

export const SILABS_GBL_ENTRY_ROLES = [
  "program",
  "bootloader",
  "metadata",
  "compressed-program",
  "delta",
  "secure-element-upgrade",
] as const;
export type SilabsGblEntryRole = (typeof SILABS_GBL_ENTRY_ROLES)[number];

export interface SilabsGblEntry {
  readonly role: SilabsGblEntryRole;
  readonly path: string;
  readonly dataOffset: number | null;
  readonly startAddress: number | null;
  readonly endAddress: number | null;
  readonly tagCount: number;
  readonly erasedFillBytes: number;
  readonly bytes: Uint8Array;
}

export interface SilabsGblImage {
  readonly metadata: SilabsGblMetadata;
  readonly entries: readonly SilabsGblEntry[];
  readonly complete: boolean;
  readonly limitations: readonly string[];
}

interface Tag {
  readonly id: number;
  readonly offset: number;
  readonly body: Uint8Array;
}

interface ProgramBlock {
  readonly address: number;
  readonly dataOffset: number;
  readonly bytes: Uint8Array;
}

export const hasSilabsGblHeader = (
  prefix: Uint8Array,
  fileBytes: number,
): boolean => {
  if (prefix.length < 4 || readUint32At(prefix, 0, true) !== TAG.header)
    return false;
  if (prefix.length >= TAG_HEADER_BYTES)
    return readUint32At(prefix, 4, true) === HEADER_BODY_BYTES;
  return (
    prefix.length === fileBytes &&
    prefix
      .subarray(4)
      .every((byte, index) => byte === (index === 0 ? HEADER_BODY_BYTES : 0))
  );
};

export const createSilabsGblDecoder = (
  fileBytes: number,
): Result<RegionDecoder<SilabsGblImage>, RegionDecodeFailure> =>
  regionFileSizeLimit(fileBytes, SILABS_GBL_MAX_FILE_BYTES) ??
  ok(createBufferedRegionDecoder(fileBytes, parseSilabsGbl));

const malformedAt = (
  offset: number,
  detail: string,
): Result<never, RegionDecodeFailure> =>
  err({
    kind: "malformed",
    message: `byte offset ${String(offset)}: ${detail}`,
  });

const tagText = (id: number): string => {
  const name = TAG_NAMES.get(id);
  return name === undefined ? `tag ${hex32(id)}` : `${name} tag`;
};

const readTags = (
  bytes: Uint8Array,
): Result<readonly Tag[], RegionDecodeFailure> => {
  const tags: Tag[] = [];
  let offset = 0;
  for (;;) {
    const bodyOffset = offset + TAG_HEADER_BYTES;
    if (bodyOffset > bytes.length)
      return err({
        kind: "truncated",
        message: `byte offset ${String(offset)}: the file ends before the GBL end tag`,
        extent: { availableBytes: bytes.length, requiredBytes: bodyOffset },
      });
    const id = readUint32At(bytes, offset, true);
    const length = readUint32At(bytes, offset + 4, true);
    if (
      tags.length === 0 &&
      (id !== TAG.header || length !== HEADER_BODY_BYTES)
    )
      return malformedAt(0, "the file does not begin with a GBL header tag");
    if (bodyOffset + length > bytes.length)
      return err({
        kind: "truncated",
        message: `byte offset ${String(offset)}: ${tagText(id)} declares ${String(length)} bytes, but the file ends at byte ${String(bytes.length)}`,
        extent: {
          availableBytes: bytes.length,
          requiredBytes: bodyOffset + length,
        },
      });
    if (tags.length >= SILABS_GBL_MAX_TAGS)
      return err({
        kind: "limit",
        boundary: "capacity",
        message: `byte offset ${String(offset)}: the file holds more than ${String(SILABS_GBL_MAX_TAGS)} tags`,
      });
    tags.push({
      id,
      offset,
      body: bytes.subarray(bodyOffset, bodyOffset + length),
    });
    if (id === TAG.end)
      return length === END_BODY_BYTES
        ? ok(tags)
        : malformedAt(
            offset + 4,
            `end tag declares ${String(length)} bytes, expected ${String(END_BODY_BYTES)}`,
          );
    offset = bodyOffset + length;
  }
};

const minimumBody = (
  tag: Tag,
  bytes: number,
): Result<never, RegionDecodeFailure> | undefined =>
  tag.body.length < bytes
    ? malformedAt(
        tag.offset + 4,
        `${tagText(tag.id)} declares ${String(tag.body.length)} bytes, fewer than its ${String(bytes)}-byte fields`,
      )
    : undefined;

const parseSilabsGbl = (
  bytes: Uint8Array,
): Result<SilabsGblImage, RegionDecodeFailure> => {
  const read = readTags(bytes);
  if (!read.ok) return read;
  const tags = read.value;
  const [header] = tags;
  const end = tags.at(-1);
  if (header === undefined || end === undefined)
    return malformedAt(0, "the file does not begin with a GBL header tag");
  const version = readUint32At(header.body, 0, true);
  if ((version & SPEC_MAJOR_MASK) >>> 0 !== SPEC_MAJOR)
    return err({
      kind: "unsupported",
      message: `the header declares format version ${hex32(version)}; REA reads major version 3`,
    });
  const type = readUint32At(header.body, 4, true);
  const walk = new TagWalk();
  for (const tag of tags) {
    const failure = walk.visit(tag);
    if (failure !== undefined) return failure;
  }
  const regions = joinProgramBlocks(walk.programs);
  const joined = regions.filter((region) => region.erasedFillBytes > 0);
  const entries = [
    ...regions.map((region, index) => regionEntry("program", index, region)),
    ...walk.entries,
  ];
  const endOffset = end.offset + TAG_HEADER_BYTES + END_BODY_BYTES;
  const trailing = bytes.subarray(endOffset);
  const paddingOnly = trailing.every((byte) => byte === 0xff || byte === 0);
  const encrypted = (type & TYPE_ENCRYPTED) !== 0 || walk.encryptedBytes > 0;
  const listed = boundedList(
    tags.map((tag, index) => ({
      index,
      tag_id: tag.id,
      name: TAG_NAMES.get(tag.id) ?? null,
      offset: tag.offset,
      length: tag.body.length,
    })),
    SILABS_GBL_INLINE_TAG_LIMIT,
  );
  return ok({
    metadata: {
      kind: "silabs-gbl",
      format_version: version,
      type,
      encrypted,
      signed: (type & TYPE_SIGNED) !== 0,
      application: walk.application,
      bootloader_version: walk.bootloaderVersion,
      secure_element_version: walk.secureElementVersion,
      program_region_count: regions.length,
      program_bytes: walk.programs.reduce(
        (sum, block) => sum + block.bytes.length,
        0,
      ),
      encrypted_bytes: walk.encryptedBytes,
      tag_count: tags.length,
      tags: [...listed.items],
      omitted_tags: listed.omitted,
      declared_crc32: readUint32At(end.body, 0, true),
      computed_crc32: crc32(bytes.subarray(0, end.offset + TAG_HEADER_BYTES)),
      trailing_bytes: trailing.length,
    },
    entries,
    complete: !encrypted && walk.unknownTags === 0 && paddingOnly,
    limitations: [
      ...(encrypted
        ? [
            `The GBL declares AES-CCM encryption. ${String(walk.encryptedBytes)} encrypted byte(s) are listed by offset in tags and have no entry. The key is not in the file, so REA cannot read the program.`,
          ]
        : []),
      ...(joined.length === 0
        ? []
        : [
            `${String(joined.length)} program region(s) join tags with unwritten bytes between them. REA fills those ${String(joined.reduce((sum, region) => sum + region.erasedFillBytes, 0))} byte(s) with 0xff, the value of the erased flash page they lie in: ${describeBoundedList(
              boundedList(
                joined.map((region) => hex32(region.address)),
                NAMED_REGIONS,
              ),
              ", ",
            )}.`,
          ]),
      ...(overlapsEarlierRegion(regions)
        ? [
            "Program regions overlap in flash. Each stays a separate entry and no bytes were merged.",
          ]
        : []),
      ...(walk.compressed.size === 0
        ? []
        : [
            `The GBL holds ${[...walk.compressed].join(" and ")} payloads. REA serves their stored bytes and does not decompress them.`,
          ]),
      ...(walk.deltas === 0
        ? []
        : [
            "A delta payload rebuilds a program from the version already on the device. It is not a complete program.",
          ]),
      ...(walk.unknownTags === 0
        ? []
        : [
            `${String(walk.unknownTags)} tag(s) have IDs outside the GBL version 3 definition. They are counted and their contents are not decoded.`,
          ]),
      ...(paddingOnly
        ? []
        : [
            `${String(trailing.length)} byte(s) follow the end tag at offset ${String(endOffset)} and have no entry.`,
          ]),
    ],
  });
};

interface ProgramRegion extends ProgramBlock {
  readonly blockCount: number;
  readonly erasedFillBytes: number;
}

const erasedPageEnd = (address: number): number =>
  Math.ceil(address / SMALLEST_FLASH_PAGE_BYTES) * SMALLEST_FLASH_PAGE_BYTES;

const joinProgramBlocks = (
  blocks: readonly ProgramBlock[],
): readonly ProgramRegion[] => {
  const groups: ProgramBlock[][] = [];
  let end = 0;
  for (const block of blocks) {
    const group = groups.at(-1);
    if (
      group !== undefined &&
      block.address >= end &&
      block.address <= erasedPageEnd(end)
    )
      group.push(block);
    else groups.push([block]);
    end = block.address + block.bytes.length;
  }
  return groups.flatMap((group) => {
    const [first] = group;
    if (first === undefined) return [];
    if (group.length === 1)
      return [{ ...first, blockCount: 1, erasedFillBytes: 0 }];
    const last = group.at(-1) ?? first;
    const bytes = new Uint8Array(
      last.address + last.bytes.length - first.address,
    ).fill(0xff);
    let written = 0;
    for (const block of group) {
      bytes.set(block.bytes, block.address - first.address);
      written += block.bytes.length;
    }
    return [
      {
        address: first.address,
        dataOffset: first.dataOffset,
        bytes,
        blockCount: group.length,
        erasedFillBytes: bytes.length - written,
      },
    ];
  });
};

const overlapsEarlierRegion = (regions: readonly ProgramRegion[]): boolean => {
  let reach = 0;
  for (const region of [...regions].sort(
    (left, right) => left.address - right.address,
  )) {
    if (region.address < reach) return true;
    reach = region.address + region.bytes.length;
  }
  return false;
};

const regionEntry = (
  role: "program" | "bootloader",
  index: number,
  region: ProgramRegion,
): SilabsGblEntry => {
  const endAddress = region.address + region.bytes.length - 1;
  return {
    role,
    path: `${role}-${String(index)}-${hex32(region.address)}-${hex32(endAddress)}.bin`,
    dataOffset: region.blockCount === 1 ? region.dataOffset : null,
    startAddress: region.address,
    endAddress,
    tagCount: region.blockCount,
    erasedFillBytes: region.erasedFillBytes,
    bytes: region.bytes,
  };
};

class TagWalk {
  readonly programs: ProgramBlock[] = [];
  readonly entries: SilabsGblEntry[] = [];
  readonly compressed = new Set<string>();
  readonly #counts = new Map<SilabsGblEntryRole, number>();
  application: SilabsGblMetadata["application"] = null;
  bootloaderVersion: number | null = null;
  secureElementVersion: number | null = null;
  encryptedBytes = 0;
  unknownTags = 0;
  deltas = 0;

  visit(tag: Tag): Result<never, RegionDecodeFailure> | undefined {
    switch (tag.id) {
      case TAG.program:
      case TAG.eraseProgram:
        return this.#program(tag);
      case TAG.programLz4:
        return this.#compressedProgram(tag, "LZ4");
      case TAG.programLzma:
        return this.#compressedProgram(tag, "LZMA");
      case TAG.bootloader:
        return this.#bootloader(tag);
      case TAG.application:
        return this.#application(tag);
      case TAG.metadata:
        this.#stored("metadata", tag, 0, null);
        return undefined;
      case TAG.delta:
        return this.#delta(tag, null);
      case TAG.deltaLz4:
        return this.#delta(tag, "LZ4");
      case TAG.deltaLzma:
        return this.#delta(tag, "LZMA");
      case TAG.secureElementUpgrade: {
        const failure = minimumBody(tag, 8);
        if (failure !== undefined) return failure;
        this.secureElementVersion = readUint32At(tag.body, 4, true);
        this.#stored("secure-element-upgrade", tag, 8, null);
        return undefined;
      }
      case TAG.encryptedData:
        this.encryptedBytes += tag.body.length;
        return undefined;
      default:
        if (!TAG_NAMES.has(tag.id)) this.unknownTags += 1;
        return undefined;
    }
  }

  #block(
    tag: Tag,
    address: number,
    headerBytes: number,
  ): Result<ProgramBlock, RegionDecodeFailure> {
    const bytes = tag.body.subarray(headerBytes);
    if (address + bytes.length > ADDRESS_SPACE)
      return malformedAt(
        tag.offset + TAG_HEADER_BYTES,
        `${tagText(tag.id)} at ${hex32(address)} with ${String(bytes.length)} bytes wraps past 0xffffffff`,
      );
    return ok({
      address,
      dataOffset: tag.offset + TAG_HEADER_BYTES + headerBytes,
      bytes,
    });
  }

  #program(tag: Tag): Result<never, RegionDecodeFailure> | undefined {
    const failure = minimumBody(tag, 4);
    if (failure !== undefined) return failure;
    const block = this.#block(tag, readUint32At(tag.body, 0, true), 4);
    if (!block.ok) return block;
    if (block.value.bytes.length > 0) this.programs.push(block.value);
    return undefined;
  }

  #bootloader(tag: Tag): Result<never, RegionDecodeFailure> | undefined {
    const failure = minimumBody(tag, 8);
    if (failure !== undefined) return failure;
    const block = this.#block(tag, readUint32At(tag.body, 4, true), 8);
    if (!block.ok) return block;
    this.bootloaderVersion = readUint32At(tag.body, 0, true);
    if (block.value.bytes.length > 0)
      this.entries.push(
        regionEntry("bootloader", this.#nextIndex("bootloader"), {
          ...block.value,
          blockCount: 1,
          erasedFillBytes: 0,
        }),
      );
    return undefined;
  }

  #application(tag: Tag): Result<never, RegionDecodeFailure> | undefined {
    const failure = minimumBody(tag, APPLICATION_BODY_BYTES);
    if (failure !== undefined) return failure;
    const type = readUint32At(tag.body, 0, true);
    this.application = {
      type,
      type_names: flagNames(type, APPLICATION_TYPES),
      version: readUint32At(tag.body, 4, true),
      capabilities: readUint32At(tag.body, 8, true),
      product_id: Buffer.from(tag.body.subarray(12, 28)).toString("hex"),
    };
    return undefined;
  }

  #compressedProgram(
    tag: Tag,
    encoding: "LZ4" | "LZMA",
  ): Result<never, RegionDecodeFailure> | undefined {
    const failure = minimumBody(tag, 4);
    if (failure !== undefined) return failure;
    this.compressed.add(encoding);
    this.#stored(
      "compressed-program",
      tag,
      4,
      readUint32At(tag.body, 0, true),
      encoding.toLowerCase(),
    );
    return undefined;
  }

  #delta(
    tag: Tag,
    encoding: "LZ4" | "LZMA" | null,
  ): Result<never, RegionDecodeFailure> | undefined {
    const failure = minimumBody(tag, 12);
    if (failure !== undefined) return failure;
    this.deltas += 1;
    if (encoding !== null) this.compressed.add(encoding);
    this.#stored(
      "delta",
      tag,
      12,
      readUint32At(tag.body, 8, true),
      encoding?.toLowerCase(),
    );
    return undefined;
  }

  #nextIndex(role: SilabsGblEntryRole): number {
    const index = this.#counts.get(role) ?? 0;
    this.#counts.set(role, index + 1);
    return index;
  }

  #stored(
    role: Exclude<SilabsGblEntryRole, "program" | "bootloader">,
    tag: Tag,
    headerBytes: number,
    startAddress: number | null,
    extension = "bin",
  ): void {
    const address = startAddress === null ? "" : `-${hex32(startAddress)}`;
    this.entries.push({
      role,
      path: `${role}-${String(this.#nextIndex(role))}${address}.${extension}`,
      dataOffset: tag.offset + TAG_HEADER_BYTES + headerBytes,
      startAddress,
      endAddress: null,
      tagCount: 1,
      erasedFillBytes: 0,
      bytes: tag.body.subarray(headerBytes),
    });
  }
}
