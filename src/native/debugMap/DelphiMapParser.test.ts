import { resolve } from "node:path";
import { expect, it } from "vitest";
import { inspectDelphiMapInputSchema } from "../../domain/native/delphiMap.js";
import { hasDelphiMapHeader } from "../../domain/native/delphiMapSyntax.js";
import { parseDelphiMap } from "./DelphiMapParser.js";

it("keeps public symbols with spaces and counts rows with incomplete coordinates or names", async () => {
  const text = [
    "Address Publics by Name",
    "0001:00F0\t  Unit.Café with spaces",
    "unit:0000\tUnit.Invalid",
    "0001:00F1",
    "Address Publics by Value",
    "1:f0 Unit.Café with spaces",
  ].join("\n");
  const path = resolve("program.map");
  const input = inspectDelphiMapInputSchema.parse({ path });

  const report = await parseDelphiMap(
    text,
    { path, sha256: "0".repeat(64), bytes: Buffer.byteLength(text) },
    input,
  );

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

it("reads a MAP that contains only the linker segment summary", async () => {
  const text = [
    "Start Length Name Class",
    "0001:00403000 0000080H .text CODE",
  ].join("\n");
  const path = resolve("summary.map");
  const input = inspectDelphiMapInputSchema.parse({
    path,
    collection: "segment_summary",
  });
  const report = await parseDelphiMap(
    text,
    { path, sha256: "0".repeat(64), bytes: Buffer.byteLength(text) },
    input,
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
  expect(report?.tables).not.toHaveProperty("segments");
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
  const text = [
    "Line numbers for UnitA",
    "12 0001:0010",
    "Line numbers for UnitA(Project (test)/UnitA.pas) segment .text",
    "13 0001:0012 14 0001:0014",
  ].join("\n");
  const path = resolve("program.map");
  const input = inspectDelphiMapInputSchema.parse({
    path,
    collection: "lines",
  });

  const report = await parseDelphiMap(
    text,
    { path, sha256: "0".repeat(64), bytes: Buffer.byteLength(text) },
    input,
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
