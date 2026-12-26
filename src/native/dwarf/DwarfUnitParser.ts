import {
  dwarfLanguageName,
  MAX_DWARF_FORM_DECODE_STEPS,
  MAX_DWARF_STRING_BYTES,
  MAX_DWARF_UNIT_ISSUES,
  type DwarfCompileUnit,
  type DwarfNumberFact,
  type DwarfStringFact,
  type DwarfUnitIssueCode,
} from "../../domain/native/dwarfUnits.js";
import { DwarfAbbrevCache, type DwarfAbbrevEntry } from "./DwarfAbbrev.js";
import { DwarfCursor, readInitialLength } from "./DwarfReader.js";
import type {
  DwarfFieldRelocator,
  DwarfRelocationTarget,
} from "./ElfDebugRelocations.js";
import { isStrictUtf8 } from "../../domain/strictUtf8.js";

const DW_AT_NAME = 0x03;
const DW_AT_STMT_LIST = 0x10;
const DW_AT_LANGUAGE = 0x13;
const DW_AT_COMP_DIR = 0x1b;
const DW_AT_PRODUCER = 0x25;
const DW_AT_STR_OFFSETS_BASE = 0x72;
const DW_AT_DWO_NAME = 0x76;
const DW_AT_GNU_DWO_NAME = 0x2130;

const SLOT_NAME = 0;
const SLOT_STMT_LIST = 1;
const SLOT_LANGUAGE = 2;
const SLOT_COMP_DIR = 3;
const SLOT_PRODUCER = 4;
const SLOT_STR_OFFSETS_BASE = 5;
const SLOT_DWO_NAME = 6;
const SLOT_GNU_DWO_NAME = 7;

const FORM_IMPLICIT_CONST = 0x21;
const FORM_INDIRECT = 0x16;

const RELOCATIONS_UNAPPLIED =
  "Relocatable ELF debug relocations were not applied";

export interface DwarfInfoInput {
  readonly info: Buffer;
  readonly abbrev: Buffer | null;
  readonly str: Buffer | null;
  readonly lineStr: Buffer | null;
  readonly strOffsets: Buffer | null;
  readonly little: boolean;
  readonly infoFileOffset: number | null;
  readonly pageOffset: number;
  readonly pageLimit: number;
  readonly relocate?: DwarfFieldRelocator;
}

export interface DwarfInfoWalk {
  readonly units: DwarfCompileUnit[];
  readonly total_units: number;
  readonly coverage: {
    readonly status: "complete" | "partial";
    readonly reason: string | null;
  };
}

type FormValue =
  | { readonly kind: "string"; readonly raw: Buffer }
  | {
      readonly kind: "string-ref";
      readonly section: "str" | "line_str";
      readonly offset: number;
    }
  | { readonly kind: "strx"; readonly index: number }
  | { readonly kind: "gnu-str-index"; readonly index: number }
  | { readonly kind: "supplementary" }
  | {
      readonly kind: "constant";
      readonly value: bigint;
      readonly width?: number;
    }
  | { readonly kind: "unapplied" }
  | { readonly kind: "skip" }
  | { readonly kind: "unusable"; readonly detail: string }
  | { readonly kind: "capped" };

type FormFailure = "truncated" | "unknown-form" | "indirect-invalid" | "budget";
interface FormFailureResult {
  readonly failure: FormFailure;
  readonly form: number;
}

const FORM_SKIP: FormValue = Object.freeze({ kind: "skip" });
const FORM_SUPPLEMENTARY: FormValue = Object.freeze({ kind: "supplementary" });
const INDEX_OUT_OF_RANGE: FormValue = Object.freeze({
  kind: "unusable",
  detail: "String index exceeds the exact integer range",
});
const OFFSET_OUT_OF_RANGE: FormValue = Object.freeze({
  kind: "unusable",
  detail: "String offset exceeds the exact integer range",
});
const OPERAND_OUT_OF_RANGE: FormValue = Object.freeze({
  kind: "unusable",
  detail: "Unsigned LEB128 operand exceeds the exact integer range",
});
const FORM_UNAPPLIED: FormValue = Object.freeze({ kind: "unapplied" });
const FORM_CAPPED: FormValue = Object.freeze({ kind: "capped" });
const FORM_FLAG_TRUE: FormValue = Object.freeze({
  kind: "constant",
  value: 1n,
});

interface FormWorkBudget {
  remaining: number;
  refused: boolean;
}

