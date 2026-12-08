import { hexWord as hex32 } from "../../kernel/hexWord.js";
import { readUint32At } from "../binaryContainer.js";
import { decodeStrictUtf8 } from "../strictUtf8.js";
import { boundedList, describeBoundedList } from "../boundedList.js";
import type {
  Uf2ExtensionTagMetadata,
  Uf2Metadata,
} from "../formatMetadata/firmwareMetadata.js";
import { err, ok, type Result } from "../result.js";
import {
  mergeArenaRuns,
  type ArenaRun,
  type RunConflict,
} from "./addressRuns.js";
import {
  regionFileSizeLimit,
  type RegionDecodeFailure,
  type RegionDecoder,
} from "./regionDecoder.js";
import { UF2_FAMILY_REGISTRY, uf2FamilyName } from "./uf2Families.js";
import { byteToHex } from "../../kernel/byteToHex.js";

/** Every UF2 block is 512 bytes: a 32-byte header, 476 data bytes, an end magic. */
export const UF2_BLOCK_BYTES = 512;
const UF2_DATA_OFFSET = 32;
const UF2_DATA_BYTES = 476;
const UF2_MD5_BYTES = 24;
const UF2_MAGIC_START0 = 0x0a32_4655;
const UF2_MAGIC_START1 = 0x9e5d_5157;
const UF2_MAGIC_END = 0x0ab1_6f30;
const UF2_FLAG_NOT_MAIN_FLASH = 0x0000_0001;
const UF2_FLAG_FILE_CONTAINER = 0x0000_1000;
const UF2_FLAG_FAMILY_ID = 0x0000_2000;
const UF2_FLAG_MD5 = 0x0000_4000;
const UF2_FLAG_EXTENSION_TAGS = 0x0000_8000;
const ADDRESS_SPACE = 0x1_0000_0000;
/** Distinct extension tag and value pairs kept in metadata. */
export const UF2_MAX_EXTENSION_TAGS = 32;
/** Standard tag types from the UF2 specification; only the first two are text. */
const UF2_TAG_NAMES = new Map<number, { name: string; text: boolean }>([
  [0x9f_c7bc, { name: "firmware version", text: true }],
  [0x65_0d9d, { name: "device description", text: true }],
  [0x0b_e9f7, { name: "page size", text: false }],
  [0xb4_6db0, { name: "SHA-2 checksum", text: false }],
  [0xc8_a729, { name: "device type identifier", text: false }],
]);
/** Numbering groups named in one limitation before the rest are counted. */
const NAMED_GROUPS = 4;

/**
 * Fixed whole-file ceiling, as for Intel HEX; configurable ceilings are
 * tracked in #6176. Decoded bytes stay below 476/512 of it.
 */
export const UF2_MAX_FILE_BYTES = 128 * 1024 * 1024;
/** Regions retained as inventory entries, as for Intel HEX record runs. */
export const UF2_MAX_REGIONS = 65_536;

/** Decoded bytes for one family's address-contiguous range; `end` is inclusive. */
export interface Uf2Region {
  /** The declared familyID, or null when the block did not set flag 0x2000. */
  readonly familyId: number | null;
  /** The registry short name REA knows for `familyId`, or null. */
  readonly familyName: string | null;
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
  readonly blockCount: number;
  /** Zero-based positions of the contributing blocks in the file. */
  readonly firstFileBlock: number;
  readonly lastFileBlock: number;
}

export interface Uf2Image {
  readonly metadata: Uf2Metadata;
  /** Ordered by family, with undeclared families first, then by address. */
  readonly regions: readonly Uf2Region[];
  readonly complete: boolean;
  readonly limitations: readonly string[];
}

interface BlockRun extends ArenaRun {
  readonly familyId: number | null;
}

/**
 * Valid blocks sharing a familyID (or none) and a declared block count. A
 * number seen at several addresses belongs to several copies, as when esptool
 * numbers each merged file from 0. A pure comment counts toward presence but
 * supplies no address for comparing copies.
 */
interface NumberingGroup {
  readonly familyId: number | null;
  readonly declared: number;
  /** The first applicable address for each observed number, or null for a comment alone. */
  readonly first: Map<number, number | null>;
  /** How many observed numbers have at least one applicable address. */
  addressedNumbers: number;
  /** Further distinct target addresses, only for numbers that have them. */
  readonly further: Map<number, Set<number>>;
  previous: number;
}

