import { sha256Hex } from "../../kernel/sha256Hex.js";
import { BinaryReader, bufferView } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import type { KnownCoverageStatus } from "../coverage.js";
import { knownCoverage } from "../coverageAccumulator.js";
import type { JvmClassMetadata } from "../formatMetadata/jvmClassMetadata.js";
import {
  JAVA_5_MAJOR_VERSION,
  isLegalFieldDescriptor,
  isLegalFieldName,
} from "./jvmDebugDescriptors.js";
import {
  SPLIT_VERIFIER_MAJOR_VERSION,
  decodeInstructionBoundariesSteps,
  type InstructionBoundaries,
} from "./jvmInstructionBoundaries.js";
import { matchUtf8Constant } from "./jvmModifiedUtf8.js";

export interface JvmDebugMetadataOptions {
  readonly methodName?: string;
  readonly descriptor?: string;
  readonly methodOffset: number;
  readonly methodLimit: number;
  readonly rowOffset: number;
  readonly rowLimit: number;
  readonly extensionOffset: number;
  readonly extensionLimit: number;
  readonly maxReportBytes: number;
}

export interface JvmDebugAttribute {
  readonly name: string;
  readonly byteOffset: number;
  readonly info: Uint8Array;
}

export interface JvmDebugMethodIdentity {
  readonly index: number;
  readonly byte_offset: number;
  readonly byte_length: number;
  readonly access_flags: number;
  readonly name_index: number;
  readonly descriptor_index: number;
}

interface DebugConstantLookup {
  readonly debugUtf8: (slot: number) => string | null;
  readonly debugUtf8MaxJsonBytes: (slot: number) => number;
}

interface DebugCode {
  readonly complete: boolean;
  readonly byte_offset: number;
  readonly bytes: Uint8Array;
  readonly max_locals: number;
  readonly attributes: readonly JvmDebugAttribute[];
}

type TablePresence = "absent" | "present" | "malformed" | "unread";
type MethodState =
  | "present"
  | "partial"
  | "stripped"
  | "malformed"
  | "not-applicable";
type LocalScope =
  | "aligned"
  | "in-code"
  | "misaligned"
  | "out-of-range"
  | "unknown";

interface DebugTable<Row> {
  readonly presence: TablePresence;
  readonly declared_count: number;
  readonly row_offset: number;
  readonly next_row_offset: number | null;
  readonly report_budget_exhausted: boolean;
  readonly coverage: KnownCoverageStatus;
  readonly rows: readonly Row[];
}

interface LineRow {
  readonly start_pc: number;
  readonly line_number: number;
  readonly out_of_range: boolean;
}

interface LocalRow {
  readonly start_pc: number;
  readonly length: number;
  readonly name_index: number;
  readonly name: string | null;
  readonly slot: number;
  readonly scope: LocalScope;
}

interface VariableRow extends LocalRow {
  readonly descriptor_index: number;
  readonly descriptor: string | null;
}

interface VariableTypeRow extends LocalRow {
  readonly signature_index: number;
  readonly signature: string | null;
}

interface DebugMethod extends JvmDebugMethodIdentity {
  readonly name: string | null;
  readonly descriptor: string | null;
  readonly state: MethodState;
  readonly has_code: boolean;
  readonly code_byte_offset: number | null;
  readonly code_byte_length: number | null;
  readonly max_locals: number | null;
  readonly line_number_table: DebugTable<LineRow>;
  readonly local_variable_table: DebugTable<VariableRow>;
  readonly local_variable_type_table: DebugTable<VariableTypeRow>;
  readonly ambiguous_line_pcs: readonly number[];
  readonly reused_slots: readonly number[];
}

type ClaimBytes = (n: number) => boolean;
const DEBUG_SCAN_BATCH_SIZE = 128;

interface DebugTables {
  readonly lines: DebugTable<LineRow>;
  readonly locals: DebugTable<VariableRow>;
  readonly types: DebugTable<VariableTypeRow>;
}

const emptyTable = <Row>(presence: "absent" | "unread"): DebugTable<Row> => ({
  presence,
  declared_count: 0,
  row_offset: 0,
  next_row_offset: null,
  report_budget_exhausted: false,
  coverage: knownCoverage(presence === "absent"),
  rows: [],
});