const DECODE_BUDGET_MESSAGE = `DIE attribute decoding exceeds the ${String(MAX_DWARF_FORM_DECODE_STEPS)}-step aggregate work allowance`;

const chargeFormWork = (budget: FormWorkBudget): boolean => {
  if (budget.remaining <= 0) {
    budget.refused = true;
    return false;
  }
  budget.remaining -= 1;
  return true;
};

type FixedUnitFields =
  | "offset"
  | "file_offset"
  | "length"
  | "offset_size"
  | "issues";
type UnitDraft = Omit<DwarfCompileUnit, FixedUnitFields> &
  Readonly<Pick<DwarfCompileUnit, FixedUnitFields>>;

export const parseDwarfCompileUnits = (
  input: DwarfInfoInput,
): DwarfInfoWalk => {
  const cursor = new DwarfCursor(input.info, input.little);
  const abbrev = new DwarfAbbrevCache(
    input.abbrev ?? Buffer.alloc(0),
    input.little,
  );
  const work: FormWorkBudget = {
    remaining: MAX_DWARF_FORM_DECODE_STEPS,
    refused: false,
  };
  const units: DwarfCompileUnit[] = [];
  let total = 0;
  let reason: string | null = null;
  while (cursor.remaining() > 0) {
    const start = cursor.offset;
    const framed = readInitialLength(cursor);
    if (!framed.ok || cursor.remaining() < framed.payloadLength) {
      reason = frameReason(start, framed.ok ? "truncated" : framed.reason);
      break;
    }
    const payloadOffset = cursor.offset;
    cursor.offset = payloadOffset + framed.payloadLength;
    if (total >= input.pageOffset && total < input.pageOffset + input.pageLimit)
      units.push(
        parseUnit(
          input.info.subarray(
            payloadOffset,
            payloadOffset + framed.payloadLength,
          ),
          payloadOffset,
          start,
          framed.offsetSize,
          framed.totalLength,
          input,
          abbrev,
          work,
        ),
      );
    total += 1;
  }
  if (reason === null && work.refused) reason = DECODE_BUDGET_MESSAGE;
  return {
    units,
    total_units: total,
    coverage:
      reason === null
        ? { status: "complete", reason: null }
        : { status: "partial", reason },
  };
};

const frameReason = (
  offset: number,
  reason: "truncated" | "reserved" | "overflow",
): string => {
  const where = `Compile unit at .debug_info offset ${String(offset)}`;
  switch (reason) {
    case "reserved":
      return `${where} uses a reserved initial length and does not frame the next unit.`;
    case "overflow":
      return `${where} has a length above the exact integer range and does not frame the next unit.`;
    default:
      return `${where} is truncated and does not frame the next unit.`;
  }
};

const ABSENT_STRING: DwarfStringFact = Object.freeze({
  state: "absent",
  value: null,
});
const UNKNOWN_STRING: DwarfStringFact = Object.freeze({
  state: "unknown",
  value: null,
});
const UNRESOLVED_STRING: DwarfStringFact = Object.freeze({
  state: "unresolved",
  value: null,
});
const ABSENT_NUMBER: DwarfNumberFact = Object.freeze({
  state: "absent",
  value: null,
});
const UNKNOWN_NUMBER: DwarfNumberFact = Object.freeze({
  state: "unknown",
  value: null,
});
const UNRESOLVED_NUMBER: DwarfNumberFact = Object.freeze({
  state: "unresolved",
  value: null,
});

