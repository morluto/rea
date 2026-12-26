import { crc32Complement as dfuCrc } from "./crc32Complement.js";
import { hexWord as hex32 } from "../../kernel/hexWord.js";
import { boundedList, describeBoundedList } from "../boundedList.js";

import type { DfuSeMetadata } from "../formatMetadata/firmwareMetadata.js";
import { err, ok, type Result } from "../result.js";
import {
  createBufferedRegionDecoder,
  regionFileSizeLimit,
  type RegionDecodeFailure,
  type RegionDecoder,
} from "./regionDecoder.js";

const PREFIX_BYTES = 11;
const TARGET_PREFIX_BYTES = 274;
const TARGET_NAME_OFFSET = 11;
const TARGET_NAME_BYTES = 255;
const TARGET_NAMED_OFFSET = 7;
const TARGET_RESERVED_OFFSET = 8;
const TARGET_RESERVED_BYTES = 3;
const ELEMENT_HEADER_BYTES = 8;
export const DFUSE_SUFFIX_BYTES = 16;
const MINIMUM_BYTES = PREFIX_BYTES + DFUSE_SUFFIX_BYTES;
const DFUSE_VERSION = 1;
const DFU_SUFFIX_VERSION = 0x011a;
const ADDRESS_SPACE = 0x1_0000_0000;
const NAMED_ELEMENTS = 4;
const SIGNATURE = [0x44, 0x66, 0x75, 0x53, 0x65];
const TARGET_SIGNATURE = [0x54, 0x61, 0x72, 0x67, 0x65, 0x74];
const SUFFIX_SIGNATURE = [0x55, 0x46, 0x44];

export const DFUSE_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const DFUSE_MAX_ELEMENTS = 65_536;

export interface DfuSeElement {
  readonly targetIndex: number;
  readonly alternateSetting: number;
  readonly targetName: string | null;
  readonly elementIndex: number;
  readonly address: number;
  readonly dataOffset: number;
  readonly bytes: Uint8Array;
}

export interface DfuSeImage {
  readonly complete: boolean;
  readonly metadata: DfuSeMetadata;
  readonly elements: readonly DfuSeElement[];
  readonly limitations: readonly string[];
}

const readUint16 = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);

const readUint32 = (bytes: Uint8Array, offset: number): number =>
  (readUint16(bytes, offset) | (readUint16(bytes, offset + 2) << 16)) >>> 0;

const startsWith = (
  bytes: Uint8Array,
  offset: number,
  signature: readonly number[],
): boolean => signature.every((byte, index) => bytes[offset + index] === byte);

const hasDfuSeSignature = (bytes: Uint8Array): boolean =>
  startsWith(bytes, 0, SIGNATURE);

export const hasDfuSePrefix = (prefix: Uint8Array): boolean =>
  hasDfuSeSignature(prefix) && prefix[SIGNATURE.length] === DFUSE_VERSION;

const isCutDfuSeSignature = (prefix: Uint8Array, fileBytes: number): boolean =>
  fileBytes > 0 &&
  fileBytes < SIGNATURE.length &&
  prefix.length === fileBytes &&
  SIGNATURE.slice(0, fileBytes).every((byte, index) => prefix[index] === byte);

const truncatedDfuSeExtent = (
  prefix: Uint8Array,
  fileBytes: number,
): number | undefined => {
  if (fileBytes < MINIMUM_BYTES) {
    const recognized =
      fileBytes < SIGNATURE.length
        ? isCutDfuSeSignature(prefix, fileBytes)
        : fileBytes === SIGNATURE.length
          ? hasDfuSeSignature(prefix)
          : hasDfuSePrefix(prefix);
    return recognized ? MINIMUM_BYTES : undefined;
  }
  if (prefix.length < PREFIX_BYTES || !hasDfuSePrefix(prefix)) return undefined;
  const imageSize = readUint32(prefix, 6);
  return imageSize > fileBytes ? imageSize : undefined;
};

export const isTruncatedDfuSe = (
  prefix: Uint8Array,
  fileBytes: number,
): boolean => truncatedDfuSeExtent(prefix, fileBytes) !== undefined;

