import type {
  DelphiMapReport,
  InspectDelphiMapInput,
} from "../../domain/native/delphiMap.js";
import {
  delphiMapLines,
  isDelphiMapCoordinate,
  parseDelphiMapHeader,
} from "../../domain/native/delphiMapSyntax.js";
import {
  assertArtifactReadActive,
  yieldArtifactRead,
} from "../../resources/index.js";

const PUBLIC_SEPARATOR = /[ \t]+/u;
const SYMBOL_LINE_BREAK = /[\r\n\u2028\u2029]/u;
const SOURCE_LINE_NUMBER = /^[0-9]+$/u;
const COORDINATE_FIELDS = /^[^:\s]+:[^:\s]+$/u;
const SEGMENT_COLUMNS =
  /^([0-9a-f]+:[0-9a-f]+)[ \t]+([0-9a-f]+)[ \t]+C=(\S+)[ \t]+S=(\S+)[ \t]+G=(\S+)[ \t]+M=/iu;
const SEGMENT_SUMMARY_COLUMNS =
  /^([0-9a-f]+:[0-9a-f]+)[ \t]+([0-9a-f]+)H[ \t]+(\S+)[ \t]+(\S+)$/iu;
const SEGMENT_ATTRIBUTE = /[ \t](ACBP|ALIGN)=([^ \t]*)$/u;
const MAP_SCAN_YIELD_INTERVAL = 2048;

type Row = DelphiMapReport["rows"][number];
type SymbolRow = Extract<Row, { kind: "public" }>;
type SegmentRow = Extract<Row, { kind: "segment" }>;
type SegmentSummaryRow = Extract<Row, { kind: "segment_summary" }>;
type SourceTable = DelphiMapReport["source_tables"][number];
type ProgramEntryPoint = NonNullable<DelphiMapReport["program_entry_point"]>;

const table = () => ({
  first_header_line: null as number | null,
  malformed_rows: 0,
  first_malformed_line: null as number | null,
});

const addressKey = (address: string): string =>
  address.toLowerCase().replace(/(^|:)0+(?=[0-9a-f])/gu, "$1");

const recordProgramEntryPoint = (
  entry: ProgramEntryPoint | null,
  declaration: ProgramEntryPoint["first_declaration"],
): ProgramEntryPoint => {
  if (entry === null)
    return { first_declaration: declaration, declarations: 1 };
  entry.declarations += 1;
  if (
    entry.conflicting_declaration === undefined &&
    addressKey(declaration.address) !==
      addressKey(entry.first_declaration.address)
  )
    entry.conflicting_declaration = declaration;
  return entry;
};

const readSegmentRow = (
  line: string,
  mapLine: number,
): SegmentRow | undefined => {
  const columns = SEGMENT_COLUMNS.exec(line);
  if (columns === null) return undefined;
  const [prefix, address, length, segmentClass, name, group] = columns;
  if (
    address === undefined ||
    length === undefined ||
    segmentClass === undefined ||
    name === undefined ||
    group === undefined
  ) {
    return undefined;
  }
  const tail = line.slice(prefix.length);
  const suffix = SEGMENT_ATTRIBUTE.exec(tail);
  const module = tail.slice(0, suffix?.index).trimEnd();
  const attributeName = suffix?.[1];
  const attributeValue = suffix?.[2];
  if (
    module.length === 0 ||
    attributeValue === "" ||
    (attributeName === "ACBP" && !/^[0-9a-f]+$/iu.test(attributeValue ?? ""))
  ) {
    return undefined;
  }
  return {
    kind: "segment",
    address,
    length_hex: length,
    segment_class: segmentClass,
    segment_name: name,
    segment_group: group,
    module,
    attributes:
      attributeValue === undefined
        ? null
        : {
            name: attributeName === "ACBP" ? "ACBP" : "ALIGN",
            value: attributeValue,
          },
    map_line: mapLine,
  };
};