const parseUnit = (
  payload: Buffer,
  payloadOffset: number,
  offset: number,
  offsetSize: 4 | 8,
  length: number,
  input: DwarfInfoInput,
  abbrev: DwarfAbbrevCache,
  work: FormWorkBudget,
): DwarfCompileUnit => {
  const draft = blankUnit(
    offset,
    input.infoFileOffset === null ? null : input.infoFileOffset + offset,
    length,
    offsetSize,
  );
  const issue = (code: DwarfUnitIssueCode, detail: string): void => {
    if (draft.issues.length < MAX_DWARF_UNIT_ISSUES)
      draft.issues.push({ code, detail });
  };
  if (payload.length === 0) {
    issue("empty_unit", "Unit length is zero");
    return draft;
  }
  const cursor = new DwarfCursor(payload, input.little);
  const version = cursor.u16();
  if (version === null) {
    issue("truncated_header", "Unit version is truncated");
    return draft;
  }
  draft.version = version;
  if (version < 2 || version > 5) {
    issue(
      "unsupported_version",
      `DWARF version ${String(version)} is not read`,
    );
    return draft;
  }
  if (version >= 5) {
    const unitType = cursor.u8();
    if (unitType === null) {
      issue("truncated_header", "Unit type is truncated");
      return draft;
    }
    draft.unit_type = unitType;
  }
  if (version >= 5) {
    const addressSize = cursor.u8();
    if (addressSize === null) {
      issue("truncated_header", "Address size is truncated");
      return draft;
    }
    draft.address_size = addressSize;
  }
  const abbrevField = readOffset(cursor, offsetSize);
  if (abbrevField === null) {
    issue("truncated_header", "Abbreviation offset is truncated");
    return draft;
  }
  if (abbrevField === "overflow") {
    issue(
      "value_out_of_range",
      "Abbreviation offset exceeds the exact integer range",
    );
    return draft;
  }
  const abbrevOffset =
    input.relocate === undefined
      ? BigInt(abbrevField)
      : input.relocate({
          section: ".debug_info",
          offset: payloadOffset + cursor.offset - offsetSize,
          width: offsetSize,
          stored: BigInt(abbrevField),
          target: ".debug_abbrev",
        });
  if (abbrevOffset !== null && abbrevOffset > BigInt(Number.MAX_SAFE_INTEGER)) {
    issue(
      "value_out_of_range",
      "Abbreviation offset exceeds the exact integer range",
    );
    return draft;
  }
  draft.abbrev_offset = abbrevOffset === null ? null : Number(abbrevOffset);
  if (version < 5) {
    const addressSize = cursor.u8();
    if (addressSize === null) {
      issue("truncated_header", "Address size is truncated");
      return draft;
    }
    draft.address_size = addressSize;
  }
  const knownType =
    draft.unit_type === null || (draft.unit_type >= 1 && draft.unit_type <= 6);
  if (!knownType) {
    issue(
      "unknown_unit_type",
      `DW_UT value ${String(draft.unit_type)} has no known header trailer`,
    );
    return draft;
  }
  if (
    draft.address_size === null ||
    draft.address_size < 1 ||
    draft.address_size > 8
  ) {
    issue(
      "unsupported_address_size",
      `Address size ${String(draft.address_size)} is outside 1..8`,
    );
    return draft;
  }
  const trailer =
    draft.unit_type === 4 || draft.unit_type === 5
      ? 8
      : draft.unit_type === 2 || draft.unit_type === 6
        ? 8 + offsetSize
        : 0;
  if (!cursor.skip(trailer)) {
    issue("truncated_header", "Unit header trailer is truncated");
    return draft;
  }
  if (input.abbrev === null) {
    issue("abbrev_unavailable", ".debug_abbrev was not available");
    return draft;
  }
  if (draft.abbrev_offset === null) {
    if (abbrevField !== 0 || !abbrev.holdsOneTable()) {
      issue(
        "unapplied_relocation",
        "Abbreviation offset is an unapplied ET_REL relocation, so no table can be selected",
      );
      return draft;
    }
    draft.abbrev_offset = 0;
  }
  if (draft.abbrev_offset > input.abbrev.length) {
    issue(
      "abbrev_offset_out_of_range",
      `Abbreviation offset ${String(draft.abbrev_offset)} is outside .debug_abbrev`,
    );
    return draft;
  }
  const table = abbrev.get(draft.abbrev_offset);
  if (table.kind === "budget") {
    issue("abbrev_budget", table.message);
    return draft;
  }
  if (table.kind === "malformed") {
    issue("abbrev_malformed", table.message);
    return draft;
  }
  readDie(cursor, payloadOffset, table.entries, draft, input, issue, work);
  return draft;
};

const readOffset = (
  cursor: DwarfCursor,
  offsetSize: 4 | 8,
): number | "overflow" | null => {
  if (offsetSize === 4) return cursor.u32();
  const value = cursor.u64();
  if (value === null) return null;
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return "overflow";
  return Number(value);
};

const wantedFactSlot = (name: number): number => {
  switch (name) {
    case DW_AT_NAME:
      return SLOT_NAME;
    case DW_AT_STMT_LIST:
      return SLOT_STMT_LIST;
    case DW_AT_LANGUAGE:
      return SLOT_LANGUAGE;
    case DW_AT_COMP_DIR:
      return SLOT_COMP_DIR;
    case DW_AT_PRODUCER:
      return SLOT_PRODUCER;
    case DW_AT_STR_OFFSETS_BASE:
      return SLOT_STR_OFFSETS_BASE;
    case DW_AT_DWO_NAME:
      return SLOT_DWO_NAME;
    case DW_AT_GNU_DWO_NAME:
      return SLOT_GNU_DWO_NAME;
    default:
      return -1;
  }
};

