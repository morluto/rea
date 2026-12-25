import { detachText } from "../kernel/detachText.js";
import type {
  InspectPacketFieldsInput,
  PacketFieldRecord,
} from "../domain/captures/packetFields.js";
import { literalSubstringPredicate } from "../domain/analysisSearch.js";
import { decodeLimit } from "../domain/parseFailure.js";

export const FIELD_RECORD_BUDGET = 8 * 1024 * 1024;

export const FIELD_GLOSSARY_CACHE_SOURCE_BYTES_LIMIT =
  "field-glossary-cache-source-bytes";
export const FIELD_GLOSSARY_CACHE_RECORDS_LIMIT =
  "field-glossary-cache-records";

export interface FieldGlossaryParseLimits {
  readonly maxSourceBytes: number;
  readonly maxRecords: number;
}

export interface ParsedFieldGlossaryRecord extends PacketFieldRecord {
  readonly sourceByteLength: number;
}

export function* iterateFieldGlossaryRecords(
  text: string,
): Iterable<ParsedFieldGlossaryRecord> {
  let sourceLine = 0;
  for (let start = 0; start < text.length;) {
    const end = text.indexOf("\n", start);
    let line = text.slice(start, end < 0 ? text.length : end);
    start = end < 0 ? text.length : end + 1;
    sourceLine++;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const columns = line.split("\t", 9);
    const [tag, name, abbreviation] = columns;
    if (
      !(
        (tag === "P" && columns.length === 3) ||
        (tag === "F" && columns.length === 8)
      ) ||
      name === undefined ||
      abbreviation === undefined ||
      abbreviation === ""
    )
      throw new Error(
        `Malformed TShark field glossary record at line ${sourceLine}`,
      );
    yield {
      source_line: sourceLine,
      kind: tag === "P" ? "protocol" : "field",
      name: detachText(name),
      abbreviation: detachText(abbreviation),
      field_type: tag === "F" ? detachText(columns[3] ?? "") : null,
      parent_protocol: tag === "F" ? detachText(columns[4] ?? "") : null,
      display_base: tag === "F" ? detachText(columns[5] ?? "") : null,
      bitmask: tag === "F" ? detachText(columns[6] ?? "") : null,
      description: tag === "F" ? detachText(columns[7] ?? "") : null,
      sourceByteLength: Buffer.byteLength(line, "utf8"),
    };
  }
  if (sourceLine === 0)
    throw new Error("TShark returned an empty field glossary");
}

export const parseFieldGlossary = (
  text: string,
  limits?: FieldGlossaryParseLimits,
): ParsedFieldGlossaryRecord[] => {
  const records: ParsedFieldGlossaryRecord[] = [];
  let sourceBytes = 0;
  for (const record of iterateFieldGlossaryRecords(text)) {
    sourceBytes += record.sourceByteLength;
    if (limits !== undefined) {
      if (sourceBytes > limits.maxSourceBytes)
        throw decodeLimit(
          "tshark -G fields",
          "Field glossary exceeds the cache retention source-bytes cap",
          {
            name: FIELD_GLOSSARY_CACHE_SOURCE_BYTES_LIMIT,
            maximum: limits.maxSourceBytes,
            required: sourceBytes,
          },
        );
      if (records.length + 1 > limits.maxRecords)
        throw decodeLimit(
          "tshark -G fields",
          "Field glossary exceeds the cache retention record cap",
          {
            name: FIELD_GLOSSARY_CACHE_RECORDS_LIMIT,
            maximum: limits.maxRecords,
            required: records.length + 1,
          },
        );
    }
    records.push(record);
  }
  return records;
};

export const selectFieldRecords = (
  records: Iterable<ParsedFieldGlossaryRecord>,
  input: InspectPacketFieldsInput,
) => {
  const matches = literalSubstringPredicate(input.query, false);
  const page: PacketFieldRecord[] = [];
  let examined = 0,
    matching = 0,
    budget = 0,
    recordBudgetReached = false;
  for (const record of records) {
    if ((input.kind === "protocols") !== (record.kind === "protocol")) continue;
    examined++;
    if (
      input.protocol !== null &&
      (record.kind === "protocol"
        ? record.abbreviation
        : (record.parent_protocol ?? "")) !== input.protocol
    )
      continue;
    if (
      !matches(record.name) &&
      !matches(record.abbreviation) &&
      (record.kind !== "field" || !matches(record.description ?? ""))
    )
      continue;
    matching++;
    if (
      recordBudgetReached ||
      matching <= input.offset ||
      page.length >= (input.limit ?? Number.MAX_SAFE_INTEGER)
    )
      continue;
    const cost = record.sourceByteLength * 6 + 512;
    if (page.length > 0 && budget + cost > FIELD_RECORD_BUDGET) {
      recordBudgetReached = true;
      continue;
    }
    budget += cost;
    const { sourceByteLength: _sourceByteLength, ...retained } = record;
    page.push(retained);
  }
  return {
    records: page,
    output_window: {
      examined,
      matching,
      returned: page.length,
      has_more: Math.max(0, matching - input.offset) > page.length,
      record_budget_reached: recordBudgetReached,
    },
  };
};

export const parseFieldDiscovery = (
  text: string,
  input: InspectPacketFieldsInput,
) => selectFieldRecords(iterateFieldGlossaryRecords(text), input);