const hasDfuSeSuffix = (suffix: Uint8Array): boolean =>
  suffix.length === DFUSE_SUFFIX_BYTES &&
  readUint16(suffix, 6) === DFU_SUFFIX_VERSION &&
  startsWith(suffix, 8, SUFFIX_SIGNATURE) &&
  suffix[11] === DFUSE_SUFFIX_BYTES;

export const isDfuSeFile = (
  prefix: Uint8Array,
  suffix: Uint8Array,
  fileBytes: number,
): boolean =>
  fileBytes >= MINIMUM_BYTES &&
  hasDfuSePrefix(prefix) &&
  hasDfuSeSuffix(suffix);

export const createDfuSeDecoder = (
  fileBytes: number,
): Result<RegionDecoder<DfuSeImage>, RegionDecodeFailure> =>
  regionFileSizeLimit(fileBytes, DFUSE_MAX_FILE_BYTES) ??
  ok(createBufferedRegionDecoder(fileBytes, parseDfuSe));

const firstNonzeroOffset = (
  bytes: Uint8Array,
  baseOffset: number,
): number | undefined => {
  const index = bytes.findIndex((byte) => byte !== 0);
  return index === -1 ? undefined : baseOffset + index;
};

const malformedAt = (
  offset: number,
  detail: string,
): Result<never, RegionDecodeFailure> =>
  err({
    kind: "malformed",
    message: `byte offset ${String(offset)}: ${detail}`,
  });

const named = (items: readonly string[], total = items.length): string =>
  describeBoundedList(
    boundedList(items, NAMED_ELEMENTS, total - items.length),
    "; ",
  );

const parseDfuSe = (
  bytes: Uint8Array,
): Result<DfuSeImage, RegionDecodeFailure> => {
  const suffixStart = bytes.length - DFUSE_SUFFIX_BYTES;
  const hasSuffix =
    bytes.length >= MINIMUM_BYTES &&
    hasDfuSeSuffix(bytes.subarray(suffixStart));
  const requiredBytes = hasSuffix
    ? undefined
    : truncatedDfuSeExtent(bytes, bytes.length);
  if (requiredBytes !== undefined)
    return err({
      kind: "truncated",
      message:
        bytes.length < MINIMUM_BYTES
          ? `DfuSe image is ${String(bytes.length)} bytes, shorter than the ${String(MINIMUM_BYTES)}-byte prefix and suffix`
          : `DFUImageSize declares ${String(requiredBytes)} bytes, but the file holds ${String(bytes.length)} bytes`,
      extent: { availableBytes: bytes.length, requiredBytes },
    });
  if (!hasSuffix || !hasDfuSePrefix(bytes))
    return malformedAt(
      0,
      "the file does not begin with a DfuSe prefix and end with a DFU 1.1a suffix",
    );
  const imageSize = readUint32(bytes, 6);
  const suffixCrc = readUint32(bytes, suffixStart + 12);
  const computedCrc = dfuCrc(bytes.subarray(0, bytes.length - 4));
  if (imageSize !== suffixStart && imageSize !== bytes.length)
    return malformedAt(
      6,
      `DFUImageSize declares ${String(imageSize)} bytes, but the DFU suffix begins at byte ${String(suffixStart)} and the file holds ${String(bytes.length)} bytes; the suffix CRC ${suffixCrc === computedCrc ? "matches" : "does not match"} the file`,
    );
  const targetCount = bytes[10] ?? 0;
  const walk = new TargetWalk(bytes, suffixStart);
  let offset = PREFIX_BYTES;
  for (let targetIndex = 0; targetIndex < targetCount; targetIndex += 1) {
    const next = walk.target(targetIndex, offset);
    if (!next.ok) return next;
    offset = next.value;
  }
  if (offset !== suffixStart)
    return malformedAt(
      offset,
      `${String(targetCount)} target(s) end at byte ${String(offset)}, but the DFU suffix begins at byte ${String(suffixStart)}`,
    );
  const { elements } = walk;
  const overlaps = overlappingElements(elements);
  return ok({
    metadata: {
      kind: "dfuse",
      image_size: imageSize,
      target_count: targetCount,
      element_count: walk.elementCount,
      empty_element_count: walk.emptyElements,
      overlapping_element_count: overlaps.count,
      data_bytes: elements.reduce(
        (sum, element) => sum + element.bytes.length,
        0,
      ),
      device_version: readUint16(bytes, suffixStart),
      product_id: readUint16(bytes, suffixStart + 2),
      vendor_id: readUint16(bytes, suffixStart + 4),
      suffix_crc: suffixCrc,
      computed_crc: computedCrc,
    },
    elements,
    complete:
      walk.firstNameTail === undefined &&
      walk.firstUnnamedName === undefined &&
      walk.firstReservedTarget === undefined,
    limitations: [
      ...(overlaps.count === 0
        ? []
        : [
            `${String(overlaps.count)} DfuSe element(s) overlap an element earlier in address order within the same alternate setting; each stays a separate entry and no bytes were merged: ${named(overlaps.descriptions, overlaps.count)}.`,
          ]),
      ...(walk.unlistedCount === 0
        ? []
        : [
            `DfuSe declarations without bytes have no entry: ${named(walk.unlisted, walk.unlistedCount)}.`,
          ]),
      ...(walk.firstNameTail === undefined
        ? []
        : [
            `Nonzero data after a DfuSe target name terminator starts at file offset ${String(walk.firstNameTail)}.`,
          ]),
      ...(walk.firstUnnamedName === undefined
        ? []
        : [
            `Nonzero data in an unnamed DfuSe target name field starts at file offset ${String(walk.firstUnnamedName)}.`,
          ]),
      ...(walk.firstReservedTarget === undefined
        ? []
        : [
            `Nonzero reserved bytes in a DfuSe target prefix start at file offset ${String(walk.firstReservedTarget)}.`,
          ]),
    ],
  });
};