const reportFormFailure = (
  reason: FormFailure,
  form: number,
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
): void => {
  if (reason === "unknown-form")
    issue(
      "unknown_form",
      `Unknown DW_FORM ${String(form)} (0x${form.toString(16)})`,
    );
  else if (reason === "indirect-invalid")
    issue(
      "unknown_form",
      "DW_FORM_indirect cannot carry DW_FORM_implicit_const",
    );
  else if (reason === "budget") issue("decode_budget", DECODE_BUDGET_MESSAGE);
  else issue("truncated_die", "DIE attribute value is truncated");
};

type StringOffsetsBase =
  | number
  | "absent"
  | "unknown"
  | "invalid"
  | "unapplied";

const stringOffsetsBase = (
  fact: FormValue | "absent" | "unknown",
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
): StringOffsetsBase => {
  if (fact === "absent" || fact === "unknown") return fact;
  if (fact.kind === "unapplied") return "unapplied";
  if (fact.kind === "unusable") issue("value_out_of_range", fact.detail);
  if (fact.kind !== "constant") return "invalid";
  if (fact.value < 0n || fact.value > BigInt(Number.MAX_SAFE_INTEGER)) {
    issue(
      "value_out_of_range",
      "DW_AT_str_offsets_base exceeds the exact integer range",
    );
    return "invalid";
  }
  return Number(fact.value);
};

const relocationTarget = (
  slot: number,
  value: FormValue,
): DwarfRelocationTarget | null => {
  if (value.kind === "string-ref")
    return value.section === "str" ? ".debug_str" : ".debug_line_str";
  if (value.kind !== "constant") return null;
  if (slot === SLOT_STMT_LIST) return ".debug_line";
  return slot === SLOT_STR_OFFSETS_BASE ? ".debug_str_offsets" : null;
};

const relocateForm = (
  slot: number,
  value: FormValue,
  end: number,
  offsetSize: 4 | 8,
  relocate: DwarfFieldRelocator | undefined,
): FormValue => {
  const target = relocationTarget(slot, value);
  if (relocate === undefined || target === null) return value;
  const reference = value.kind === "string-ref";
  if (!reference && value.kind !== "constant") return value;
  const width = reference ? offsetSize : value.width;
  if (width === undefined) return value;
  const relocated = relocate({
    section: ".debug_info",
    offset: end - width,
    width,
    stored: reference ? BigInt(value.offset) : value.value,
    target,
  });
  if (relocated === null) return FORM_UNAPPLIED;
  if (!reference) return { kind: "constant", value: relocated, width };
  return relocated > BigInt(Number.MAX_SAFE_INTEGER)
    ? OFFSET_OUT_OF_RANGE
    : { ...value, offset: Number(relocated) };
};

