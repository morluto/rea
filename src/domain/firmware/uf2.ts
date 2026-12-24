import { hexWord as hex32 } from "../../kernel/hexWord.js";
import { readUint32At } from "../binaryContainer.js";
import {
  boundedList,
  describeBoundedList,
  type BoundedList,
} from "../boundedList.js";
import type { Uf2Metadata } from "../formatMetadata/firmwareMetadata.js";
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
const UF2_DEFINED_FLAGS =
  UF2_FLAG_NOT_MAIN_FLASH |
  UF2_FLAG_FILE_CONTAINER |
  UF2_FLAG_FAMILY_ID |
  UF2_FLAG_MD5 |
  UF2_FLAG_EXTENSION_TAGS;
const ADDRESS_SPACE = 0x1_0000_0000;
const NAMED_GROUPS = 4;

export const UF2_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const UF2_MAX_REGIONS = 65_536;

export interface Uf2Region {
  readonly familyId: number | null;
  readonly familyName: string | null;
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
  readonly blockCount: number;
  readonly firstFileBlock: number;
  readonly lastFileBlock: number;
}

export interface Uf2Image {
  readonly metadata: Uf2Metadata;
  readonly regions: readonly Uf2Region[];
  readonly complete: boolean;
  readonly limitations: readonly string[];
}

interface BlockRun extends ArenaRun {
  readonly familyId: number | null;
}

interface NumberingGroup {
  readonly familyId: number | null;
  readonly declared: number;
  onlyRp2350Workarounds: boolean;
  readonly first: Map<
    number,
    { coverage: number | null; payload: number | null }
  >;
  repeatedPayload: boolean;
  addressedNumbers: number;
  readonly further: Map<number, Set<number>>;
  previous: number;
}

interface NumberingFacts {
  readonly missing: number;
  readonly uncertainMembership: boolean;
  readonly absent: BoundedList<string>;
  readonly ambiguous: BoundedList<string>;
}

const hasUf2StartMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= 8 &&
  readUint32At(bytes, 0, true) === UF2_MAGIC_START0 &&
  readUint32At(bytes, 4, true) === UF2_MAGIC_START1;

const magicFault = (block: Uint8Array): string | undefined =>
  !hasUf2StartMagic(block)
    ? "start magic numbers do not match"
    : readUint32At(block, UF2_BLOCK_BYTES - 4, true) !== UF2_MAGIC_END
      ? "end magic number does not match"
      : undefined;

const popcount32 = (value: number): number => {
  let remaining = value >>> 0;
  let count = 0;
  while (remaining !== 0) {
    remaining = (remaining & (remaining - 1)) >>> 0;
    count += 1;
  }
  return count;
};

const isRp2350Workaround = (block: Uint8Array): boolean => {
  const flags = readUint32At(block, 8, true);
  if (
    (flags & ~UF2_FLAG_EXTENSION_TAGS) !== UF2_FLAG_FAMILY_ID ||
    readUint32At(block, 28, true) !== 0xe48b_ff57 ||
    readUint32At(block, 16, true) !== 256 ||
    readUint32At(block, 20, true) !== 0 ||
    readUint32At(block, 24, true) !== 2 ||
    ((flags & UF2_FLAG_EXTENSION_TAGS) !== 0 &&
      readUint32At(block, UF2_DATA_OFFSET + 256, true) !== 0x9957_e304)
  )
    return false;
  return block
    .subarray(UF2_DATA_OFFSET, UF2_DATA_OFFSET + 256)
    .every((byte) => byte === 0xef);
};

const familyText = (familyId: number | null): string => {
  if (familyId === null) return "no familyID";
  const name = uf2FamilyName(familyId);
  return name === null
    ? `family ${hex32(familyId)}`
    : `family ${hex32(familyId)} (${name})`;
};

export const UF2_MEMBERSHIP_WARNING =
  "UF2 block numbers repeat at different locations. Numbering alone cannot tell which blocks belong to each source image. Check the source layout before treating a region as one program.";