function* readTableSteps<Row>(
  code: DebugCode,
  name: string,
  stride: 4 | 10,
  options: JvmDebugMetadataOptions,
  claim: ClaimBytes,
  checkpoint: () => boolean,
  decode: (reader: BinaryReader, at: number) => Generator<void, Row>,
  isValid: (row: Row) => boolean,
  rowCost: (reader: BinaryReader, at: number) => number,
): Generator<void, DebugTable<Row>> {
  let found = false;
  let malformed = false;
  let countsReadable = true;
  let declared = 0;
  let available = 0;
  let pageFull = false;
  let reportBudgetExhausted = false;
  const rows: Row[] = [];
  for (const attribute of code.attributes) {
    if (checkpoint()) yield;
    if (attribute.name !== name) continue;
    found = true;
    const reader = new BinaryReader(bufferView(attribute.info), false, name);
    if (attribute.info.length < 2) {
      malformed = true;
      countsReadable = false;
      continue;
    }
    const count = reader.u16(0);
    declared += count;
    const bytes = attribute.info.length - 2;
    if (bytes !== count * stride) malformed = true;
    const framedRows = Math.min(count, Math.floor(bytes / stride));
    const first = Math.max(0, options.rowOffset - available);
    for (let index = first; !pageFull && index < framedRows; index += 1) {
      const at = 2 + index * stride;
      if (rows.length >= options.rowLimit) {
        pageFull = true;
        break;
      }
      if (!claim(rowCost(reader, at))) {
        pageFull = true;
        reportBudgetExhausted = true;
        break;
      }
      const row = yield* decode(reader, at);
      if (!isValid(row)) malformed = true;
      rows.push(row);
    }
    available += framedRows;
  }
  if (!found) return emptyTable(code.complete ? "absent" : "unread");
  const coveredThrough = options.rowOffset + rows.length;
  return {
    presence: malformed ? "malformed" : "present",
    declared_count: declared,
    row_offset: options.rowOffset,
    next_row_offset:
      rows.length > 0 && coveredThrough < available ? coveredThrough : null,
    report_budget_exhausted: reportBudgetExhausted,
    coverage: knownCoverage(
      code.complete &&
        countsReadable &&
        options.rowOffset === 0 &&
        rows.length === declared,
    ),
    rows,
  };
}

const scopeClassifier = (
  code: Uint8Array,
  major: number,
  checkpoint: () => boolean,
) => {
  let boundaries: InstructionBoundaries | null | undefined;
  return function* (
    start: number,
    length: number,
  ): Generator<void, LocalScope> {
    const end = start + length;
    if (start >= code.length || end > code.length) return "out-of-range";
    if (major < SPLIT_VERIFIER_MAJOR_VERSION) return "in-code";
    if (boundaries === undefined) {
      const decoded = yield* decodeInstructionBoundariesSteps(
        code,
        major,
        checkpoint,
      );
      boundaries = decoded.ok ? decoded.value : null;
    }
    if (boundaries === null) return "unknown";
    return boundaries.startsAt(start) &&
      (end === code.length || boundaries.startsAt(end))
      ? "aligned"
      : "misaligned";
  };
};

function* readDebugTablesSteps(
  code: DebugCode,
  major: number,
  pool: DebugConstantLookup,
  options: JvmDebugMetadataOptions,
  claim: ClaimBytes,
  checkpoint: () => boolean,
): Generator<void, DebugTables> {
  const scopeOf = scopeClassifier(code.bytes, major, checkpoint);
  function* local(reader: BinaryReader, at: number): Generator<void, LocalRow> {
    if (checkpoint()) yield;
    const start_pc = reader.u16(at);
    const length = reader.u16(at + 2);
    const name_index = reader.u16(at + 4);
    return {
      start_pc,
      length,
      name_index,
      name: pool.debugUtf8(name_index),
      slot: reader.u16(at + 8),
      scope: yield* scopeOf(start_pc, length),
    };
  }
  const legalName = ({ name }: LocalRow): boolean =>
    name !== null && isLegalFieldName(name, major);
  const legalScope = ({ scope }: LocalRow): boolean =>
    scope === "aligned" || scope === "in-code";
  const localCost = (reader: BinaryReader, at: number): number =>
    192 +
    pool.debugUtf8MaxJsonBytes(reader.u16(at + 4)) +
    pool.debugUtf8MaxJsonBytes(reader.u16(at + 6));
  const lines = yield* readTableSteps(
    code,
    "LineNumberTable",
    4,
    options,
    claim,
    checkpoint,
    function* (reader, at): Generator<void, LineRow> {
      if (checkpoint()) yield;
      const start_pc = reader.u16(at);
      return {
        start_pc,
        line_number: reader.u16(at + 2),
        out_of_range: start_pc >= code.bytes.length,
      };
    },
    (row) => !row.out_of_range,
    () => 80,
  );
  const locals = yield* readTableSteps(
    code,
    "LocalVariableTable",
    10,
    options,
    claim,
    checkpoint,
    function* (reader, at): Generator<void, VariableRow> {
      const descriptor_index = reader.u16(at + 6);
      return {
        ...(yield* local(reader, at)),
        descriptor_index,
        descriptor: pool.debugUtf8(descriptor_index),
      };
    },
    (row) =>
      legalScope(row) &&
      legalName(row) &&
      row.descriptor !== null &&
      isLegalFieldDescriptor(row.descriptor, major) &&
      row.slot + (row.descriptor === "J" || row.descriptor === "D" ? 1 : 0) <
        code.max_locals,
    localCost,
  );
  if (major < JAVA_5_MAJOR_VERSION)
    return { lines, locals, types: emptyTable<VariableTypeRow>("absent") };
  const types = yield* readTableSteps(
    code,
    "LocalVariableTypeTable",
    10,
    options,
    claim,
    checkpoint,
    function* (reader, at): Generator<void, VariableTypeRow> {
      const signature_index = reader.u16(at + 6);
      return {
        ...(yield* local(reader, at)),
        signature_index,
        signature: pool.debugUtf8(signature_index),
      };
    },
    (row) =>
      legalScope(row) &&
      legalName(row) &&
      row.signature !== null &&
      row.slot < code.max_locals,
    localCost,
  );
  return { lines, ...matchLocalTables(locals, types) };
}