const readDie = (
  cursor: DwarfCursor,
  payloadOffset: number,
  entries: ReadonlyMap<number, DwarfAbbrevEntry>,
  draft: UnitDraft,
  input: DwarfInfoInput,
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
  work: FormWorkBudget,
): void => {
  const code = cursor.ulebSafe();
  if (code === -1) {
    issue("truncated_die", "Abbreviation code is truncated");
    return;
  }
  if (code === 0) {
    markAbsent(draft);
    draft.die_complete = true;
    draft.low_pc_present = false;
    return;
  }
  if (code === -2) {
    issue(
      "unknown_abbrev_code",
      "Abbreviation code exceeds the exact integer range",
    );
    return;
  }
  const entry = entries.get(code);
  if (entry === undefined) {
    issue(
      "unknown_abbrev_code",
      `Abbreviation code ${String(code)} was not defined`,
    );
    return;
  }
  draft.tag = entry.tag;
  draft.low_pc_present = entry.hasLowPc;
  const facts: (FormValue | "absent" | "unknown")[] = [
    "absent",
    "absent",
    "absent",
    "absent",
    "absent",
    "absent",
    "absent",
    "absent",
  ];
  const unitContext: FormContext = {
    version: draft.version ?? 0,
    addressSize: draft.address_size ?? 0,
    offsetSize: draft.offset_size,
  };
  let stop = entry.attributes.length;
  for (let index = 0; index < entry.attributes.length; index += 1) {
    const attribute = entry.attributes[index]!;
    const read = readForm(
      cursor,
      attribute.form,
      attribute.implicit,
      unitContext,
      work,
    );
    if ("failure" in read) {
      stop = index;
      reportFormFailure(read.failure, read.form, issue);
      for (let rest = index; rest < entry.attributes.length; rest += 1) {
        const slot = wantedFactSlot(entry.attributes[rest]!.name);
        if (slot >= 0) facts[slot] = "unknown";
      }
      break;
    }
    const slot = wantedFactSlot(attribute.name);
    if (slot >= 0)
      facts[slot] = relocateForm(
        slot,
        read,
        payloadOffset + cursor.offset,
        draft.offset_size,
        input.relocate,
      );
  }
  draft.die_complete = stop === entry.attributes.length;
  const base = stringOffsetsBase(facts[SLOT_STR_OFFSETS_BASE]!, issue);
  const resolveStringSlot = (slot: number): DwarfStringFact =>
    resolveString(facts[slot]!, draft, input, base, issue);
  draft.name = resolveStringSlot(SLOT_NAME);
  draft.comp_dir = resolveStringSlot(SLOT_COMP_DIR);
  draft.producer = resolveStringSlot(SLOT_PRODUCER);
  draft.dwo_name = mergeDwoName(
    resolveStringSlot(SLOT_DWO_NAME),
    resolveStringSlot(SLOT_GNU_DWO_NAME),
    issue,
  );
  draft.language = resolveNumber(facts[SLOT_LANGUAGE]!, issue);
  draft.language_name =
    draft.language.state === "present" && draft.language.value !== null
      ? dwarfLanguageName(draft.language.value)
      : null;
  draft.stmt_list = resolveNumber(facts[SLOT_STMT_LIST]!, issue);
};

const mergeDwoName = (
  standard: DwarfStringFact,
  gnu: DwarfStringFact,
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
): DwarfStringFact => {
  if (standard.state === "absent") return gnu;
  if (
    standard.state === "present" &&
    gnu.state === "present" &&
    standard.value !== gnu.value
  )
    issue(
      "conflicting_dwo_name",
      "DW_AT_dwo_name and DW_AT_GNU_dwo_name differ; the standard value is kept",
    );
  return standard;
};

const resolveString = (
  fact: FormValue | "absent" | "unknown",
  draft: UnitDraft,
  input: DwarfInfoInput,
  base: StringOffsetsBase,
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
): DwarfStringFact => {
  if (fact === "absent") return ABSENT_STRING;
  if (fact === "unknown") return UNKNOWN_STRING;
  switch (fact.kind) {
    case "string":
      return presentString(fact.raw, issue);
    case "string-ref":
      return presentString(
        lookupString(
          fact.section === "line_str" ? input.lineStr : input.str,
          fact.offset,
          issue,
        ),
        issue,
      );
    case "strx":
    case "gnu-str-index":
      return resolveIndexedString(fact, draft, input, base, issue);
    case "unapplied":
      issue("unapplied_relocation", RELOCATIONS_UNAPPLIED);
      return UNRESOLVED_STRING;
    case "supplementary":
      issue(
        "supplementary_string",
        "String refers to a supplementary object file that was not read",
      );
      return UNRESOLVED_STRING;
    case "unusable":
      issue("value_out_of_range", fact.detail);
      return UNRESOLVED_STRING;
    case "capped":
      issue("string_unresolved", "String exceeds the retained byte cap");
      return UNRESOLVED_STRING;
    default:
      issue("string_unresolved", "Attribute form did not carry a string");
      return UNRESOLVED_STRING;
  }
};

