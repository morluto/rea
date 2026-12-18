import type { BinaryReader } from "../binaryContainer.js";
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
  createFlatBufferReader,
  flatBufferFieldSummary,
  inspectTable,
  printableIdentifier,
  type VTableInfo,
} from "./flatbufferStructure.js";

interface SummaryState {
  readonly reader: BinaryReader;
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
  readonly table: VTableInfo;
  readonly fileIdentifier: string | null;
}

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

const addDiagnostic = (
  state: SummaryState,
  offset: number,
  code: FlatBufferDiagnosticCode,
  message: string,
): void => {
  state.truncated = true;
  if (state.diagnostics.length >= FLATBUFFER_MAX_DIAGNOSTICS) return;
  state.diagnostics.push({ offset, code, message });
};

const validateRoot = (reader: BinaryReader): RootFacts => {
  const size = reader.bytes.length;
  const rootOffset = reader.u32(0);
  if (rootOffset < 4 || rootOffset % 4 !== 0)
    throw malformedInput(
      FLATBUFFER_FORMAT,
      "The FlatBuffer root table offset is outside the file.",
      { field: "root_offset", offset: 0 },
    );
  const probe = inspectTable(reader, rootOffset);
  if (probe.state === "malformed")
    throw malformedInput(FLATBUFFER_FORMAT, probe.message, {
      field: probe.field,
      offset: probe.offset,
    });
  if (probe.state === "truncated")
    throw truncatedInput(FLATBUFFER_FORMAT, probe.message, {
      field: probe.field,
      offset: probe.offset,
      extent: { availableBytes: size, requiredBytes: probe.requiredBytes },
    });
  return {
    rootOffset,
    table: probe.table,
    fileIdentifier: rootOffset >= 8 ? printableIdentifier(reader, 4) : null,
  };
};

const collectVectorChildren = (
  context: FieldContext,
  vectorOffset: number,
  elementCount: number,
): void => {
  const count = Math.min(elementCount, FLATBUFFER_MAX_VECTOR_PREVIEW_ELEMENTS);
  if (elementCount > count)
    addDiagnostic(
      context.state,
      vectorOffset,
      "limit-exceeded",
      `Vector at offset ${String(vectorOffset)} has ${String(elementCount)} elements; only the first ${String(count)} table elements are summarized.`,
    );
  for (let elementIndex = 0; elementIndex < count; elementIndex += 1) {
    const elementPosition = vectorOffset + 4 + elementIndex * 4;
    if (elementPosition + 4 > context.state.reader.bytes.length) break;
    const relative = context.state.reader.u32(elementPosition);
    if (relative === 0) continue;
    const childOffset = elementPosition + relative;
    if (
      !Number.isSafeInteger(childOffset) ||
      childOffset >= context.state.reader.bytes.length
    )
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
  const size = state.reader.bytes.length;
  const tableEnd = offset + table.tableBytes;
  const slots = (table.vtableBytes - 4) / 2;
  for (let slot = 0; slot < slots; slot += 1) {
    const slotPosition = table.vtableOffset + 4 + slot * 2;
    const relative = state.reader.u16(slotPosition);
    if (relative === 0) continue;
    if (fields.length >= FLATBUFFER_MAX_FIELDS_PER_TABLE) {
      addDiagnostic(
        state,
        slotPosition,
        "limit-exceeded",
        `Table ${path} exceeds the ${String(FLATBUFFER_MAX_FIELDS_PER_TABLE)}-field allowance; remaining fields are not summarized.`,
      );
      break;
    }
    if (state.fieldCount >= FLATBUFFER_MAX_FIELDS) {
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
    const fieldPosition = offset + relative;
    if (fieldPosition >= size || fieldPosition >= tableEnd) {
      addDiagnostic(
        state,
        slotPosition,
        "field-out-of-bounds",
        `Field ${String(slot)} of table ${path} ends outside its table.`,
      );
      continue;
    }
    const classified = classifyField(state.reader, fieldPosition, tableEnd);
    if (classified.kind === "string") state.stringCount += 1;
    if (classified.kind === "vector") state.vectorCount += 1;
    state.fieldCount += 1;
    fields.push(flatBufferFieldSummary(slot, relative, classified));
    if (classified.diagnostic !== undefined)
      addDiagnostic(
        state,
        classified.targetOffset ?? fieldPosition,
        classified.diagnostic.code,
        classified.diagnostic.message,
      );
    dispatchFieldChildren({ state, path, slot, enqueue }, classified);
  }
};

interface TableRequest {
  readonly offset: number;
  readonly path: string;
  readonly depth: number;
  readonly parsedTable?: VTableInfo;
}

const summarizeTable = (state: SummaryState, request: TableRequest): void => {
  const { offset, path, depth, parsedTable } = request;
  if (state.tables.length >= FLATBUFFER_MAX_TABLES) {
    addDiagnostic(
      state,
      offset,
      "limit-exceeded",
      `Table count exceeds the ${String(FLATBUFFER_MAX_TABLES)}-table allowance; remaining tables are not summarized.`,
    );
    return;
  }
  if (state.visited.has(offset)) return;
  let table = parsedTable;
  if (table === undefined) {
    const probe = inspectTable(state.reader, offset);
    if (probe.state === "malformed") {
      addDiagnostic(state, probe.offset, "vtable-out-of-bounds", probe.message);
      return;
    }
    if (probe.state === "truncated") {
      addDiagnostic(state, probe.offset, "table-out-of-bounds", probe.message);
      return;
    }
    table = probe.table;
  }
  state.visited.add(offset);
  const fields: FlatBufferFieldSummary[] = [];
  const children: { readonly offset: number; readonly path: string }[] = [];
  const enqueue = (target: number, childPath: string): void => {
    if (depth + 1 > FLATBUFFER_MAX_DEPTH) {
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
    summarizeTable(state, {
      offset: child.offset,
      path: child.path,
      depth: depth + 1,
    });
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
  const reader = createFlatBufferReader(bytes.subarray(0, size));
  const root = validateRoot(reader);
  const state: SummaryState = {
    reader,
    tables: [],
    visited: new Set<number>(),
    diagnostics: [],
    truncated: false,
    fieldCount: 0,
    stringCount: 0,
    vectorCount: 0,
  };
  summarizeTable(state, {
    offset: root.rootOffset,
    path: "root",
    depth: 0,
    parsedTable: root.table,
  });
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