export const uf2SequenceWarning = (
  familyId: number | null,
  first: { readonly declared: number; readonly address: number },
  declared: number,
  address: number,
): string => {
  const example =
    first.declared !== declared
      ? `different block counts (${String(first.declared)} and ${String(declared)})`
      : `block 0 of 1 at both ${hex32(first.address)} and ${hex32(address)}`;
  return `UF2 main-flash blocks (${familyText(familyId)}) declare ${example}. This may indicate separate numbering sequences. Check the source layout before treating adjacent bytes as one program.`;
};

const groupText = (group: NumberingGroup): string =>
  `${familyText(group.familyId)} with ${String(group.declared)} numbered blocks`;

export const hasUf2Block = (prefix: Uint8Array): boolean =>
  prefix.length >= UF2_BLOCK_BYTES && magicFault(prefix) === undefined;

export const recognizeUf2 = (
  prefix: Uint8Array,
  fileSize: number,
):
  | { readonly state: "recognized" }
  | { readonly state: "refused"; readonly reason: string }
  | undefined => {
  if (hasUf2Block(prefix)) return { state: "recognized" };
  if (fileSize >= UF2_BLOCK_BYTES || !hasUf2StartMagic(prefix))
    return undefined;
  return {
    state: "refused",
    reason: `UF2 block requires ${String(UF2_BLOCK_BYTES)} bytes; the file ends at offset ${String(fileSize)}`,
  };
};

export const createUf2Decoder = (
  fileBytes: number,
): Result<RegionDecoder<Uf2Image>, RegionDecodeFailure> =>
  regionFileSizeLimit(fileBytes, UF2_MAX_FILE_BYTES) ??
  ok(new StreamingUf2Decoder(fileBytes));

const numberingFacts = (groups: Iterable<NumberingGroup>): NumberingFacts => {
  let missing = 0;
  let uncertainMembership = false;
  const absent: string[] = [];
  const ambiguous: string[] = [];
  let absentOmitted = 0;
  let ambiguousOmitted = 0;
  for (const group of groups) {
    const seen = group.first.size;
    if (seen < group.declared) {
      missing += group.declared - seen;
      if (absent.length < NAMED_GROUPS)
        absent.push(`${groupText(group)} has ${String(seen)} of them`);
      else absentOmitted += 1;
    }
    if (group.further.size === 0) continue;
    if (group.repeatedPayload) uncertainMembership = true;
    let most = 1;
    let fewest =
      group.further.size < group.addressedNumbers ? 1 : Number.MAX_SAFE_INTEGER;
    for (const further of group.further.values()) {
      most = Math.max(most, further.size + 1);
      fewest = Math.min(fewest, further.size + 1);
    }
    if (most !== fewest) {
      if (ambiguous.length < NAMED_GROUPS)
        ambiguous.push(
          `${groupText(group)} has some numbers at ${String(fewest)} address(es) and others at ${String(most)}`,
        );
      else ambiguousOmitted += 1;
    }
  }
  return {
    missing,
    uncertainMembership,
    absent: boundedList(absent, NAMED_GROUPS, absentOmitted),
    ambiguous: boundedList(ambiguous, NAMED_GROUPS, ambiguousOmitted),
  };
};

class StreamingUf2Decoder implements RegionDecoder<Uf2Image> {
  readonly #block = new Uint8Array(UF2_BLOCK_BYTES);
  readonly #runs: BlockRun[] = [];
  readonly #groups = new Map<string, NumberingGroup>();
  readonly #families = new Map<
    number | null,
    { readonly declared: number; readonly address: number } | undefined
  >();
  #sequenceWarning: string | undefined;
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
  #undefinedFlagBlocks = 0;
  #undefinedFlagBits = 0;
  #firstUndefinedFlags: number | undefined;
  #firstUndefinedOffset = 0;
  #slackBlocks = 0;
  #slackBytes = 0;
  #firstSlack: number | undefined;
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
    const merged = mergeArenaRuns(
      this.#runs,
      this.#arena,
      (run) => run.familyId ?? -1,
    );
    this.#arena = new Uint8Array(0);
    if (!merged.ok) return err(conflict(merged.error));
    const { ranges, duplicateBytes } = merged.value;
    const regions = ranges.map((range) => {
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
    });
    if (regions.length > UF2_MAX_REGIONS)
      return err({
        kind: "limit",
        boundary: "capacity",
        message: `payloads form ${String(regions.length)} address-discontiguous regions, more than the ${String(UF2_MAX_REGIONS)} retained as entries`,
      });
    const numbering = numberingFacts(this.#ordinaryNumberingGroups());
    const limitations = this.#limitations(numbering);
    return ok({
      metadata: this.#metadata(regions, duplicateBytes, numbering),
      regions,
      complete: limitations.unknown.length === 0,
      limitations: [...limitations.unknown, ...limitations.known],
    });
  }