const resolveIndexedString = (
  fact: Extract<FormValue, { kind: "strx" | "gnu-str-index" }>,
  draft: UnitDraft,
  input: DwarfInfoInput,
  base: StringOffsetsBase,
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
): DwarfStringFact => {
  if (base === "invalid") {
    issue(
      "value_out_of_range",
      "DW_AT_str_offsets_base cannot select a string",
    );
    return UNRESOLVED_STRING;
  }
  if (base === "unknown") {
    issue("string_unresolved", "DW_AT_str_offsets_base was not decoded");
    return UNKNOWN_STRING;
  }
  if (base === "unapplied") {
    issue("unapplied_relocation", RELOCATIONS_UNAPPLIED);
    return UNRESOLVED_STRING;
  }
  const gnu = fact.kind === "gnu-str-index";
  const legacyGnu = gnu && (draft.version ?? 5) < 5;
  if (base === "absent" && !legacyGnu) {
    issue(
      "str_offsets_base_absent",
      gnu
        ? "DW_FORM_GNU_str_index has no DW_AT_str_offsets_base in this DWARF 5 unit"
        : "DW_FORM_strx has no DW_AT_str_offsets_base",
    );
    return UNRESOLVED_STRING;
  }
  const strOffset = indexedDebugStrOffset(
    input.strOffsets,
    base === "absent" ? 0 : base,
    fact.index,
    draft.offset_size,
    input.little,
    legacyGnu,
    input.relocate,
  );
  if (strOffset === "unapplied") {
    issue("unapplied_relocation", RELOCATIONS_UNAPPLIED);
    return UNRESOLVED_STRING;
  }
  if (typeof strOffset !== "number") {
    issue(
      "string_unresolved",
      strOffset === "missing"
        ? ".debug_str_offsets was not available"
        : "String offset index is outside .debug_str_offsets or its contribution is invalid",
    );
    return UNRESOLVED_STRING;
  }
  return presentString(lookupString(input.str, strOffset, issue), issue);
};

const presentString = (
  raw: Buffer | null,
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
): DwarfStringFact => {
  if (raw === null) return UNRESOLVED_STRING;
  if (isStrictUtf8(raw))
    return { state: "present", value: raw.toString("utf8") };
  issue(
    "string_not_utf8",
    "String is not valid UTF-8; the value is the raw bytes as Latin-1",
  );
  return { state: "present", value: raw.toString("latin1") };
};

const lookupString = (
  section: Buffer | null,
  offset: number,
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
): Buffer | null => {
  if (section === null) {
    issue("string_unresolved", "String section was not available");
    return null;
  }
  if (offset < 0 || offset > section.length) {
    issue("string_unresolved", "String offset is outside its section");
    return null;
  }
  const end = Math.min(section.length, offset + MAX_DWARF_STRING_BYTES + 1);
  const window = section.subarray(offset, end);
  const nul = window.indexOf(0);
  if (nul < 0) {
    issue(
      "string_unresolved",
      end - offset > MAX_DWARF_STRING_BYTES
        ? "String exceeds the retained byte cap"
        : "String is not NUL-terminated",
    );
    return null;
  }
  return window.subarray(0, nul);
};

const indexedDebugStrOffset = (
  section: Buffer | null,
  base: number,
  index: number,
  offsetSize: 4 | 8,
  little: boolean,
  headerless: boolean,
  relocate: DwarfFieldRelocator | undefined,
): number | "missing" | "out-of-range" | "unapplied" => {
  if (section === null) return "missing";
  let end = section.length;
  if (!headerless) {
    const headerSize = offsetSize === 4 ? 8 : 16;
    if (base < headerSize || base > section.length) return "out-of-range";
    const start = base - headerSize;
    const header = new DwarfCursor(section.subarray(start, base), little);
    const framed = readInitialLength(header);
    if (
      !framed.ok ||
      framed.offsetSize !== offsetSize ||
      framed.payloadLength < 4 ||
      (framed.payloadLength - 4) % offsetSize !== 0 ||
      framed.totalLength > section.length - start ||
      header.u16() !== 5 ||
      header.u16() !== 0
    )
      return "out-of-range";
    end = start + framed.totalLength;
  }
  if (index > Math.floor((Number.MAX_SAFE_INTEGER - base) / offsetSize))
    return "out-of-range";
  const entry = base + index * offsetSize;
  if (entry < 0 || entry > end - offsetSize) return "out-of-range";
  const entryCursor = new DwarfCursor(section, little);
  entryCursor.offset = entry;
  const stored = entryCursor.fixed(offsetSize);
  if (stored === null) return "out-of-range";
  const value =
    relocate === undefined
      ? stored
      : relocate({
          section: ".debug_str_offsets",
          offset: entry,
          width: offsetSize,
          stored,
          target: ".debug_str",
        });
  if (value === null) return "unapplied";
  return value > BigInt(Number.MAX_SAFE_INTEGER)
    ? "out-of-range"
    : Number(value);
};