const readSegmentSummaryRow = (
  line: string,
  mapLine: number,
): SegmentSummaryRow | undefined => {
  const columns = SEGMENT_SUMMARY_COLUMNS.exec(line);
  if (columns === null) return undefined;
  const [, address, length, name, segmentClass] = columns;
  if (
    address === undefined ||
    length === undefined ||
    name === undefined ||
    segmentClass === undefined
  )
    return undefined;
  return {
    kind: "segment_summary",
    address,
    length_hex: length,
    segment_name: name,
    segment_class: segmentClass,
    map_line: mapLine,
  };
};

export const parseDelphiMap = async (
  text: string,
  artifact: DelphiMapReport["artifact"],
  input: InspectDelphiMapInput,
  signal?: AbortSignal,
): Promise<DelphiMapReport | undefined> => {
  const tables = {
    by_name: table(),
    by_value: table(),
    lines: table(),
    segments: table(),
    segment_summary: table(),
  };
  const rows: Row[] = [];
  const sourceTables = new Set<SourceTable>();
  const publicKeys = new Map<string, SymbolRow | undefined>();
  const wantedAddress =
    input.address === undefined ? undefined : addressKey(input.address);
  let active: keyof typeof tables | undefined;
  let sourceTable: SourceTable | undefined;
  let programEntryPoint: ProgramEntryPoint | null = null;
  let firstMalformedEntryPointLine: number | undefined;
  let malformedEntryPoints = 0;
  let recognized = false;
  let observedMatches = 0;
  let mapLine = 0;
  let scanSteps = 0;

  const begin = (kind: keyof typeof tables) => {
    tables[kind].first_header_line ??= mapLine;
    return kind;
  };
  const malformed = (kind: keyof typeof tables) => {
    tables[kind].malformed_rows++;
    tables[kind].first_malformed_line ??= mapLine;
  };
  const nextIsOnPage = () =>
    observedMatches++ >= input.offset && rows.length < input.limit;
  const matchesAddress = (key: string) =>
    wantedAddress === undefined || key === wantedAddress;

  assertArtifactReadActive(signal);
  for (const [raw] of delphiMapLines(text)) {
    mapLine++;
    if (++scanSteps % MAP_SCAN_YIELD_INTERVAL === 0)
      await yieldArtifactRead(signal);
    const line = raw.trim();
    if (line.length === 0) continue;
    const header = parseDelphiMapHeader(line);
    if (header !== undefined) {
      if (header.kind === "entry-point") {
        active = undefined;
        if (header.address === null) {
          firstMalformedEntryPointLine ??= mapLine;
          malformedEntryPoints++;
        } else {
          recognized = true;
          programEntryPoint = recordProgramEntryPoint(programEntryPoint, {
            address: header.address,
            map_line: mapLine,
          });
        }
      } else if (header.kind === "resource-end") {
        active = undefined;
      } else if (header.kind === "malformed-lines") {
        active = begin("lines");
        sourceTable = undefined;
        malformed("lines");
      } else {
        recognized = true;
        active = begin(header.kind);
        if (header.kind === "lines")
          sourceTable = { ...header.position, header_line: mapLine };
      }
      continue;
    }
    if (active === "by_name" || active === "by_value") {
      const separator = PUBLIC_SEPARATOR.exec(line);
      if (separator === null) {
        malformed(active);
        continue;
      }
      const address = line.slice(0, separator.index);
      const symbol = line.slice(separator.index + separator[0].length);
      if (
        !isDelphiMapCoordinate(address) ||
        symbol.length === 0 ||
        SYMBOL_LINE_BREAK.test(symbol)
      ) {
        malformed(active);
        continue;
      }
      if (input.collection !== "publics") continue;
      const coordinate = addressKey(address);
      if (!matchesAddress(coordinate)) continue;
      if (input.symbol !== undefined && symbol !== input.symbol) continue;
      const key = coordinate + "\0" + symbol;
      if (!publicKeys.has(key)) {
        const row = nextIsOnPage()
          ? {
              kind: "public" as const,
              address,
              symbol,
              by_name: null,
              by_value: null,
            }
          : undefined;
        publicKeys.set(key, row);
        if (row !== undefined) rows.push(row);
      }
      const row = publicKeys.get(key);
      if (row !== undefined) {
        const previous = row[active];
        row[active] = {
          first_line: previous?.first_line ?? mapLine,
          rows: (previous?.rows ?? 0) + 1,
        };
      }
    } else if (
      active === input.collection &&
      (active === "segments" || active === "segment_summary")
    ) {
      const row =
        active === "segments"
          ? readSegmentRow(line, mapLine)
          : readSegmentSummaryRow(line, mapLine);
      if (row === undefined) {
        malformed(active);
      } else if (matchesAddress(addressKey(row.address)) && nextIsOnPage()) {
        rows.push(row);
      }
    } else if (active === "lines" && sourceTable !== undefined) {
      const fields = line.matchAll(/[^ \t]+/gu);
      let malformedLine = false;
      for (const [sourceLine] of fields) {
        if (++scanSteps % MAP_SCAN_YIELD_INTERVAL === 0)
          await yieldArtifactRead(signal);
        const address = fields.next().value?.[0];
        if (address === undefined) {
          malformedLine = true;
          break;
        }
        const validLineNumber = SOURCE_LINE_NUMBER.test(sourceLine);
        const validAddress = isDelphiMapCoordinate(address);
        if (!validLineNumber || !validAddress) {
          malformedLine = true;
          const delimited =
            validAddress ||
            (validLineNumber && COORDINATE_FIELDS.test(address));
          if (!delimited) break;
          continue;
        }
        if (
          input.collection === "lines" &&
          matchesAddress(addressKey(address)) &&
          nextIsOnPage()
        ) {
          sourceTables.add(sourceTable);
          rows.push({
            kind: "line",
            address,
            header_line: sourceTable.header_line,
            source_line: sourceLine,
            map_line: mapLine,
          });
        }
      }
      if (malformedLine) malformed("lines");
    }
  }
  assertArtifactReadActive(signal);
  if (!recognized) return undefined;

  const selectedTables =
    input.collection === "publics"
      ? [tables.by_name, tables.by_value]
      : [tables[input.collection]];
  const present = selectedTables.some(
    (item) => item.first_header_line !== null,
  );
  const incomplete = selectedTables.some((item) => item.malformed_rows > 0);
  const delivered = input.offset + rows.length;
  const { segments, segment_summary, ...lookupTables } = tables;
  const coordinateDescription =
    input.collection === "segment_summary"
      ? "Segment starts are coordinates as printed in the MAP."
      : "Addresses are recorded MAP segment:offset coordinates.";
  return {
    artifact,
    format: "rad-studio-style-map",
    compiler: null,
    executable_association: "unverified",
    program_entry_point: programEntryPoint,
    collection: input.collection,
    tables: {
      ...lookupTables,
      ...(input.collection === "segments" ? { segments } : {}),
      ...(input.collection === "segment_summary" ? { segment_summary } : {}),
    },
    rows,
    source_tables: [...sourceTables],
    page: {
      status: incomplete ? "partial" : "complete",
      table_present: present,
      offset: input.offset,
      limit: input.limit,
      observed_matches: observedMatches,
      next_offset: delivered < observedMatches ? delivered : null,
    },
    limitations: [
      `${coordinateDescription} Executable association and conversion to file offsets, RVAs, or runtime addresses require separate evidence.`,
      ...(firstMalformedEntryPointLine === undefined
        ? []
        : [
            `Skipped ${malformedEntryPoints} malformed program entry point declaration${malformedEntryPoints === 1 ? "" : "s"}. The first is at MAP line ${firstMalformedEntryPointLine}.`,
          ]),
    ],
  };
};