  *#ordinaryNumberingGroups(): IterableIterator<NumberingGroup> {
    for (const group of this.#groups.values())
      if (!group.onlyRp2350Workarounds) yield group;
  }

  #decodeBlock(block: Uint8Array): Result<void, RegionDecodeFailure> {
    const index = this.#blockCount;
    this.#blockCount += 1;
    const flags = readUint32At(block, 8, true);
    const fileContainer = (flags & UF2_FLAG_FILE_CONTAINER) !== 0;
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
    const undefinedFlags = (flags & ~UF2_DEFINED_FLAGS) >>> 0;
    if (undefinedFlags !== 0) {
      this.#undefinedFlagBlocks += 1;
      this.#undefinedFlagBits += popcount32(undefinedFlags);
      if (this.#firstUndefinedFlags === undefined) {
        this.#firstUndefinedFlags = flags;
        this.#firstUndefinedOffset = index * UF2_BLOCK_BYTES;
      }
    }
    if ((flags & UF2_FLAG_MD5) !== 0) this.#md5 += 1;
    if ((flags & UF2_FLAG_EXTENSION_TAGS) !== 0) this.#extensionTags += 1;
    if (
      !fileContainer &&
      (flags & (UF2_FLAG_MD5 | UF2_FLAG_EXTENSION_TAGS)) === 0
    )
      this.#recordSlack(index, block, UF2_DATA_OFFSET + size);
    const workaround = isRp2350Workaround(block);
    const numberedPayloadAddress =
      !fileContainer && size > 0 && !workaround ? address : null;
    const group = this.#number(
      familyId,
      readUint32At(block, 24, true),
      readUint32At(block, 20, true),
      address,
      numberedPayloadAddress,
      workaround,
    );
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
    const first = this.#families.get(familyId);
    if (group !== undefined && numberedPayloadAddress !== null) {
      if (first === undefined)
        this.#families.set(familyId, { declared: group.declared, address });
      else if (
        first.declared !== group.declared ||
        (group.declared === 1 && first.address !== address)
      )
        this.#sequenceWarning ??= uf2SequenceWarning(
          familyId,
          first,
          group.declared,
          address,
        );
    } else if (first === undefined) {
      this.#families.set(familyId, undefined);
    }
    return this.#addData(
      index,
      familyId,
      address,
      block.subarray(UF2_DATA_OFFSET, UF2_DATA_OFFSET + size),
    );
  }

  #recordSlack(index: number, block: Uint8Array, from: number): void {
    let bytes = 0;
    let first: number | undefined;
    for (let at = from; at < UF2_DATA_OFFSET + UF2_DATA_BYTES; at += 1)
      if (block[at] !== 0) {
        bytes += 1;
        first ??= at;
      }
    if (first === undefined) return;
    this.#slackBlocks += 1;
    this.#slackBytes += bytes;
    this.#firstSlack ??= index * UF2_BLOCK_BYTES + first;
  }

  #number(
    familyId: number | null,
    declared: number,
    blockNo: number,
    address: number | null,
    payload: number | null,
    rp2350Workaround: boolean,
  ): NumberingGroup | undefined {
    if (declared === 0 || blockNo >= declared) {
      this.#outOfRange += 1;
      return undefined;
    }
    const key = `${familyId === null ? "none" : String(familyId)}:${String(declared)}`;
    let group = this.#groups.get(key);
    if (group === undefined) {
      group = {
        familyId,
        declared,
        onlyRp2350Workarounds: true,
        first: new Map(),
        repeatedPayload: false,
        addressedNumbers: 0,
        further: new Map(),
        previous: -1,
      };
      this.#groups.set(key, group);
    }
    group.onlyRp2350Workarounds &&= rp2350Workaround;
    const first = group.first.get(blockNo);
    if (first === undefined) {
      group.first.set(blockNo, { coverage: address, payload });
      if (address !== null) group.addressedNumbers += 1;
    } else {
      this.#repeated += 1;
      if (first.payload === null) first.payload = payload;
      else if (declared > 1 && payload !== null && first.payload !== payload)
        group.repeatedPayload = true;
      if (first.coverage === null && address !== null) {
        first.coverage = address;
        group.addressedNumbers += 1;
      } else if (address !== null && first.coverage !== address) {
        let further = group.further.get(blockNo);
        if (further === undefined) {
          further = new Set();
          group.further.set(blockNo, further);
        }
        further.add(address);
      }
    }
    if (blockNo <= group.previous) this.#outOfOrder += 1;
    group.previous = blockNo;
    return group;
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

  #limitations(numbering: NumberingFacts): {
    readonly unknown: string[];
    readonly known: string[];
  } {
    const unknown: string[] = [];
    const known: string[] = [];
    for (const group of this.#groups.values())
      if (group.onlyRp2350Workarounds) {
        known.push(
          "RP2350-E10 workaround blocks deliberately declare block 0 of 2 but are complete on their own; raw blocks and their payload regions are retained.",
        );
        break;
      }
    if (this.#firstUndefinedFlags !== undefined)
      unknown.push(
        `${String(this.#undefinedFlagBlocks)} UF2 block(s) set ${String(this.#undefinedFlagBits)} undefined flag bit(s) that the UF2 specification does not define; the decoded payload may not be what the producer meant, and the first declares ${hex32(this.#firstUndefinedFlags)} at byte offset ${String(this.#firstUndefinedOffset)}.`,
      );
    if (this.#blockLength > 0)
      unknown.push(
        `UF2 file ends with ${String(this.#blockLength)} bytes after its last complete 512-byte block; the file may be truncated.`,
      );
    if (this.#firstInvalid !== undefined)
      unknown.push(
        `${String(this.#invalid)} UF2 block(s) are invalid and were excluded; the first is block ${String(this.#firstInvalid.block)} at byte offset ${String(this.#firstInvalid.block * UF2_BLOCK_BYTES)}: ${this.#firstInvalid.reason}.`,
      );
    if (this.#firstSlack !== undefined)
      unknown.push(
        `${String(this.#slackBytes)} nonzero byte(s) in the data area of ${String(this.#slackBlocks)} UF2 block(s), the first at offset ${String(this.#firstSlack)}, follow the declared payload and were not examined.`,
      );
    if (numbering.missing > 0)
      unknown.push(
        `UF2 numbering declares ${String(numbering.missing)} block(s) that are absent: ${describeBoundedList(numbering.absent, "; ")}.`,
      );
    if (numbering.ambiguous.items.length + numbering.ambiguous.omitted > 0)
      unknown.push(
        `UF2 numbering cannot show that every copy of a block sequence is complete: ${describeBoundedList(numbering.ambiguous, "; ")}.`,
      );
    if (numbering.uncertainMembership) known.push(UF2_MEMBERSHIP_WARNING);
    if (this.#sequenceWarning !== undefined) known.push(this.#sequenceWarning);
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
    if (this.#md5 > 0 || this.#extensionTags > 0)
      known.push(
        `${String(this.#md5)} UF2 block(s) declare an MD5 flash region (flag 0x4000) and ${String(this.#extensionTags)} declare extension tags (flag 0x8000); both are counted, not decoded or verified.`,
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
      undefined_flag_block_count: this.#undefinedFlagBlocks,
      family_count: this.#families.size - (this.#families.has(null) ? 1 : 0),
      family_name_registry: UF2_FAMILY_REGISTRY,
      numbering_group_count: this.#groups.size,
      missing_block_count: numbering.missing,
      ambiguous_numbering_group_count:
        numbering.ambiguous.items.length + numbering.ambiguous.omitted,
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