const localKey = (row: LocalRow): string =>
  [row.start_pc, row.length, row.name_index, row.slot].join(":");

const matchLocalTables = (
  locals: DebugTable<VariableRow>,
  types: DebugTable<VariableTypeRow>,
) => {
  if (locals.coverage !== "complete" || locals.declared_count === 0)
    return { locals, types };
  const seen = new Set<string>();
  let duplicateLocal = false;
  for (const row of locals.rows) {
    const key = localKey(row);
    if (seen.has(key)) duplicateLocal = true;
    seen.add(key);
  }
  let unmatchedType = false;
  for (const row of types.rows) {
    if (!seen.delete(localKey(row))) unmatchedType = true;
  }
  return {
    locals: duplicateLocal
      ? { ...locals, presence: "malformed" as const }
      : locals,
    types: unmatchedType ? { ...types, presence: "malformed" as const } : types,
  };
};

const methodState = (code: DebugCode, tables: DebugTables): MethodState => {
  const { lines, locals, types } = tables;
  const applicable = [lines, locals, types];
  if (
    !code.complete ||
    applicable.some(({ presence }) => presence === "malformed")
  )
    return "malformed";
  if (applicable.some(({ coverage }) => coverage === "partial"))
    return "partial";
  const hasLines = lines.presence === "present";
  const hasLocals = locals.presence === "present";
  if (hasLines && (hasLocals || code.max_locals === 0)) return "present";
  if (!hasLines && !hasLocals && types.presence === "absent") return "stripped";
  return "partial";
};

const reusedSlots = (rows: readonly LocalRow[]): number[] => {
  const seen = new Set<number>();
  const reused = new Set<number>();
  for (const { slot } of rows) {
    if (seen.has(slot)) reused.add(slot);
    seen.add(slot);
  }
  return [...reused].sort((a, b) => a - b);
};

const ambiguousLines = (rows: readonly LineRow[]): number[] => {
  const lines = new Map<number, number>();
  const ambiguous = new Set<number>();
  for (const { start_pc, line_number } of rows) {
    const previous = lines.get(start_pc);
    if (previous !== undefined && previous !== line_number)
      ambiguous.add(start_pc);
    lines.set(start_pc, line_number);
  }
  return [...ambiguous].sort((a, b) => a - b);
};