/** What block numbering establishes about completeness. */
interface NumberingFacts {
  readonly missing: number;
  readonly absent: readonly string[];
  readonly ambiguous: readonly string[];
}

const magicFault = (block: Uint8Array): string | undefined =>
  readUint32At(block, 0, true) !== UF2_MAGIC_START0 ||
  readUint32At(block, 4, true) !== UF2_MAGIC_START1
    ? "start magic numbers do not match"
    : readUint32At(block, UF2_BLOCK_BYTES - 4, true) !== UF2_MAGIC_END
      ? "end magic number does not match"
      : undefined;

const familyText = (familyId: number | null): string => {
  if (familyId === null) return "no familyID";
  const name = uf2FamilyName(familyId);
  return name === null
    ? `family ${hex32(familyId)}`
    : `family ${hex32(familyId)} (${name})`;
};

/** At most NAMED_GROUPS descriptions, then a count of the rest. */
const named = (items: readonly string[]): string =>
  describeBoundedList(boundedList(items, NAMED_GROUPS), "; ");

/** Recognize a file only by a complete first block with all three magic numbers. */
export const hasUf2Block = (prefix: Uint8Array): boolean =>
  prefix.length >= UF2_BLOCK_BYTES && magicFault(prefix) === undefined;

/** Start a block decoder whose arena is bounded by the admitted file size. */
export const createUf2Decoder = (
  fileBytes: number,
): Result<RegionDecoder<Uf2Image>, RegionDecodeFailure> =>
  regionFileSizeLimit(fileBytes, UF2_MAX_FILE_BYTES) ??
  ok(new StreamingUf2Decoder(fileBytes));

/** Absent numbers, and groups whose numbers appear at unequal address counts. */
const numberingFacts = (groups: Iterable<NumberingGroup>): NumberingFacts => {
  let missing = 0;
  const absent: string[] = [];
  const ambiguous: string[] = [];
  for (const group of groups) {
    const seen = group.first.size;
    const name = `${familyText(group.familyId)} with ${String(group.declared)} numbered blocks`;
    if (seen < group.declared) {
      missing += group.declared - seen;
      absent.push(`${name} has ${String(seen)} of them`);
    }
    if (group.further.size === 0) continue;
    // Compare only numbers with an address. Comment values cannot distinguish copies.
    let most = 1;
    let fewest =
      group.further.size < group.addressedNumbers ? 1 : Number.MAX_SAFE_INTEGER;
    for (const further of group.further.values()) {
      most = Math.max(most, further.size + 1);
      fewest = Math.min(fewest, further.size + 1);
    }
    if (most !== fewest)
      ambiguous.push(
        `${name} has some numbers at ${String(fewest)} address(es) and others at ${String(most)}`,
      );
  }
  return { missing, absent, ambiguous };
};

class StreamingUf2Decoder implements RegionDecoder<Uf2Image> {
  readonly #block = new Uint8Array(UF2_BLOCK_BYTES);
  readonly #runs: BlockRun[] = [];
  readonly #groups = new Map<string, NumberingGroup>();
  readonly #families = new Set<number>();
  #arena: Uint8Array;
  #arenaWriteOffset = 0;
  #blockLength = 0;
  #blockCount = 0;
  #invalid = 0;
  #firstInvalid:
    | { readonly block: number; readonly reason: string }
    | undefined;
  #flash = 0;
  #notMainFlash = 0;
  #notMainFlashBytes = 0;
  #fileContainer = 0;
  #md5 = 0;
  #extensionTags = 0;
  #extensionTagMalformed = 0;
  readonly #tagEntries = new Map<string, Uf2ExtensionTagMetadata>();
  #tagsOmitted = 0;
  #repeated = 0;
  #outOfOrder = 0;
  #outOfRange = 0;

