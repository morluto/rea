import { FLATBUFFER_MAX_RECOGNITION_BYTES } from "./flatbufferLimits.js";
import {
  createFlatBufferReader,
  printableIdentifier,
} from "./flatbufferStructure.js";

export type FlatBufferFieldKind =
  | "scalar"
  | "string"
  | "vector"
  | "table"
  | "unknown";

export interface FlatBufferFieldSummary {
  readonly slot: number;
  readonly offset: number;
  readonly kind: FlatBufferFieldKind;
  readonly targetOffset: number | null;
  readonly length: number | null;
  readonly elementKind: FlatBufferFieldKind | null;
  readonly preview: string | null;
}

export interface FlatBufferTableSummary {
  readonly path: string;
  readonly offset: number;
  readonly vtableOffset: number;
  readonly vtableBytes: number;
  readonly tableBytes: number;
  readonly fields: readonly FlatBufferFieldSummary[];
}

export type FlatBufferDiagnosticCode =
  | "truncated"
  | "vtable-out-of-bounds"
  | "table-out-of-bounds"
  | "field-out-of-bounds"
  | "invalid-field-offset"
  | "invalid-string"
  | "invalid-vector"
  | "limit-exceeded";

export interface FlatBufferDiagnostic {
  readonly offset: number;
  readonly code: FlatBufferDiagnosticCode;
  readonly message: string;
}

export interface FlatBufferSummary {
  readonly fileBytes: number;
  readonly fileIdentifier: string | null;
  readonly rootOffset: number;
  readonly tables: readonly FlatBufferTableSummary[];
  readonly tableCount: number;
  readonly fieldCount: number;
  readonly stringCount: number;
  readonly vectorCount: number;
  readonly truncated: boolean;
  readonly diagnostics: readonly FlatBufferDiagnostic[];
  readonly limitations: readonly string[];
}

export type FlatBufferRecognition =
  | { readonly state: "recognized" }
  | { readonly state: "rejected" }
  | {
      readonly state: "needs-input";
      readonly neededPrefixBytes: number;
    };

const needsInput = (neededPrefixBytes: number): FlatBufferRecognition =>
  neededPrefixBytes <= FLATBUFFER_MAX_RECOGNITION_BYTES
    ? { state: "needs-input", neededPrefixBytes }
    : { state: "rejected" };

const isRootOffsetValid = (rootOffset: number, fileSize: number): boolean =>
  rootOffset >= 4 && rootOffset % 4 === 0 && rootOffset + 4 <= fileSize;

const isValidVtableExtent = (facts: {
  readonly vtableOffset: number;
  readonly vtableBytes: number;
  readonly tableBytes: number;
  readonly rootOffset: number;
  readonly fileSize: number;
}): boolean =>
  facts.vtableBytes >= 4 &&
  facts.vtableBytes % 2 === 0 &&
  facts.vtableOffset + facts.vtableBytes <= facts.fileSize &&
  facts.tableBytes >= 4 &&
  facts.rootOffset + facts.tableBytes <= facts.fileSize;

type RootTableProbe =
  | {
      readonly state: "ok";
      readonly rootOffset: number;
      readonly vtableOffset: number;
      readonly vtableBytes: number;
      readonly tableBytes: number;
    }
  | FlatBufferRecognition;

const probeRootTable = (
  reader: ReturnType<typeof createFlatBufferReader>,
  prefixLength: number,
  fileSize: number,
): RootTableProbe => {
  const rootOffset = reader.u32(0);
  if (!isRootOffsetValid(rootOffset, fileSize)) return { state: "rejected" };
  if (rootOffset + 4 > prefixLength) return needsInput(rootOffset + 4);
  const vtableOffset = rootOffset - reader.i32(rootOffset);
  if (vtableOffset < 0 || vtableOffset + 4 > fileSize)
    return { state: "rejected" };
  if (vtableOffset + 4 > prefixLength) return needsInput(vtableOffset + 4);
  const vtableBytes = reader.u16(vtableOffset);
  const tableBytes = reader.u16(vtableOffset + 2);
  if (
    !isValidVtableExtent({
      vtableOffset,
      vtableBytes,
      tableBytes,
      rootOffset,
      fileSize,
    })
  )
    return { state: "rejected" };
  if (vtableOffset + vtableBytes > prefixLength)
    return needsInput(vtableOffset + vtableBytes);
  return {
    state: "ok",
    rootOffset,
    vtableOffset,
    vtableBytes,
    tableBytes,
  };
};

const validateFieldSlots = (facts: {
  readonly reader: ReturnType<typeof createFlatBufferReader>;
  readonly rootOffset: number;
  readonly vtableOffset: number;
  readonly vtableBytes: number;
  readonly tableBytes: number;
}): boolean => {
  const { reader, rootOffset, vtableOffset, vtableBytes, tableBytes } = facts;
  const slots = (vtableBytes - 4) / 2;
  let validField = false;
  for (let slot = 0; slot < slots; slot += 1) {
    const relative = reader.u16(vtableOffset + 4 + slot * 2);
    if (relative === 0) continue;
    if (relative < 4 || relative >= tableBytes) return false;
    validField = true;
  }
  return (
    validField || (rootOffset >= 8 && printableIdentifier(reader, 4) !== null)
  );
};

export const flatBufferRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): FlatBufferRecognition => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 12)
    return { state: "rejected" };
  if (prefix.length < 4) return needsInput(Math.min(12, fileSize));
  const reader = createFlatBufferReader(prefix);
  const root = probeRootTable(reader, prefix.length, fileSize);
  if (root.state !== "ok") return root;
  return validateFieldSlots({
    reader,
    rootOffset: root.rootOffset,
    vtableOffset: root.vtableOffset,
    vtableBytes: root.vtableBytes,
    tableBytes: root.tableBytes,
  })
    ? { state: "recognized" }
    : { state: "rejected" };
};

export const hasFlatBufferStructure = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => flatBufferRecognition(prefix, fileSize).state === "recognized";
