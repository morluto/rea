import type {
  FlatBufferFieldKind,
  FlatBufferFieldSummary,
} from "./flatbufferFormat.js";
import { FLATBUFFER_MAX_STRING_PREVIEW_BYTES } from "./flatbufferLimits.js";

export interface VTableInfo {
  readonly vtableOffset: number;
  readonly vtableBytes: number;
  readonly tableBytes: number;
}

export const isInBounds = (
  size: number,
  offset: number,
  length: number,
): boolean =>
  Number.isSafeInteger(offset) &&
  Number.isSafeInteger(length) &&
  offset >= 0 &&
  length >= 0 &&
  offset + length <= size;

export const readU16 = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);

export const readU32 = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16) |
    ((bytes[offset + 3] ?? 0) << 24)) >>>
  0;

export const readI32 = (bytes: Uint8Array, offset: number): number =>
  readU32(bytes, offset) | 0;

export const probeTable = (
  bytes: Uint8Array,
  size: number,
  offset: number,
): VTableInfo | undefined => {
  if (!isInBounds(size, offset, 4)) return undefined;
  const vtableOffset = offset - readI32(bytes, offset);
  if (!isInBounds(size, vtableOffset, 4)) return undefined;
  const vtableBytes = readU16(bytes, vtableOffset);
  const tableBytes = readU16(bytes, vtableOffset + 2);
  if (
    vtableBytes < 4 ||
    vtableBytes % 2 !== 0 ||
    !isInBounds(size, vtableOffset, vtableBytes)
  )
    return undefined;
  if (tableBytes < 4 || !isInBounds(size, offset, tableBytes)) return undefined;
  return { vtableOffset, vtableBytes, tableBytes };
};

export const printableIdentifier = (
  bytes: Uint8Array,
  offset: number,
): string | null => {
  if (!isInBounds(bytes.length, offset, 4)) return null;
  let identifier = "";
  for (let index = 0; index < 4; index += 1) {
    const value = bytes[offset + index] ?? 0;
    if (value < 0x20 || value > 0x7e) return null;
    identifier += String.fromCharCode(value);
  }
  return identifier;
};

export const probeString = (
  bytes: Uint8Array,
  size: number,
  target: number,
): { readonly length: number; readonly preview: string } | undefined => {
  if (target > size - 5) return undefined;
  const length = readU32(bytes, target);
  if (length > size - target - 5) return undefined;
  if ((bytes[target + 4 + length] ?? 1) !== 0) return undefined;
  const previewLength = Math.min(length, FLATBUFFER_MAX_STRING_PREVIEW_BYTES);
  for (let index = 0; index < previewLength; index += 1) {
    const value = bytes[target + 4 + index] ?? 0;
    if (value === 0) return undefined;
    if (value < 0x20 && value !== 0x09 && value !== 0x0a && value !== 0x0d)
      return undefined;
  }
  const preview = new TextDecoder("utf-8", { fatal: false }).decode(
    bytes.subarray(target + 4, target + 4 + previewLength),
  );
  return { length, preview };
};

export const looksLikeVector = (
  bytes: Uint8Array,
  size: number,
  target: number,
): boolean => {
  if (!isInBounds(size, target, 4)) return false;
  const count = readU32(bytes, target);
  return count <= size - target - 4;
};

export const probeVector = (
  bytes: Uint8Array,
  size: number,
  target: number,
):
  | {
      readonly count: number;
      readonly elementKind: FlatBufferFieldKind | null;
    }
  | undefined => {
  if (!looksLikeVector(bytes, size, target)) return undefined;
  const count = readU32(bytes, target);
  if (count === 0) return { count, elementKind: null };
  let elementKind: FlatBufferFieldKind = "scalar";
  if (count <= Math.floor((size - target - 4) / 4)) {
    const firstPosition = target + 4;
    const first = readU32(bytes, firstPosition);
    const elementTarget = firstPosition + first;
    if (
      first !== 0 &&
      Number.isSafeInteger(elementTarget) &&
      elementTarget < size
    ) {
      if (probeTable(bytes, size, elementTarget) !== undefined)
        elementKind = "table";
      else if (probeString(bytes, size, elementTarget) !== undefined)
        elementKind = "string";
      else if (looksLikeVector(bytes, size, elementTarget))
        elementKind = "vector";
    }
  }
  return { count, elementKind };
};

export interface ClassifiedField {
  readonly kind: FlatBufferFieldKind;
  readonly targetOffset: number | null;
  readonly length: number | null;
  readonly elementKind: FlatBufferFieldKind | null;
  readonly preview: string | null;
}

export const scalarField: ClassifiedField = {
  kind: "scalar",
  targetOffset: null,
  length: null,
  elementKind: null,
  preview: null,
};

export const classifyField = (
  bytes: Uint8Array,
  size: number,
  fieldPosition: number,
  tableEnd: number,
): ClassifiedField => {
  if (!isInBounds(tableEnd, fieldPosition, 4)) return scalarField;
  const relative = readU32(bytes, fieldPosition);
  if (relative === 0) return scalarField;
  const target = fieldPosition + relative;
  if (!Number.isSafeInteger(target) || target < 0 || target >= size)
    return scalarField;
  const table = probeTable(bytes, size, target);
  if (table !== undefined)
    return {
      kind: "table",
      targetOffset: target,
      length: table.tableBytes,
      elementKind: null,
      preview: null,
    };
  const string = probeString(bytes, size, target);
  if (string !== undefined)
    return {
      kind: "string",
      targetOffset: target,
      length: string.length,
      elementKind: null,
      preview: string.preview,
    };
  const vector = probeVector(bytes, size, target);
  if (vector !== undefined)
    return {
      kind: "vector",
      targetOffset: target,
      length: vector.count,
      elementKind: vector.elementKind,
      preview: null,
    };
  return scalarField;
};

export const flatBufferFieldSummary = (
  slot: number,
  offset: number,
  classified: ClassifiedField,
): FlatBufferFieldSummary => ({
  slot,
  offset,
  kind: classified.kind,
  targetOffset: classified.targetOffset,
  length: classified.length,
  elementKind: classified.elementKind,
  preview: classified.preview,
});