  constructor(fileBytes: number) {
    this.#arena = new Uint8Array(
      Math.floor(fileBytes / UF2_BLOCK_BYTES) * UF2_DATA_BYTES,
    );
  }

  write(chunk: Uint8Array): Result<void, RegionDecodeFailure> {
    let from = 0;
    while (from < chunk.length) {
      const count = Math.min(
        UF2_BLOCK_BYTES - this.#blockLength,
        chunk.length - from,
      );
      this.#block.set(chunk.subarray(from, from + count), this.#blockLength);
      this.#blockLength += count;
      from += count;
      if (this.#blockLength < UF2_BLOCK_BYTES) break;
      this.#blockLength = 0;
      const decoded = this.#decodeBlock(this.#block);
      if (!decoded.ok) return decoded;
    }
    return ok(undefined);
  }

  finish(): Result<Uf2Image, RegionDecodeFailure> {
    const merged = mergeRuns(this.#runs, this.#arena);
    this.#arena = new Uint8Array(0);
    if (!merged.ok) return merged;
    const { regions, duplicateBytes } = merged.value;
    if (regions.length > UF2_MAX_REGIONS)
      return err({
        kind: "limit",
        boundary: "capacity",
        message: `payloads form ${String(regions.length)} address-discontiguous regions, more than the ${String(UF2_MAX_REGIONS)} retained as entries`,
      });
    const numbering = numberingFacts(this.#groups.values());
    const limitations = this.#limitations(numbering);
    return ok({
      metadata: this.#metadata(regions, duplicateBytes, numbering),
      regions,
      complete: limitations.unknown.length === 0,
      limitations: [...limitations.unknown, ...limitations.known],
    });
  }

  #decodeBlock(block: Uint8Array): Result<void, RegionDecodeFailure> {
    const index = this.#blockCount;
    this.#blockCount += 1;
    const flags = readUint32At(block, 8, true);
    const fileContainer = (flags & UF2_FLAG_FILE_CONTAINER) !== 0;
    // File-container blocks use the address field as a file offset. Pure
    // nonflash blocks do not establish an address range.
    const nonflash = !fileContainer && (flags & UF2_FLAG_NOT_MAIN_FLASH) !== 0;
    const address = nonflash ? null : readUint32At(block, 12, true);
    const size = readUint32At(block, 16, true);
    const fault =
      magicFault(block) ??
      (size > UF2_DATA_BYTES
        ? `payload size ${String(size)} exceeds the ${String(UF2_DATA_BYTES)}-byte data area`
        : (flags & UF2_FLAG_MD5) !== 0 && size > UF2_DATA_BYTES - UF2_MD5_BYTES
          ? "payload overlaps the reserved MD5 checksum metadata"
          : address !== null && address + size > ADDRESS_SPACE
            ? `payload at ${hex32(address)} with ${String(size)} bytes wraps past 0xffffffff`
            : undefined);
    if (fault !== undefined) {
      this.#invalid += 1;
      this.#firstInvalid ??= { block: index, reason: fault };
      return ok(undefined);
    }
    const familyId =
      (flags & UF2_FLAG_FAMILY_ID) !== 0 ? readUint32At(block, 28, true) : null;
    if ((flags & UF2_FLAG_MD5) !== 0) this.#md5 += 1;
    if ((flags & UF2_FLAG_EXTENSION_TAGS) !== 0) {
      this.#extensionTags += 1;
      this.#readExtensionTags(block, size, (flags & UF2_FLAG_MD5) !== 0);
    }
    this.#number(
      familyId,
      readUint32At(block, 24, true),
      readUint32At(block, 20, true),
      address,
    );
    // The file-container flag overrides not-main-flash: such blocks hold files.
    if (fileContainer) {
      this.#fileContainer += 1;
      return ok(undefined);
    }
    if (address === null) {
      this.#notMainFlash += 1;
      this.#notMainFlashBytes += size;
      return ok(undefined);
    }
    this.#flash += 1;
    if (familyId !== null) this.#families.add(familyId);
    return this.#addData(
      index,
      familyId,
      address,
      block.subarray(UF2_DATA_OFFSET, UF2_DATA_OFFSET + size),
    );
  }

  /**
   * Tags start at 32 + payload size, each with a size byte (header included)
   * and three type bytes, and end at a zero size byte. A chain that is
   * misaligned, short, or runs past the data area is counted, not guessed at.
   */
  #readExtensionTags(block: Uint8Array, size: number, md5: boolean): void {
    const limit = UF2_DATA_OFFSET + UF2_DATA_BYTES - (md5 ? UF2_MD5_BYTES : 0);
    let at = UF2_DATA_OFFSET + size;
    if (at % 4 !== 0) {
      this.#extensionTagMalformed += 1;
      return;
    }
    const seen: Uf2ExtensionTagMetadata[] = [];
    while (true) {
      const total = block[at];
      if (total === undefined || at + 4 > limit) break;
      if (total === 0) {
        for (const entry of seen) this.#recordTag(entry);
        return;
      }
      if (total < 4 || at + total > limit) break;
      const tag =
        (block[at + 1] ?? 0) |
        ((block[at + 2] ?? 0) << 8) |
        ((block[at + 3] ?? 0) << 16);
      const data = block.subarray(at + 4, at + total);
      const known = UF2_TAG_NAMES.get(tag);
      let text: string | null = null;
      if (known?.text === true) {
        try {
          text = decodeStrictUtf8(data, "strip-signature");
        } catch {
          text = null;
        }
      }
      seen.push({
        tag,
        name: known?.name ?? null,
        size: data.length,
        text,
        hex: text === null ? Buffer.from(data).toString("hex") : null,
        block_count: 1,
      });
      at += Math.ceil(total / 4) * 4;
    }
    // Tags read before the fault are still real; the fault itself is counted.
    for (const entry of seen) this.#recordTag(entry);
    this.#extensionTagMalformed += 1;
  }

  #recordTag(entry: Uf2ExtensionTagMetadata): void {
    const key = `${String(entry.tag)}:${entry.text ?? `hex:${entry.hex ?? ""}`}`;
    const existing = this.#tagEntries.get(key);
    if (existing !== undefined) {
      this.#tagEntries.set(key, {
        ...existing,
        block_count: existing.block_count + 1,
      });
    } else if (this.#tagEntries.size < UF2_MAX_EXTENSION_TAGS) {
      this.#tagEntries.set(key, entry);
    } else this.#tagsOmitted += 1;
  }

  /** Numbering is per familyID and block count, as bootloaders ignore other families. */
  #number(
    familyId: number | null,
    declared: number,
    blockNo: number,
    address: number | null,
  ): void {
    if (declared === 0 || blockNo >= declared) {
      this.#outOfRange += 1;
      return;
    }
    const key = `${familyId === null ? "none" : String(familyId)}:${String(declared)}`;
    let group = this.#groups.get(key);
    if (group === undefined) {
      group = {
        familyId,
        declared,
        first: new Map(),
        addressedNumbers: 0,
        further: new Map(),
        previous: -1,
      };
      this.#groups.set(key, group);
    }
    const first = group.first.get(blockNo);
    if (first !== undefined) this.#repeated += 1;
    if (first === undefined || (first === null && address !== null)) {
      group.first.set(blockNo, address);
      if (address !== null) group.addressedNumbers += 1;
    } else if (address !== null && first !== address) {
      let further = group.further.get(blockNo);
      if (further === undefined) {
        further = new Set();
        group.further.set(blockNo, further);
      }
      further.add(address);
    }
    if (blockNo <= group.previous) this.#outOfOrder += 1;
    group.previous = blockNo;
  }

  #addData(
    block: number,
    familyId: number | null,
    address: number,
    data: Uint8Array,
  ): Result<void, RegionDecodeFailure> {
    if (data.length === 0) return ok(undefined);
    if (this.#arenaWriteOffset + data.length > this.#arena.length)
      return err({
        kind: "limit",
        boundary: "file-size",
        message: `block ${String(block)}: payload bytes exceed ${String(UF2_DATA_BYTES)} per complete block of the admitted file size`,
      });
    const run = this.#runs.at(-1);
    if (
      run !== undefined &&
      run.familyId === familyId &&
      run.address + run.length === address
    ) {
      run.length += data.length;
      run.sourceCount += 1;
      run.lastSource = block;
    } else
      this.#runs.push({
        familyId,
        address,
        offset: this.#arenaWriteOffset,
        length: data.length,
        sourceCount: 1,
        firstSource: block,
        lastSource: block,
      });
    this.#arena.set(data, this.#arenaWriteOffset);
    this.#arenaWriteOffset += data.length;
    return ok(undefined);
  }

  /** Limitations that leave coverage unknown, then facts that do not. */
  #limitations(numbering: NumberingFacts): {
    readonly unknown: string[];
    readonly known: string[];
  } {
    const unknown: string[] = [];
    const known: string[] = [];
    if (this.#blockLength > 0)
      unknown.push(
        `UF2 file ends with ${String(this.#blockLength)} bytes after its last complete 512-byte block; the file may be truncated.`,
      );
    if (this.#firstInvalid !== undefined)
      unknown.push(
        `${String(this.#invalid)} UF2 block(s) are invalid and were excluded; the first is block ${String(this.#firstInvalid.block)} at byte offset ${String(this.#firstInvalid.block * UF2_BLOCK_BYTES)}: ${this.#firstInvalid.reason}.`,
      );
    if (numbering.missing > 0)
      unknown.push(
        `UF2 numbering declares ${String(numbering.missing)} block(s) that are absent: ${named(numbering.absent)}.`,
      );
    if (numbering.ambiguous.length > 0)
      unknown.push(
        `UF2 numbering cannot show that every copy of a block sequence is complete: ${named(numbering.ambiguous)}.`,
      );
    if (this.#outOfRange > 0)
      unknown.push(
        `${String(this.#outOfRange)} UF2 block(s) have a block number at or above their block count, so their numbering cannot establish completeness.`,
      );
    if (this.#fileContainer > 0)
      unknown.push(
        `${String(this.#fileContainer)} UF2 block(s) belong to file containers (flag 0x1000); their files were not reconstructed.`,
      );
    if (this.#notMainFlash > 0)
      known.push(
        `${String(this.#notMainFlash)} UF2 block(s) are flagged not main flash (flag 0x1); their ${String(this.#notMainFlashBytes)} payload bytes are in no region.`,
      );
    if (this.#md5 > 0)
      known.push(
        `${String(this.#md5)} UF2 block(s) declare an MD5 flash region (flag 0x4000); it is counted, not decoded or verified.`,
      );
    if (this.#extensionTagMalformed > 0)
      known.push(
        `${String(this.#extensionTagMalformed)} of ${String(this.#extensionTags)} UF2 block(s) with extension tags (flag 0x8000) have a tag chain that is misaligned, shorter than its header, or runs past the data area; tags after the fault were not decoded.`,
      );
    if (this.#tagsOmitted > 0)
      known.push(
        `${String(this.#tagsOmitted)} further distinct extension tag value(s) were counted but not listed after ${String(UF2_MAX_EXTENSION_TAGS)}.`,
      );
    return { unknown, known };
  }

  #metadata(
    regions: readonly Uf2Region[],
    duplicateBytes: number,
    numbering: NumberingFacts,
  ): Uf2Metadata {
    return {
      kind: "uf2",
      block_count: this.#blockCount,
      trailing_bytes: this.#blockLength,
      invalid_block_count: this.#invalid,
      flash_block_count: this.#flash,
      not_main_flash_block_count: this.#notMainFlash,
      file_container_block_count: this.#fileContainer,
      md5_block_count: this.#md5,
      extension_tag_block_count: this.#extensionTags,
      extension_tags: [...this.#tagEntries.values()],
      extension_tags_omitted: this.#tagsOmitted,
      extension_tag_malformed_block_count: this.#extensionTagMalformed,
      family_count: this.#families.size,
      family_name_registry: UF2_FAMILY_REGISTRY,
      numbering_group_count: this.#groups.size,
      missing_block_count: numbering.missing,
      ambiguous_numbering_group_count: numbering.ambiguous.length,
      repeated_block_count: this.#repeated,
      out_of_order_block_count: this.#outOfOrder,
      block_number_out_of_range_count: this.#outOfRange,
      region_count: regions.length,
      data_bytes: regions.reduce((sum, region) => sum + region.bytes.length, 0),
      duplicate_bytes: duplicateBytes,
    };
  }
}

const blockSpan = (run: BlockRun): string =>
  run.firstSource === run.lastSource
    ? `block ${String(run.firstSource)}`
    : `blocks ${String(run.firstSource)}-${String(run.lastSource)}`;

/** Merge each family's runs by address; overlaps must repeat the same bytes. */
const mergeRuns = (
  runs: readonly BlockRun[],
  arena: Uint8Array,
): Result<
  { readonly regions: Uf2Region[]; readonly duplicateBytes: number },
  RegionDecodeFailure
> => {
  // Undeclared families sort first; other families never merge with them.
  const merged = mergeArenaRuns(runs, arena, (run) => run.familyId ?? -1);
  if (!merged.ok) return err(conflict(merged.error));
  return ok({
    regions: merged.value.ranges.map((range) => {
      const { familyId } = range.head;
      return {
        familyId,
        familyName: familyId === null ? null : uf2FamilyName(familyId),
        start: range.start,
        end: range.end,
        bytes: range.bytes,
        blockCount: range.sourceCount,
        firstFileBlock: range.firstSource,
        lastFileBlock: range.lastSource,
      };
    }),
    duplicateBytes: merged.value.duplicateBytes,
  });
};

const conflict = ({
  address,
  writer,
  run,
  existing,
  incoming,
}: RunConflict<BlockRun>): RegionDecodeFailure => ({
  kind: "malformed",
  message: `${familyText(run.familyId)} address ${hex32(address)} is written with different values by ${blockSpan(writer)} (0x${byteToHex(existing)}) and ${blockSpan(run)} (0x${byteToHex(incoming)})`,
});
