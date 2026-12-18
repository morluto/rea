import { BinaryReader } from "../binaryContainer.js";
import { decodeStrictUtf8, isStrictUtf8 } from "../strictUtf8.js";
import {
  FLATBUFFER_FORMAT,
  FLATBUFFER_MAX_STRING_PREVIEW_BYTES,
} from "./flatbufferLimits.js";
import type {
  FlatBufferDiagnosticCode,
  FlatBufferFieldKind,
  FlatBufferFieldSummary,
} from "./flatbufferFormat.js";

export interface VTableInfo {
  readonly vtableOffset: number;
  readonly vtableBytes: number;
  readonly tableBytes: number;
}

export type TableProbe =
  | { readonly state: "ok"; readonly table: VTableInfo }
  | {
      readonly state: "malformed";
      readonly field: string;
      readonly offset: number;
      readonly message: string;
    }
  | {
      readonly state: "truncated";
      readonly field: string;
      readonly offset: number;
      readonly requiredBytes: number;
      readonly message: string;
    };

export const createFlatBufferReader = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    FLATBUFFER_FORMAT,
  );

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

export const inspectTable = (
  reader: BinaryReader,
  offset: number,
): TableProbe => {
  const size = reader.bytes.length;
  if (!Number.isSafeInteger(offset) || offset < 0)
    return {
      state: "malformed",
      field: "table",
      offset: Math.max(0, offset),
      message: `Table offset ${String(offset)} is not a valid file offset.`,
    };
  if (offset + 4 > size)
    return {
      state: "truncated",
      field: "table",
      offset,
      requiredBytes: offset + 4,
      message: "The file ends before the FlatBuffer table header.",
    };
  const vtableOffset = offset - reader.i32(offset);
  if (vtableOffset < 0 || vtableOffset >= size)
    return {
      state: "malformed",
      field: "vtable",
      offset,
      message: `Table at offset ${String(offset)} points to a vtable outside the file.`,
    };
  if (vtableOffset + 4 > size)
    return {
      state: "truncated",
      field: "vtable",
      offset: vtableOffset,
      requiredBytes: vtableOffset + 4,
      message: "The file ends before the FlatBuffer vtable header.",
    };
  const vtableBytes = reader.u16(vtableOffset);
  const tableBytes = reader.u16(vtableOffset + 2);
  if (vtableBytes < 4 || vtableBytes % 2 !== 0)
    return {
      state: "malformed",
      field: "vtable",
      offset: vtableOffset,
      message: "The FlatBuffer vtable size is invalid.",
    };
  if (vtableOffset + vtableBytes > size)
    return {
      state: "truncated",
      field: "vtable",
      offset: vtableOffset,
      requiredBytes: vtableOffset + vtableBytes,
      message: "The file ends inside the FlatBuffer vtable.",
    };
  if (tableBytes < 4)
    return {
      state: "malformed",
      field: "table",
      offset,
      message: "The FlatBuffer table size is invalid.",
    };
  if (offset + tableBytes > size)
    return {
      state: "truncated",
      field: "table",
      offset,
      requiredBytes: offset + tableBytes,
      message: "The file ends inside the FlatBuffer table.",
    };
  return {
    state: "ok",
    table: { vtableOffset, vtableBytes, tableBytes },
  };
};

export const probeTable = (
  reader: BinaryReader,
  offset: number,
): VTableInfo | undefined => {
  const probe = inspectTable(reader, offset);
  return probe.state === "ok" ? probe.table : undefined;
};

export const printableIdentifier = (
  reader: BinaryReader,
  offset: number,
): string | null => {
  if (!isInBounds(reader.bytes.length, offset, 4)) return null;
  let identifier = "";
  for (let index = 0; index < 4; index += 1) {
    const value = reader.u8(offset + index);
    if (value < 0x20 || value > 0x7e) return null;
    identifier += String.fromCharCode(value);
  }
  return identifier;
};

const isContinuationByte = (value: number): boolean => (value & 0xc0) === 0x80;

const previewBoundary = (
  reader: BinaryReader,
  start: number,
  length: number,
): number => {
  const limit = Math.min(length, FLATBUFFER_MAX_STRING_PREVIEW_BYTES);
  if (limit === length) return limit;
  let boundary = limit;
  while (boundary > 0 && isContinuationByte(reader.u8(start + boundary)))
    boundary -= 1;
  return boundary;
};