export class JvmDebugMetadataCollector {
  readonly #methods: DebugMethod[] = [];
  readonly #matchName;
  readonly #matchDescriptor;
  #matching = 0;
  #unresolved = 0;
  #scannedItems = 0;
  readonly #budget: Budget;
  #unreadableClassAttributes = 0;
  #sourceFile: {
    presence: Exclude<TablePresence, "unread">;
    name: string | null;
  } = {
    presence: "absent",
    name: null,
  };
  #extension: JvmDebugAttribute | null | undefined;

  constructor(private readonly options: JvmDebugMetadataOptions) {
    this.#budget = new Budget(options.maxReportBytes);
    this.#matchName =
      options.methodName === undefined
        ? undefined
        : matchUtf8Constant(options.methodName);
    this.#matchDescriptor =
      options.descriptor === undefined
        ? undefined
        : matchUtf8Constant(options.descriptor);
  }

  #claim = (bytes: number): boolean => this.#budget.tryCharge(bytes);

  checkpoint = (): boolean =>
    ++this.#scannedItems % DEBUG_SCAN_BATCH_SIZE === 0;

  select(name: number, descriptor: number, pool: DebugConstantLookup): boolean {
    const nameMatch =
      this.#matchName === undefined
        ? true
        : this.#matchName(name, pool.debugUtf8);
    const descriptorMatch =
      this.#matchDescriptor === undefined
        ? true
        : this.#matchDescriptor(descriptor, pool.debugUtf8);
    if (nameMatch === false || descriptorMatch === false) return false;
    if (nameMatch === null || descriptorMatch === null) {
      this.#unresolved += 1;
      return false;
    }
    const at = this.#matching++;
    if (
      at < this.options.methodOffset ||
      this.#methods.length >= this.options.methodLimit
    )
      return false;
    if (at !== this.options.methodOffset + this.#methods.length) return false;
    return this.#claim(
      768 +
        pool.debugUtf8MaxJsonBytes(name) +
        pool.debugUtf8MaxJsonBytes(descriptor),
    );
  }

  *addMethodSteps(
    member: JvmDebugMethodIdentity,
    location: "absent" | "unavailable" | "present",
    code: DebugCode | null,
    pool: DebugConstantLookup,
    major: number,
  ): Generator<void> {
    const missing = location === "absent" ? "absent" : "unread";
    const tables =
      code === null
        ? {
            lines: emptyTable<LineRow>(missing),
            locals: emptyTable<VariableRow>(missing),
            types: emptyTable<VariableTypeRow>(missing),
          }
        : yield* readDebugTablesSteps(
            code,
            major,
            pool,
            this.options,
            this.#claim,
            this.checkpoint,
          );
    this.#methods.push({
      ...member,
      name: pool.debugUtf8(member.name_index),
      descriptor: pool.debugUtf8(member.descriptor_index),
      state:
        code !== null
          ? methodState(code, tables)
          : missing === "absent"
            ? "not-applicable"
            : "malformed",
      has_code: location !== "absent",
      code_byte_offset: code?.byte_offset ?? null,
      code_byte_length: code?.bytes.length ?? null,
      max_locals: code?.max_locals ?? null,
      line_number_table: tables.lines,
      local_variable_table: tables.locals,
      local_variable_type_table: tables.types,
      ambiguous_line_pcs: ambiguousLines(tables.lines.rows),
      reused_slots: reusedSlots(tables.locals.rows),
    });
  }

  addClassAttribute(
    attribute: JvmDebugAttribute,
    pool: DebugConstantLookup,
  ): void {
    if (attribute.name === "SourceDebugExtension") {
      this.#extension = this.#extension === undefined ? attribute : null;
      return;
    }
    const sourceIndex =
      attribute.info.length === 2
        ? (attribute.info[0]! << 8) | attribute.info[1]!
        : 0;
    const name =
      this.#sourceFile.presence === "absent"
        ? pool.debugUtf8(sourceIndex)
        : null;
    this.#sourceFile =
      name === null
        ? { presence: "malformed", name: null }
        : { presence: "present", name };
  }

  recordUnreadableClassAttribute(): void {
    this.#unreadableClassAttributes += 1;
  }

  result(metadata: JvmClassMetadata) {
    const extension = this.#extension;
    const extensionEnd =
      extension === null || extension === undefined
        ? 0
        : Math.min(
            extension.info.length,
            this.options.extensionOffset + this.options.extensionLimit,
          );
    const coveredThrough = this.options.methodOffset + this.#methods.length;
    return {
      class: metadata,
      source_file:
        this.#sourceFile.presence === "absent" &&
        this.#unreadableClassAttributes > 0
          ? { presence: "unread" as const, name: null }
          : this.#sourceFile,
      source_debug_extension:
        extension === null || extension === undefined
          ? {
              presence:
                extension === null
                  ? ("malformed" as const)
                  : this.#unreadableClassAttributes > 0
                    ? ("unread" as const)
                    : ("absent" as const),
              byte_offset: null,
              byte_length: null,
              sha256: null,
              range: null,
            }
          : {
              presence: "present" as const,
              byte_offset: extension.byteOffset,
              byte_length: extension.info.length,
              sha256: sha256Hex(extension.info),
              range: {
                offset: this.options.extensionOffset,
                bytes_hex: bufferView(
                  extension.info.subarray(
                    this.options.extensionOffset,
                    extensionEnd,
                  ),
                ).toString("hex"),
                next_offset:
                  extensionEnd < extension.info.length ? extensionEnd : null,
              },
            },
      methods: this.#methods,
      coverage: {
        unreadable_class_attributes: this.#unreadableClassAttributes,
        class_methods: metadata.method_count,
        matching_methods: this.#matching,
        unresolved_methods: this.#unresolved,
        method_offset: this.options.methodOffset,
        next_method_offset:
          coveredThrough < this.#matching ? coveredThrough : null,
      },
    };
  }
}
