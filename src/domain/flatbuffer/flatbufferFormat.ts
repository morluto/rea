import {
  probeTable,
  printableIdentifier,
  readU16,
  readU32,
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

export const hasFlatBufferStructure = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 12) return false;
  const size = Math.min(prefix.length, fileSize);
  if (size < 12) return false;
  const rootOffset = readU32(prefix, 0);
  if (rootOffset < 4 || rootOffset % 4 !== 0) return false;
  const root = probeTable(prefix, size, rootOffset);
  if (root === undefined) return false;
  const slots = (root.vtableBytes - 4) / 2;
  let validField = false;
  for (let slot = 0; slot < slots; slot += 1) {
    const relative = readU16(prefix, root.vtableOffset + 4 + slot * 2);
    if (relative === 0) continue;
    if (relative < 4 || relative >= root.tableBytes) return false;
    validField = true;
  }
  if (!validField)
    return rootOffset >= 8 && printableIdentifier(prefix, 4) !== null;
  return true;
};
