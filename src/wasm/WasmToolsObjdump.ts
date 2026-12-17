import { WasmAdmissionError } from "./WasmAdmissionError.js";
import { readLeb128, ULEB32 } from "../domain/leb128.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";

const CORE_SECTIONS = {
  types: { kind: "Type", id: 1 },
  imports: { kind: "Import", id: 2 },
  functions: { kind: "Function", id: 3 },
  tables: { kind: "Table", id: 4 },
  memories: { kind: "Memory", id: 5 },
  globals: { kind: "Global", id: 6 },
  exports: { kind: "Export", id: 7 },
  start: { kind: "Start", id: 8 },
  elements: { kind: "Elem", id: 9 },
  code: { kind: "Code", id: 10 },
  data: { kind: "Data", id: 11 },
  "data count": { kind: "DataCount", id: 12 },
  tags: { kind: "Tag", id: 13 },
} as const;

const ROW_TAIL_RE =
  / +\| +0x([\da-f]+) - +0x([\da-f]+) \| +(\d+) bytes \| (\d+) count$/u;
const CORE_ROW_RE = /^ {2}([a-z]+(?: [a-z]+)?)(?= +\| )/u;
const CUSTOM_PREFIX = '  custom "';

const rustDebugString = (
  line: string,
  start: number,
): { readonly value: string; readonly end: number } => {
  let value = "";
  for (let index = start; index < line.length; index++) {
    const char = line[index]!;
    if (char === '"') return { value, end: index + 1 };
    if (char !== "\\") {
      value += char;
      continue;
    }
    const escape = line[++index];
    const simple =
      escape === "0"
        ? "\0"
        : escape === "t"
          ? "\t"
          : escape === "r"
            ? "\r"
            : escape === "n"
              ? "\n"
              : escape === "\\" || escape === '"' || escape === "'"
                ? escape
                : undefined;
    if (simple !== undefined) {
      value += simple;
      continue;
    }
    const unicode = /^u\{([\da-f]{1,6})\}/u.exec(line.slice(index));
    const codePoint =
      unicode === null ? Number.NaN : Number.parseInt(unicode[1]!, 16);
    if (
      unicode === null ||
      codePoint > 0x10_ffff ||
      (codePoint >= 0xd800 && codePoint < 0xe000)
    )
      throw new WasmAdmissionError("unsupported_section_name");
    value += String.fromCodePoint(codePoint);
    index += unicode[0].length - 1;
  }
  throw new WasmAdmissionError("unsupported_section_name");
};

const uleb32 = (
  bytes: Uint8Array,
  offset: number,
  end: number,
): { readonly value: number; readonly next: number } => {
  const read = readLeb128(bytes, offset, end, ULEB32);
  if ("failure" in read)
    throw new WasmAdmissionError("section_header_mismatch");
  return { value: Number(read.value), next: read.next };
};

const headerPayloadStart = (
  bytes: Uint8Array,
  previousEnd: number,
  id: number,
  end: number,
): number => {
  if (bytes[previousEnd] !== id)
    throw new WasmAdmissionError("section_header_mismatch");
  const size = uleb32(bytes, previousEnd + 1, end);
  if (size.next + size.value !== end)
    throw new WasmAdmissionError("section_header_mismatch");
  return size.next;
};

export interface WasmSection {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
  readonly bytes: number;
  readonly description: string;
}

export const parseWasmToolsObjdump = (
  text: string,
  artifact: Uint8Array,
): { readonly sections: WasmSection[]; readonly headers: string } => {
  if (text !== "" && !text.endsWith("\n"))
    throw new WasmAdmissionError("incomplete_output");
  const sections: WasmSection[] = [];
  let previousEnd = 8;
  for (const line of text === "" ? [] : text.slice(0, -1).split("\n")) {
    let label: string;
    let customName: string | undefined;
    let tailStart: number;
    if (line.startsWith(CUSTOM_PREFIX)) {
      const name = rustDebugString(line, CUSTOM_PREFIX.length);
      label = "custom";
      customName = name.value;
      tailStart = name.end;
    } else {
      const core = CORE_ROW_RE.exec(line);
      if (core === null)
        throw new WasmAdmissionError("unrecognized_section_row");
      label = core[1]!;
      tailStart = core[0].length;
    }
    const tail = ROW_TAIL_RE.exec(line.slice(tailStart));
    if (tail?.index !== 0)
      throw new WasmAdmissionError("unrecognized_section_row");
    const dataStart = Number.parseInt(tail[1]!, 16);
    const end = Number.parseInt(tail[2]!, 16);
    const printedBytes = Number(tail[3]);
    const count = Number(tail[4]);
    if (
      !Number.isSafeInteger(end) ||
      end > artifact.length ||
      dataStart > end ||
      end - dataStart !== printedBytes
    )
      throw new WasmAdmissionError("section_ranges");
    let section: WasmSection;
    if (customName !== undefined) {
      const start = headerPayloadStart(artifact, previousEnd, 0, end);
      const nameLength = uleb32(artifact, start, end);
      const nameEnd = nameLength.next + nameLength.value;
      if (
        nameEnd !== dataStart ||
        decodeUtf8PreservingBomOrNull(
          artifact.subarray(nameLength.next, nameEnd),
        ) !== customName
      )
        throw new WasmAdmissionError("custom_header_mismatch");
      section = {
        kind: "Custom",
        start,
        end,
        bytes: end - start,
        description: `"${customName}"`,
      };
    } else {
      const known = Object.hasOwn(CORE_SECTIONS, label)
        ? CORE_SECTIONS[label as keyof typeof CORE_SECTIONS]
        : undefined;
      if (known === undefined)
        throw new WasmAdmissionError("unrecognized_section_row");
      const start = headerPayloadStart(artifact, previousEnd, known.id, end);
      if (start !== dataStart) throw new WasmAdmissionError("section_ranges");
      let description = `count: ${String(count)}`;
      if (known.kind === "Start" || known.kind === "DataCount") {
        const value = uleb32(artifact, start, end);
        if (value.next !== end || count !== 1)
          throw new WasmAdmissionError("section_count_mismatch");
        description = `${known.kind === "Start" ? "start" : "count"}: ${String(value.value)}`;
      }
      section = {
        kind: known.kind,
        start,
        end,
        bytes: end - start,
        description,
      };
    }
    previousEnd = end;
    sections.push(section);
  }
  if (previousEnd !== artifact.length)
    throw new WasmAdmissionError("section_coverage");
  return { sections, headers: text };
};
