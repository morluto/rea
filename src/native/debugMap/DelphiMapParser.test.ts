import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
  delphiMapSchema,
  inspectDelphiMapInputSchema,
} from "../../domain/native/delphiMap.js";
import { hasDelphiMapHeader } from "../../domain/native/delphiMapSyntax.js";
import { parseDelphiMap } from "./DelphiMapParser.js";

const readMap = async (
  lines: readonly string[],
  selection: Record<string, unknown> = {},
  separator = "\n",
) => {
  const path = resolve("program.map");
  const text = lines.join(separator);
  return delphiMapSchema.parse(
    await parseDelphiMap(
      text,
      { path, sha256: "0".repeat(64), bytes: Buffer.byteLength(text) },
      inspectDelphiMapInputSchema.parse({ path, ...selection }),
    ),
  );
};

it("keeps public symbols with spaces and counts rows with incomplete coordinates or names", async () => {
  const report = await readMap([
    "Address Publics by Name",
    "0001:00F0\t  Unit.Café with spaces",
    "unit:0000\tUnit.Invalid",
    "0001:00F1",
    "Address Publics by Value",
    "1:f0 Unit.Café with spaces",
  ]);

  expect(report).toMatchObject({
    tables: {
      by_name: { first_malformed_line: 3, malformed_rows: 2 },
      by_value: { malformed_rows: 0 },
    },
    page: { status: "partial", observed_matches: 1 },
    rows: [
      {
        address: "0001:00F0",
        symbol: "Unit.Café with spaces",
        by_name: { first_line: 2, rows: 1 },
        by_value: { first_line: 6, rows: 1 },
      },
    ],
  });
});

it("selects publics by their exact recorded symbol", async () => {
  const lines = [
    "Address Publics by Name",
    "0001:0010 UnitA.Run",
    "0001:0010 UnitA.RunAll",
  ];
  expect(await readMap(lines, { symbol: "UnitA.Run" })).toMatchObject({
    rows: [{ symbol: "UnitA.Run" }],
    page: { observed_matches: 1 },
  });
});

it("reads a MAP that contains only the linker segment summary", async () => {
  const report = await readMap(
    ["Start Length Name Class", "0001:00403000 0000080H .text CODE"],
    { collection: "segment_summary" },
  );

  expect(report).toMatchObject({
    executable_association: "unverified",
    tables: { segment_summary: { first_header_line: 1, malformed_rows: 0 } },
    rows: [
      {
        kind: "segment_summary",
        address: "0001:00403000",
        length_hex: "0000080",
        segment_name: ".text",
        segment_class: "CODE",
        map_line: 2,
      },
    ],
    page: { status: "complete", table_present: true, observed_matches: 1 },
  });
  expect(report.tables).not.toHaveProperty("segments");
});

it("cooperates with cancellation while scanning MAP records", async () => {
  const text =
    "Address Publics by Name\n" + "0001:00F0 Unit.Foo\n".repeat(4096);
  const path = resolve("program.map");
  const input = inspectDelphiMapInputSchema.parse({ path });
  const controller = new AbortController();
  const parsing = parseDelphiMap(
    text,
    { path, sha256: "0".repeat(64), bytes: Buffer.byteLength(text) },
    input,
    controller.signal,
  );
  controller.abort();
  await expect(parsing).rejects.toMatchObject({ reason: "cancelled" });
});

it("stops scanning dense source pairs on one MAP line when cancelled", async () => {
  const pairCount = 5000;
  const text = [
    "Line numbers for UnitA(UnitA.pas) segment .text",
    Array.from(
      { length: pairCount },
      (_, index) => `${index + 1} 0001:0010`,
    ).join(" "),
  ].join("\n");
  const path = resolve("program.map");
  const artifact = {
    path,
    sha256: "0".repeat(64),
    bytes: Buffer.byteLength(text),
  };
  const input = inspectDelphiMapInputSchema.parse({
    path,
    collection: "lines",
    offset: 2,
    limit: 1,
  });
  expect(await parseDelphiMap(text, artifact, input)).toMatchObject({
    page: { status: "complete", observed_matches: pairCount, next_offset: 3 },
    rows: [{ address: "0001:0010", source_line: "3", map_line: 2 }],
  });

  const controller = new AbortController();
  const cancellation = setImmediate(() => controller.abort());
  try {
    await expect(
      parseDelphiMap(text, artifact, input, controller.signal),
    ).rejects.toMatchObject({ reason: "cancelled" });
  } finally {
    clearImmediate(cancellation);
  }
});