class TargetWalk {
  readonly elements: DfuSeElement[] = [];
  readonly unlisted: string[] = [];
  firstNameTail: number | undefined;
  firstUnnamedName: number | undefined;
  firstReservedTarget: number | undefined;
  unlistedCount = 0;
  elementCount = 0;
  emptyElements = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly suffixStart: number,
  ) {}

  target(
    targetIndex: number,
    offset: number,
  ): Result<number, RegionDecodeFailure> {
    const { bytes } = this;
    if (offset + TARGET_PREFIX_BYTES > this.suffixStart)
      return malformedAt(
        offset,
        `target ${String(targetIndex)} prefix needs ${String(TARGET_PREFIX_BYTES)} bytes, but the image ends at byte ${String(this.suffixStart)}`,
      );
    if (!startsWith(bytes, offset, TARGET_SIGNATURE))
      return malformedAt(
        offset,
        `target ${String(targetIndex)} does not begin with the "Target" signature`,
      );
    const targetSize = readUint32(bytes, offset + 266);
    const declaredElements = readUint32(bytes, offset + 270);
    if (this.firstReservedTarget === undefined) {
      const reservedAt = offset + TARGET_RESERVED_OFFSET;
      this.firstReservedTarget = firstNonzeroOffset(
        bytes.subarray(reservedAt, reservedAt + TARGET_RESERVED_BYTES),
        reservedAt,
      );
    }
    const bodyStart = offset + TARGET_PREFIX_BYTES;
    const bodyEnd = bodyStart + targetSize;
    if (bodyEnd > this.suffixStart)
      return malformedAt(
        offset + 266,
        `target ${String(targetIndex)} declares ${String(targetSize)} bytes, but the image ends at byte ${String(this.suffixStart)}`,
      );
    const target = {
      targetIndex,
      alternateSetting: bytes[offset + 6] ?? 0,
      targetName:
        bytes[offset + TARGET_NAMED_OFFSET] === 0
          ? this.#unnamedTargetName(offset + TARGET_NAME_OFFSET)
          : this.#targetName(offset + TARGET_NAME_OFFSET),
    };
    if (declaredElements === 0)
      this.#unlisted(
        () =>
          `target ${String(targetIndex)} (alternate setting ${String(target.alternateSetting)}) declares no elements`,
      );
    let position = bodyStart;
    for (let index = 0; index < declaredElements; index += 1) {
      const next = this.#element(target, index, position, bodyEnd);
      if (!next.ok) return next;
      position = next.value;
    }
    return position === bodyEnd
      ? ok(bodyEnd)
      : malformedAt(
          position,
          `target ${String(targetIndex)} declares ${String(targetSize)} bytes, but its ${String(declaredElements)} element(s) end ${String(bodyEnd - position)} bytes earlier`,
        );
  }

  #element(
    target: Pick<
      DfuSeElement,
      "targetIndex" | "alternateSetting" | "targetName"
    >,
    elementIndex: number,
    position: number,
    bodyEnd: number,
  ): Result<number, RegionDecodeFailure> {
    const name = `target ${String(target.targetIndex)} element ${String(elementIndex)}`;
    if (position + ELEMENT_HEADER_BYTES > bodyEnd)
      return malformedAt(
        position,
        `${name} header lies beyond the target's end at byte ${String(bodyEnd)}`,
      );
    const address = readUint32(this.bytes, position);
    const size = readUint32(this.bytes, position + 4);
    const dataOffset = position + ELEMENT_HEADER_BYTES;
    if (dataOffset + size > bodyEnd)
      return malformedAt(
        position + 4,
        `${name} declares ${String(size)} bytes, but its target ends at byte ${String(bodyEnd)}`,
      );
    if (address + size > ADDRESS_SPACE)
      return malformedAt(
        position,
        `${name} at ${hex32(address)} with ${String(size)} bytes wraps past 0xffffffff`,
      );
    if (size > 0 && this.elements.length >= DFUSE_MAX_ELEMENTS)
      return err({
        kind: "limit",
        boundary: "capacity",
        message: `byte offset ${String(position)}: the file holds more than ${String(DFUSE_MAX_ELEMENTS)} elements with bytes, the most retained as entries`,
      });
    this.elementCount += 1;
    if (size === 0) {
      this.emptyElements += 1;
      this.#unlisted(
        () =>
          `${name} at ${hex32(address)} (alternate setting ${String(target.alternateSetting)}) holds no bytes`,
      );
    } else
      this.elements.push({
        ...target,
        elementIndex,
        address,
        dataOffset,
        bytes: this.bytes.subarray(dataOffset, dataOffset + size),
      });
    return ok(dataOffset + size);
  }

  #targetName(start: number): string {
    const field = this.bytes.subarray(start, start + TARGET_NAME_BYTES);
    const end = field.indexOf(0);
    if (end < 0) return String.fromCharCode(...field);
    if (this.firstNameTail === undefined)
      this.firstNameTail = firstNonzeroOffset(
        field.subarray(end + 1),
        start + end + 1,
      );
    return String.fromCharCode(...field.subarray(0, end));
  }

  #unnamedTargetName(start: number): null {
    if (this.firstUnnamedName === undefined)
      this.firstUnnamedName = firstNonzeroOffset(
        this.bytes.subarray(start, start + TARGET_NAME_BYTES),
        start,
      );
    return null;
  }

  #unlisted(describe: () => string): void {
    this.unlistedCount += 1;
    if (this.unlisted.length < NAMED_ELEMENTS) this.unlisted.push(describe());
  }
}

const elementText = (element: DfuSeElement): string =>
  `target ${String(element.targetIndex)} element ${String(element.elementIndex)} (${hex32(element.address)}-${hex32(element.address + element.bytes.length - 1)})`;

const overlappingElements = (elements: readonly DfuSeElement[]) => {
  const ordered = [...elements].sort(
    (left, right) =>
      left.alternateSetting - right.alternateSetting ||
      left.address - right.address,
  );
  let count = 0;
  const descriptions: string[] = [];
  let reach: DfuSeElement | undefined;
  for (const element of ordered) {
    if (
      reach === undefined ||
      reach.alternateSetting !== element.alternateSetting
    ) {
      reach = element;
      continue;
    }
    const reachEnd = reach.address + reach.bytes.length;
    if (element.address < reachEnd) {
      count += 1;
      if (descriptions.length < NAMED_ELEMENTS)
        descriptions.push(
          `${elementText(element)} overlaps ${elementText(reach)} in alternate setting ${String(element.alternateSetting)}`,
        );
    }
    if (element.address + element.bytes.length > reachEnd) reach = element;
  }
  return { count, descriptions };
};