const resolveNumber = (
  fact: FormValue | "absent" | "unknown",
  issue: (code: DwarfUnitIssueCode, detail: string) => void,
): DwarfNumberFact => {
  if (fact === "absent") return ABSENT_NUMBER;
  if (fact === "unknown") return UNKNOWN_NUMBER;
  if (fact.kind === "unapplied") {
    issue("unapplied_relocation", RELOCATIONS_UNAPPLIED);
    return UNRESOLVED_NUMBER;
  }
  if (fact.kind === "unusable") {
    issue("value_out_of_range", fact.detail);
    return UNRESOLVED_NUMBER;
  }
  if (fact.kind !== "constant") {
    issue(
      "value_unresolved",
      "Numeric attribute form did not carry an integer",
    );
    return UNRESOLVED_NUMBER;
  }
  if (fact.value < 0n || fact.value > 0xffff_ffffn) {
    issue("value_out_of_range", "Attribute integer is outside uint32");
    return UNRESOLVED_NUMBER;
  }
  return { state: "present", value: Number(fact.value) };
};

interface FormContext {
  readonly version: number;
  readonly addressSize: number;
  readonly offsetSize: 4 | 8;
}

const skipForm = (cursor: DwarfCursor, size: number): FormValue | null =>
  cursor.skip(size) ? FORM_SKIP : null;

const constantForm = (cursor: DwarfCursor, size: number): FormValue | null => {
  if (size === 1) {
    const value = cursor.u8();
    return value === null
      ? null
      : { kind: "constant", value: BigInt(value), width: size };
  }
  if (size === 2) {
    const value = cursor.u16();
    return value === null
      ? null
      : { kind: "constant", value: BigInt(value), width: size };
  }
  if (size === 4) {
    const value = cursor.u32();
    return value === null
      ? null
      : { kind: "constant", value: BigInt(value), width: size };
  }
  const value = cursor.fixed(size);
  return value === null ? null : { kind: "constant", value, width: size };
};

const blockLengthForm = (
  cursor: DwarfCursor,
  length: number | null,
): FormValue | null => {
  if (length === null || length < 0 || length > cursor.remaining()) return null;
  return cursor.skip(length) ? FORM_SKIP : null;
};

const strxFixedForm = (
  cursor: DwarfCursor,
  bytes: 1 | 2 | 3 | 4,
): FormValue | null => {
  const index =
    bytes === 1
      ? cursor.u8()
      : bytes === 2
        ? cursor.u16()
        : bytes === 3
          ? cursor.u24()
          : cursor.u32();
  return index === null ? null : { kind: "strx", index };
};

const readForm = (
  cursor: DwarfCursor,
  form: number,
  implicit: bigint | null,
  unit: FormContext,
  work: FormWorkBudget,
): FormValue | FormFailureResult => {
  if (!chargeFormWork(work)) return { failure: "budget", form };
  while (form === FORM_INDIRECT) {
    if (!chargeFormWork(work)) return { failure: "budget", form };
    const inner = cursor.ulebSafe();
    if (inner === -1) return { failure: "truncated", form };
    if (inner === -2 || inner > 0xffff_ffff)
      return { failure: "unknown-form", form: 0xffff_ffff };
    form = inner;
    if (form === FORM_IMPLICIT_CONST)
      return { failure: "indirect-invalid", form };
    implicit = null;
  }
  const value = readDirectForm(cursor, form, implicit, unit);
  return value === null
    ? { failure: "truncated", form }
    : value === "unknown"
      ? { failure: "unknown-form", form }
      : value;
};

const readIndexedOperand = (
  cursor: DwarfCursor,
  form: number,
): FormValue | null => {
  const value = cursor.ulebSafe();
  if (value === -1) return null;
  if (form !== 0x1a && form !== 0x1f02)
    return value === -2 ? OPERAND_OUT_OF_RANGE : FORM_SKIP;
  if (value === -2) return INDEX_OUT_OF_RANGE;
  return form === 0x1f02
    ? { kind: "gnu-str-index", index: value }
    : { kind: "strx", index: value };
};

