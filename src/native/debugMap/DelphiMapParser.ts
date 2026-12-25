import type {
  DelphiMapReport,
  InspectDelphiMapInput,
} from "../../domain/native/delphiMap.js";
import {
  delphiMapLines,
  parseDelphiMapHeader,
} from "../../domain/native/delphiMapSyntax.js";
import {
  assertArtifactReadActive,
  yieldArtifactRead,
} from "../../resources/index.js";

const PUBLIC_SEPARATOR = /[ \t]+/u;
const SYMBOL_LINE_BREAK = /[\r\n\u2028\u2029]/u;
const SOURCE_PAIR = /^[0-9]+$/u;
const COORDINATE = /^[0-9a-f]+:[0-9a-f]+$/iu;

type Row = DelphiMapReport["rows"][number];
type SymbolRow = Extract<Row, { kind: "public" }>;
type SourceTable = DelphiMapReport["source_tables"][number];

const table = () => ({
  first_header_line: null as number | null,
  malformed_rows: 0,
  first_malformed_line: null as number | null,
});

const addressKey = (address: string): string =>
  address.toLowerCase().replace(/(^|:)0+(?=[0-9a-f])/gu, "$1");

export const parseDelphiMap = async (
  text: string,
  artifact: DelphiMapReport["artifact"],
  input: InspectDelphiMapInput,
  signal?: AbortSignal,
): Promise<DelphiMapReport | undefined> => {
  const tables = { by_name: table(), by_value: table(), lines: table() };
  const rows: Row[] = [];
  const sourceTables = new Set<SourceTable>();
  const publicKeys = new Map<string, SymbolRow | undefined>();
  const wantedAddress =
    input.address === undefined ? undefined : addressKey(input.address);
  let active: keyof typeof tables | undefined;
  let sourceTable: SourceTable | undefined;
  let recognized = false;
  let observedMatches = 0;
  let mapLine = 0;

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
    if (mapLine % 2048 === 0) await yieldArtifactRead(signal);
    const line = raw.trim();
    if (line.length === 0) continue;
    const header = parseDelphiMapHeader(line);
    if (header !== undefined) {
      if (header.kind === "structure" || header.kind === "resource-end") {
        recognized ||= header.kind === "structure";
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
        !COORDINATE.test(address) ||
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
    } else if (active === "lines" && sourceTable !== undefined) {
      const fields = line.matchAll(/[^ \t]+/gu);
      for (const [sourceLine] of fields) {
        const address = fields.next().value?.[0];
        if (
          address === undefined ||
          !SOURCE_PAIR.test(sourceLine) ||
          !COORDINATE.test(address)
        ) {
          malformed("lines");
          break;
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
    }
  }
  assertArtifactReadActive(signal);
  if (!recognized) return undefined;

  const selectedTables =
    input.collection === "publics"
      ? [tables.by_name, tables.by_value]
      : [tables.lines];
  const present = selectedTables.some(
    (item) => item.first_header_line !== null,
  );
  const incomplete = selectedTables.some((item) => item.malformed_rows > 0);
  const delivered = input.offset + rows.length;
  return {
    artifact,
    format: "rad-studio-style-map",
    compiler: null,
    executable_association: "unverified",
    collection: input.collection,
    tables,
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
      "Addresses are recorded MAP segment:offset coordinates. Executable association and conversion to file offsets, RVAs, or runtime addresses require separate evidence.",
    ],
  };
};