it("keeps line coverage partial across a malformed source table header", async () => {
  const report = await readMap(
    [
      "Line numbers for UnitA",
      "12 0001:0010",
      "Line numbers for UnitA(Project (test)/UnitA.pas) segment .text",
      "13 0001:0012 14 0001:0014",
    ],
    { collection: "lines" },
  );

  expect(report).toMatchObject({
    tables: {
      lines: {
        first_header_line: 1,
        first_malformed_line: 1,
        malformed_rows: 1,
      },
    },
    page: { status: "partial", observed_matches: 2 },
    source_tables: [
      {
        module: "UnitA",
        source: "Project (test)/UnitA.pas",
        section: ".text",
        header_line: 3,
      },
    ],
    rows: [
      {
        address: "0001:0012",
        header_line: 3,
        map_line: 4,
        source_line: "13",
      },
      {
        address: "0001:0014",
        header_line: 3,
        map_line: 4,
        source_line: "14",
      },
    ],
  });
});

it("keeps entry declarations and their conflicts apart from public table coverage", async () => {
  expect(
    await readMap([
      "Address Publics by Name",
      "000A:000F UnitA.Run",
      "Program entry point at 000A:GG",
      "Program entry point at 000A:000F",
      "program entry point at a:f",
      "Program entry point at",
      "",
      "Program entry point at 000a:0010",
      "Program entry point at 000b:0100",
    ]),
  ).toMatchObject({
    executable_association: "unverified",
    program_entry_point: {
      first_declaration: { address: "000A:000F", map_line: 4 },
      declarations: 4,
      conflicting_declaration: { address: "000a:0010", map_line: 8 },
    },
    tables: { by_name: { malformed_rows: 0, first_malformed_line: null } },
    page: { status: "complete", table_present: true, observed_matches: 1 },
    limitations: expect.arrayContaining([
      expect.stringMatching(/\b2 malformed.*entry point.*line 3\b/u),
    ]),
  });
});

it("pages detailed segments and leaves them out of the default collection", async () => {
  const lines = [
    "Detailed map of segments",
    " 0001:000A 0003 C=CODE S=.text G=(none) M=UnitA ACBP=79",
    " 0002:0010 0004 C=DATA S=.data G=DGROUP M=UnitB",
    " 0001:000A 0005 C=CODE S=.text G=(none) M=BadAttributes ACBP=GG",
    " 0001:000A BADLEN C=CODE S=.text G=(none) M=Broken",
    " 0001:000A 0000 C=CODE S=.text G=(none) M=My Objects\\Two.obj ALIGN=8",
    "Address Publics by Value",
    " 0001:000A UnitA.Procedure",
    "",
  ];
  const selection = { collection: "segments", address: "1:a", limit: 1 };
  expect(await readMap(lines, selection, "\r\n")).toMatchObject({
    executable_association: "unverified",
    program_entry_point: null,
    tables: {
      segments: {
        first_header_line: 1,
        malformed_rows: 2,
        first_malformed_line: 4,
      },
    },
    page: {
      status: "partial",
      table_present: true,
      observed_matches: 2,
      next_offset: 1,
    },
    rows: [
      {
        kind: "segment",
        address: "0001:000A",
        length_hex: "0003",
        segment_class: "CODE",
        segment_name: ".text",
        segment_group: "(none)",
        module: "UnitA",
        attributes: { name: "ACBP", value: "79" },
        map_line: 2,
      },
    ],
  });
  expect(
    await readMap(lines, { ...selection, offset: 1 }, "\r\n"),
  ).toMatchObject({
    rows: [
      {
        address: "0001:000A",
        length_hex: "0000",
        module: "My Objects\\Two.obj",
        attributes: { name: "ALIGN", value: "8" },
        map_line: 6,
      },
    ],
    page: { next_offset: null },
  });
  const other = { collection: "segments", address: "2:10" };
  expect((await readMap(lines, other)).rows).toMatchObject([
    { module: "UnitB", segment_group: "DGROUP", attributes: null },
  ]);
  const defaults = await readMap(lines);
  expect(defaults.rows).toMatchObject([{ symbol: "UnitA.Procedure" }]);
  expect(defaults.tables).not.toHaveProperty("segments");
  expect(defaults.page.status).toBe("complete");
});

