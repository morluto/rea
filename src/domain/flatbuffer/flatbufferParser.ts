import {
  captureParseFailure,
  malformedInput,
  truncatedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import type { Result } from "../result.js";
import {
  FLATBUFFER_FORMAT,
  FLATBUFFER_MAX_DEPTH,
  FLATBUFFER_MAX_DIAGNOSTICS,
  FLATBUFFER_MAX_FIELDS,
  FLATBUFFER_MAX_FIELDS_PER_TABLE,
  FLATBUFFER_MAX_TABLES,
  FLATBUFFER_MAX_VECTOR_PREVIEW_ELEMENTS,
} from "./flatbufferLimits.js";
import type {
  FlatBufferDiagnostic,
  FlatBufferDiagnosticCode,
  FlatBufferFieldSummary,
  FlatBufferSummary,
  FlatBufferTableSummary,
} from "./flatbufferFormat.js";
import {
  classifyField,
  flatBufferFieldSummary,
  isInBounds,
  printableIdentifier,
  probeTable,
  readI32,
  readU16,
  readU32,
  type VTableInfo,
} from "./flatbufferStructure.js";

interface SummaryState {
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly tables: FlatBufferTableSummary[];
  readonly visited: Set<number>;
  readonly diagnostics: FlatBufferDiagnostic[];
  truncated: boolean;
  fieldCount: number;
  stringCount: number;
  vectorCount: number;
}

interface RootFacts {
  readonly rootOffset: number;
  readonly vtable: VTableInfo;
  readonly fileIdentifier: string | null;
}

const addDiagnostic = (
  state: SummaryState,
  offset: number,
  code: FlatBufferDiagnosticCode,
  message: string,
): void => {
  if (state.diagnostics.length >= FLATBUFFER_MAX_DIAGNOSTICS) {
    state.truncated = true;
    return;
  }
  state.diagnostics.push({ offset, code, message });
};

const validateRoot = (bytes: Uint8Array, size: number): RootFacts => {
  const rootOffset = readU32(bytes, 0);
  if (rootOffset < 4 || rootOffset % 4 !== 0)
    throw malformedInput(
      FLATBUFFER_FORMAT,
      "The FlatBuffer root table offset is outside the file.",
      { field: "root_offset", offset: 0 },
    );
  if (!isInBounds(size, rootOffset, 4))
    throw truncatedInput(
      FLATBUFFER_FORMAT,
      "The file ends before the FlatBuffer root table.",
      {
        field: "root_table",
        offset: 0,
        extent: { availableBytes: size, requiredBytes: rootOffset + 4 },
      },
    );
  const vtableOffset = rootOffset - readI32(bytes, rootOffset);
  if (vtableOffset < 0)
    throw malformedInput(
      FLATBUFFER_FORMAT,
      "The FlatBuffer root table points to a vtable before the file.",
      { field: "root_vtable", offset: rootOffset },
    );
  if (!isInBounds(size, vtableOffset, 4))
    throw truncatedInput(
      FLATBUFFER_FORMAT,
      "The file ends before the FlatBuffer root vtable.",
      {
        field: "root_vtable",
        offset: rootOffset,
        extent: { availableBytes: size, requiredBytes: vtableOffset + 4 },
      },
    );
  const vtableBytes = readU16(bytes, vtableOffset);
  const tableBytes = readU16(bytes, vtableOffset + 2);
  if (vtableBytes < 4 || vtableBytes % 2 !== 0)
    throw malformedInput(
      FLATBUFFER_FORMAT,
      "The FlatBuffer root vtable size is invalid.",
      { field: "root_vtable", offset: vtableOffset },
    );
  if (!isInBounds(size, vtableOffset, vtableBytes))
    throw truncatedInput(
      FLATBUFFER_FORMAT,
      "The file ends inside the FlatBuffer root vtable.",
      {
        field: "root_vtable",
        offset: rootOffset,
        extent: {
          availableBytes: size,
          requiredBytes: vtableOffset + vtableBytes,
        },
      },
    );
  if (tableBytes < 4)
    throw malformedInput(
      FLATBUFFER_FORMAT,
      "The FlatBuffer root table size is invalid.",
      { field: "root_table", offset: rootOffset },
    );
  if (!isInBounds(size, rootOffset, tableBytes))
    throw truncatedInput(
      FLATBUFFER_FORMAT,
      "The file ends inside the FlatBuffer root table.",
      {
        field: "root_table",
        offset: rootOffset,
        extent: {
          availableBytes: size,
          requiredBytes: rootOffset + tableBytes,
        },
      },
    );
  return {
    rootOffset,
    vtable: { vtableOffset, vtableBytes, tableBytes },
    fileIdentifier: rootOffset >= 8 ? printableIdentifier(bytes, 4) : null,
  };
};

interface FieldContext {
  readonly state: SummaryState;
  readonly path: string;
  readonly slot: number;
  readonly enqueue: (offset: number, childPath: string) => void;
}

interface TableContext {
  readonly state: SummaryState;
  readonly offset: number;
  readonly path: string;
  readonly enqueue: (offset: number, childPath: string) => void;
}

const collectVectorChildren = (
  context: FieldContext,
  vectorOffset: number,
  elementCount: number,
): void => {
  const count = Math.min(elementCount, FLATBUFFER_MAX_VECTOR_PREVIEW_ELEMENTS);
  for (let elementIndex = 0; elementIndex < count; elementIndex += 1) {
    const elementPosition = vectorOffset + 4 + elementIndex * 4;
    if (!isInBounds(context.state.size, elementPosition, 4)) break;
    const relative = readU32(context.state.bytes, elementPosition);
    if (relative === 0) continue;
    const childOffset = elementPosition + relative;
    if (!Number.isSafeInteger(childOffset) || childOffset >= context.state.size)
      continue;
    context.enqueue(
      childOffset,
      `${context.path}.field[${String(context.slot)}][${String(elementIndex)}]`,
    );
  }
};

const dispatchFieldChildren = (
  context: FieldContext,
  classified: ReturnType<typeof classifyField>,
): void => {
  if (classified.targetOffset === null) return;
  if (classified.kind === "table") {
    context.enqueue(
      classified.targetOffset,
      `${context.path}.field[${String(context.slot)}]`,
    );
    return;
  }
  if (
    classified.kind === "vector" &&
    classified.elementKind === "table" &&
    classified.length !== null
  )
    collectVectorChildren(context, classified.targetOffset, classified.length);
};

const collectTableFields = (
  context: TableContext,
  table: VTableInfo,
  fields: FlatBufferFieldSummary[],
): void => {
  const { state, offset, path, enqueue } = context;
  const tableEnd = offset + table.tableBytes;
  const slots = (table.vtableBytes - 4) / 2;
  for (let slot = 0; slot < slots; slot += 1) {
    const slotPosition = table.vtableOffset + 4 + slot * 2;
    const relative = readU16(state.bytes, slotPosition);
    if (relative === 0) continue;
    if (fields.length >= FLATBUFFER_MAX_FIELDS_PER_TABLE) {
      state.truncated = true;
      addDiagnostic(
        state,
        slotPosition,
        "limit-exceeded",
        `Table ${path} exceeds the ${String(FLATBUFFER_MAX_FIELDS_PER_TABLE)}-field allowance; remaining fields are not summarized.`,
      );
      break;
    }
    if (state.fieldCount >= FLATBUFFER_MAX_FIELDS) {
      state.truncated = true;
      addDiagnostic(
        state,
        slotPosition,
        "limit-exceeded",
        `Field count exceeds the ${String(FLATBUFFER_MAX_FIELDS)}-field allowance; remaining fields are not summarized.`,
      );
      break;
    }
    if (relative < 4 || relative >= table.tableBytes) {
      addDiagnostic(
        state,
        slotPosition,
        relative < 4 ? "invalid-field-offset" : "field-out-of-bounds",
        `Field ${String(slot)} of table ${path} has offset ${String(relative)}, outside its ${String(table.tableBytes)}-byte table.`,
      );
      continue;
    }
    const classified = classifyField(
      state.bytes,
      state.size,
      offset + relative,
      tableEnd,
    );
    if (classified.kind === "string") state.stringCount += 1;
    if (classified.kind === "vector") state.vectorCount += 1;
    state.fieldCount += 1;
    fields.push(flatBufferFieldSummary(slot, relative, classified));
    dispatchFieldChildren({ state, path, slot, enqueue }, classified);
  }
};

const summarizeTable = (
  state: SummaryState,
  offset: number,
  path: string,
  depth: number,
): void => {
  if (state.tables.length >= FLATBUFFER_MAX_TABLES) {
    state.truncated = true;
    addDiagnostic(
      state,
      offset,
      "limit-exceeded",
      `Table count exceeds the ${String(FLATBUFFER_MAX_TABLES)}-table allowance; remaining tables are not summarized.`,
    );
    return;
  }
  if (state.visited.has(offset)) return;
  const table = probeTable(state.bytes, state.size, offset);
  if (table === undefined) {
    addDiagnostic(
      state,
      offset,
      "vtable-out-of-bounds",
      `Table at offset ${String(offset)} has an invalid vtable or table extent.`,
    );
    return;
  }
  state.visited.add(offset);
  const fields: FlatBufferFieldSummary[] = [];
  const children: { readonly offset: number; readonly path: string }[] = [];
  const enqueue = (target: number, childPath: string): void => {
    if (depth + 1 > FLATBUFFER_MAX_DEPTH) {
      state.truncated = true;
      addDiagnostic(
        state,
        target,
        "limit-exceeded",
        `Nested table depth exceeds the ${String(FLATBUFFER_MAX_DEPTH)}-level allowance; deeper tables are not summarized.`,
      );
      return;
    }
    children.push({ offset: target, path: childPath });
  };
  collectTableFields({ state, offset, path, enqueue }, table, fields);
  state.tables.push({
    path,
    offset,
    vtableOffset: table.vtableOffset,
    vtableBytes: table.vtableBytes,
    tableBytes: table.tableBytes,
    fields,
  });
  for (const child of children)
    summarizeTable(state, child.offset, child.path, depth + 1);
};

const flatBufferLimitations = (truncated: boolean): readonly string[] => [
  "FlatBuffer inspection is schema-less: field kinds (scalar, string, vector, table) are inferred from offsets and bounds, so a scalar that points at a plausible structure can be misclassified and enum or union meanings stay unknown.",
  "Inspection is read-only: it does not validate application semantics, decode schema-dependent values, repair the buffer, or execute anything.",
  ...(truncated
    ? [
        "Traversal stopped at a configured table, field, depth or diagnostic allowance; unvisited structure remains unknown.",
      ]
    : []),
];

const decodeFlatBuffer = (
  bytes: Uint8Array,
  fileBytes: number,
): FlatBufferSummary => {
  if (!Number.isSafeInteger(fileBytes) || fileBytes < 12)
    throw truncatedInput(
      FLATBUFFER_FORMAT,
      "The file is too small to hold a FlatBuffer root table.",
      {
        field: "root_offset",
        offset: 0,
        extent: {
          availableBytes: Math.max(0, bytes.length),
          requiredBytes: 12,
        },
      },
    );
  if (bytes.length < fileBytes)
    throw truncatedInput(
      FLATBUFFER_FORMAT,
      "The file ends before its observed size.",
      {
        field: "file",
        offset: bytes.length,
        extent: { availableBytes: bytes.length, requiredBytes: fileBytes },
      },
    );
  const size = Math.min(bytes.length, fileBytes);
  const root = validateRoot(bytes, size);
  const state: SummaryState = {
    bytes,
    size,
    tables: [],
    visited: new Set<number>(),
    diagnostics: [],
    truncated: false,
    fieldCount: 0,
    stringCount: 0,
    vectorCount: 0,
  };
  summarizeTable(state, root.rootOffset, "root", 0);
  return {
    fileBytes: size,
    fileIdentifier: root.fileIdentifier,
    rootOffset: root.rootOffset,
    tables: state.tables,
    tableCount: state.tables.length,
    fieldCount: state.fieldCount,
    stringCount: state.stringCount,
    vectorCount: state.vectorCount,
    truncated: state.truncated,
    diagnostics: state.diagnostics,
    limitations: flatBufferLimitations(state.truncated),
  };
};

export const parseFlatBufferSummary = (
  bytes: Uint8Array,
  fileBytes: number,
): Result<FlatBufferSummary, ParseFailureError> =>
  captureParseFailure(() => decodeFlatBuffer(bytes, fileBytes));