const readDirectForm = (
  cursor: DwarfCursor,
  form: number,
  implicit: bigint | null,
  unit: FormContext,
): FormValue | "unknown" | null => {
  switch (form) {
    case 0x01:
      return skipForm(cursor, unit.addressSize);
    case 0x03:
      return blockLengthForm(cursor, cursor.u16());
    case 0x04:
      return blockLengthForm(cursor, cursor.u32());
    case 0x05:
      return constantForm(cursor, 2);
    case 0x06:
      return constantForm(cursor, 4);
    case 0x07:
      return constantForm(cursor, 8);
    case 0x08:
      return readInlineString(cursor);
    case 0x09:
    case 0x18:
      return blockLengthForm(cursor, cursor.ulebSafe());
    case 0x0a:
      return blockLengthForm(cursor, cursor.u8());
    case 0x0b:
    case 0x0c:
      return constantForm(cursor, 1);
    case 0x0d: {
      const value = cursor.sleb();
      if (!value.ok) return null;
      return { kind: "constant", value: value.value };
    }
    case 0x0e:
      return stringRef(cursor, "str", unit.offsetSize);
    case 0x0f: {
      const value = cursor.uleb();
      if (!value.ok) return null;
      return { kind: "constant", value: value.value };
    }
    case 0x10:
      return skipForm(
        cursor,
        unit.version === 2 ? unit.addressSize : unit.offsetSize,
      );
    case 0x11:
    case 0x29:
      return skipForm(cursor, 1);
    case 0x12:
    case 0x2a:
      return skipForm(cursor, 2);
    case 0x2b:
      return skipForm(cursor, 3);
    case 0x13:
    case 0x1c:
    case 0x2c:
      return skipForm(cursor, 4);
    case 0x14:
    case 0x20:
    case 0x24:
      return skipForm(cursor, 8);
    case 0x17:
      return constantForm(cursor, unit.offsetSize);
    case 0x19:
      return FORM_FLAG_TRUE;
    case 0x15:
    case 0x1b:
    case 0x1f01:
    case 0x22:
    case 0x23:
    case 0x1a:
    case 0x1f02:
      return readIndexedOperand(cursor, form);
    case 0x1d:
    case 0x1f21:
      return cursor.skip(unit.offsetSize) ? FORM_SUPPLEMENTARY : null;
    case 0x1e:
      return skipForm(cursor, 16);
    case 0x1f:
      return stringRef(cursor, "line_str", unit.offsetSize);
    case 0x21:
      return { kind: "constant", value: implicit ?? 0n };
    case 0x25:
      return strxFixedForm(cursor, 1);
    case 0x26:
      return strxFixedForm(cursor, 2);
    case 0x27:
      return strxFixedForm(cursor, 3);
    case 0x28:
      return strxFixedForm(cursor, 4);
    case 0x1f20:
      return skipForm(cursor, unit.offsetSize);
    default:
      return "unknown";
  }
};

const stringRef = (
  cursor: DwarfCursor,
  section: "str" | "line_str",
  offsetSize: 4 | 8,
): FormValue | null => {
  if (offsetSize === 4) {
    const value = cursor.u32();
    return value === null
      ? null
      : { kind: "string-ref", section, offset: value };
  }
  const value = cursor.u64();
  if (value === null) return null;
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return OFFSET_OUT_OF_RANGE;
  return { kind: "string-ref", section, offset: Number(value) };
};

const readInlineString = (cursor: DwarfCursor): FormValue | null => {
  const start = cursor.offset;
  const limit = Math.min(
    cursor.bytes.length,
    start + MAX_DWARF_STRING_BYTES + 1,
  );
  const head = cursor.bytes.subarray(start, limit);
  const nul = head.indexOf(0);
  if (nul >= 0) {
    cursor.offset = start + nul + 1;
    return { kind: "string", raw: head.subarray(0, nul) };
  }
  if (limit < cursor.bytes.length) {
    const rest = cursor.bytes.subarray(limit);
    const later = rest.indexOf(0);
    if (later < 0) return null;
    cursor.offset = limit + later + 1;
    return FORM_CAPPED;
  }
  return null;
};

const blankUnit = (
  offset: number,
  fileOffset: number | null,
  length: number,
  offsetSize: 4 | 8,
): UnitDraft => ({
  offset,
  file_offset: fileOffset,
  length,
  offset_size: offsetSize,
  version: null,
  unit_type: null,
  address_size: null,
  abbrev_offset: null,
  tag: null,
  die_complete: false,
  name: UNKNOWN_STRING,
  comp_dir: UNKNOWN_STRING,
  producer: UNKNOWN_STRING,
  dwo_name: UNKNOWN_STRING,
  language: UNKNOWN_NUMBER,
  language_name: null,
  stmt_list: UNKNOWN_NUMBER,
  low_pc_present: null,
  issues: [],
});

const markAbsent = (draft: UnitDraft): void => {
  draft.name = ABSENT_STRING;
  draft.comp_dir = ABSENT_STRING;
  draft.producer = ABSENT_STRING;
  draft.dwo_name = ABSENT_STRING;
  draft.language = ABSENT_NUMBER;
  draft.language_name = null;
  draft.stmt_list = ABSENT_NUMBER;
};