export type StringProbe =
  | {
      readonly state: "ok";
      readonly length: number;
      readonly preview: string;
    }
  | { readonly state: "invalid"; readonly length: number };

export const probeString = (
  reader: BinaryReader,
  target: number,
): StringProbe | undefined => {
  const size = reader.bytes.length;
  if (!isInBounds(size, target, 5)) return undefined;
  const length = reader.u32(target);
  if (length > size - target - 5) return undefined;
  if (reader.u8(target + 4 + length) !== 0) return undefined;
  const previewLimit = Math.min(length, FLATBUFFER_MAX_STRING_PREVIEW_BYTES);
  for (let index = 0; index < previewLimit; index += 1) {
    const value = reader.u8(target + 4 + index);
    if (value === 0) return undefined;
    if (value < 0x20 && value !== 0x09 && value !== 0x0a && value !== 0x0d)
      return undefined;
  }
  const boundary = previewBoundary(reader, target + 4, length);
  const previewBytes = reader.bytes.subarray(target + 4, target + 4 + boundary);
  if (!isStrictUtf8(previewBytes)) return { state: "invalid", length };
  return {
    state: "ok",
    length,
    preview: decodeStrictUtf8(previewBytes, "preserve"),
  };
};

export const looksLikeVector = (
  reader: BinaryReader,
  target: number,
): boolean => {
  const size = reader.bytes.length;
  if (!isInBounds(size, target, 4)) return false;
  const count = reader.u32(target);
  return count <= size - target - 4;
};

export const probeVector = (
  reader: BinaryReader,
  target: number,
):
  | {
      readonly count: number;
      readonly elementKind: FlatBufferFieldKind | null;
    }
  | undefined => {
  if (!looksLikeVector(reader, target)) return undefined;
  const size = reader.bytes.length;
  const count = reader.u32(target);
  if (count === 0) return { count, elementKind: null };
  let elementKind: FlatBufferFieldKind = "scalar";
  if (count <= Math.floor((size - target - 4) / 4)) {
    const firstPosition = target + 4;
    const first = reader.u32(firstPosition);
    const elementTarget = firstPosition + first;
    if (
      first !== 0 &&
      Number.isSafeInteger(elementTarget) &&
      elementTarget < size
    ) {
      if (probeTable(reader, elementTarget) !== undefined)
        elementKind = "table";
      else if (probeString(reader, elementTarget)?.state === "ok")
        elementKind = "string";
      else if (looksLikeVector(reader, elementTarget)) elementKind = "vector";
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
  readonly diagnostic?: {
    readonly code: FlatBufferDiagnosticCode;
    readonly message: string;
  };
}

export const scalarField: ClassifiedField = {
  kind: "scalar",
  targetOffset: null,
  length: null,
  elementKind: null,
  preview: null,
};

export const classifyField = (
  reader: BinaryReader,
  fieldPosition: number,
  tableEnd: number,
): ClassifiedField => {
  if (!isInBounds(tableEnd, fieldPosition, 4)) return scalarField;
  const relative = reader.u32(fieldPosition);
  if (relative === 0) return scalarField;
  const target = fieldPosition + relative;
  const size = reader.bytes.length;
  if (!Number.isSafeInteger(target) || target < 0 || target >= size)
    return scalarField;
  const table = probeTable(reader, target);
  if (table !== undefined)
    return {
      kind: "table",
      targetOffset: target,
      length: table.tableBytes,
      elementKind: null,
      preview: null,
    };
  const string = probeString(reader, target);
  if (string !== undefined) {
    if (string.state === "invalid")
      return {
        kind: "string",
        targetOffset: target,
        length: string.length,
        elementKind: null,
        preview: null,
        diagnostic: {
          code: "invalid-string",
          message: `String field at offset ${String(target)} is not valid UTF-8.`,
        },
      };
    return {
      kind: "string",
      targetOffset: target,
      length: string.length,
      elementKind: null,
      preview: string.preview,
    };
  }
  const vector = probeVector(reader, target);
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