it("reports the segment summary independently of detailed segments", async () => {
  const lines = [
    "Start Length Name Class",
    "0001:00404000 00000080H .text CODE",
    "0002:00410000 BADLENGTH .bad DATA",
    "0003:00412000 00000020H .data DATA",
    "Detailed map of segments",
    "0001:0000 0002 C=CODE S=.text G=(none) M=UnitA ACBP=79",
  ];
  const selection = { collection: "segment_summary", limit: 1 };
  const summary = await readMap(lines, selection);
  expect(summary).toMatchObject({
    collection: "segment_summary",
    tables: {
      segment_summary: {
        first_header_line: 1,
        malformed_rows: 1,
        first_malformed_line: 3,
      },
    },
    rows: [{ address: "0001:00404000", map_line: 2 }],
    page: {
      status: "partial",
      table_present: true,
      observed_matches: 2,
      next_offset: 1,
    },
  });
  expect(summary.tables).not.toHaveProperty("segments");
  expect(await readMap(lines, { ...selection, offset: 1 })).toMatchObject({
    rows: [{ address: "0003:00412000", map_line: 4 }],
    page: { next_offset: null },
  });
  expect(
    await readMap(lines, { ...selection, address: "3:412000" }),
  ).toMatchObject({
    rows: [{ address: "0003:00412000" }],
    page: { observed_matches: 1 },
  });
  const detailed = await readMap(lines, { collection: "segments" });
  expect(detailed.tables).not.toHaveProperty("segment_summary");
  expect(detailed).toMatchObject({
    rows: [
      { kind: "segment", address: "0001:0000", module: "UnitA", map_line: 6 },
    ],
    page: { status: "complete" },
  });
});

it("keeps delimited source pairs after malformed line numbers and coordinates", async () => {
  const lines = [
    "",
    "Line numbers for UnitA(VDisk\\Sample project (local)\\UnitA.pas) segment .text",
    " 0012 0001:0020 13 0001:0024",
    " 0012 0002:0020",
    " 16x 0001:0024 17 0001:NOTHEX 18 0001:0020 19 NOTHEX:0000 20 0001:0020",
    " 21 0001:0020 22 23 0001:0020",
    "Bound resource files",
    "UnitA.DFM",
  ];
  const selection = { collection: "lines", address: "0001:20", limit: 2 };
  const at = { kind: "line", address: "0001:0020", header_line: 2 };
  expect(await readMap(lines, selection)).toMatchObject({
    tables: {
      lines: {
        first_header_line: 2,
        malformed_rows: 2,
        first_malformed_line: 5,
      },
    },
    rows: [
      { ...at, source_line: "0012", map_line: 3 },
      { ...at, source_line: "18", map_line: 5 },
    ],
    source_tables: [
      {
        header_line: 2,
        module: "UnitA",
        source: "VDisk\\Sample project (local)\\UnitA.pas",
        section: ".text",
      },
    ],
    page: { status: "partial", observed_matches: 4, next_offset: 2 },
  });
  expect(await readMap(lines, { ...selection, offset: 2 })).toMatchObject({
    rows: [
      { ...at, source_line: "20", map_line: 5 },
      { ...at, source_line: "21", map_line: 6 },
    ],
    page: { status: "partial", observed_matches: 4, next_offset: null },
  });
});

it("reports an absent publics table in an admitted MAP", async () => {
  const lines = [
    "Start Length Name Class",
    "0001:00000000 00000010H .text CODE",
    "",
  ];
  expect((await readMap(lines)).page).toMatchObject({
    status: "complete",
    table_present: false,
    observed_matches: 0,
  });
});

it("recognizes complete MAP header lines in a bounded prefix", () => {
  const header = Buffer.from("Address Publics by Name");
  const entry = Buffer.from("Program entry point at 0001:0010");
  const malformedEntry = Buffer.from("Program entry point at 0001:GG");
  const text = Buffer.from(
    "\uFEFFAddress Publics by Name\n0001:0010 Unité.Foo",
  );
  const cut = text.indexOf(Buffer.from("é")) + 1;

  expect(hasDelphiMapHeader(header, header.length)).toBe(true);
  expect(hasDelphiMapHeader(header, header.length + 1)).toBe(false);
  expect(hasDelphiMapHeader(entry, entry.length)).toBe(true);
  expect(hasDelphiMapHeader(malformedEntry, malformedEntry.length)).toBe(false);
  expect(hasDelphiMapHeader(text.subarray(0, cut), text.length)).toBe(true);
});
