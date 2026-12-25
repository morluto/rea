import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { moduleWasmBytes } from "../../tests/fixtures/wasm/artifact.js";
import { parseWasmToolsObjdump } from "./WasmToolsObjdump.js";

const refused = (code: string) =>
  expect.objectContaining({ _tag: "WasmAdmissionError", code });
const golden = () =>
  readFile(
    new URL("../../tests/fixtures/wasm/objdump.txt", import.meta.url),
    "utf8",
  );

const RICH_BYTES = Buffer.from(
  "0061736d010000000104016000000302010005030100010801000c01010a0e010c00410041004100fc0800000b0b05010102616200080661226200c3a978000b046e616d65010401000166",
  "hex",
);
const RICH_DUMP = [
  "  types                                  |        0xa -        0xe |         4 bytes | 1 count",
  "  functions                              |       0x10 -       0x12 |         2 bytes | 1 count",
  "  memories                               |       0x14 -       0x17 |         3 bytes | 1 count",
  "  start                                  |       0x19 -       0x1a |         1 bytes | 1 count",
  "  data count                             |       0x1c -       0x1d |         1 bytes | 1 count",
  "  code                                   |       0x1f -       0x2d |        14 bytes | 1 count",
  "  data                                   |       0x2f -       0x34 |         5 bytes | 1 count",
  '  custom "a\\"b\\0é"                       |       0x3d -       0x3e |         1 bytes | 1 count',
  '  custom "name"                          |       0x45 -       0x4b |         6 bytes | 1 count',
  "",
].join("\n");

it("frames recorded objdump rows as section payload ranges corroborated by the bytes", async () => {
  const text = await golden();
  const parsed = parseWasmToolsObjdump(text, moduleWasmBytes());
  expect(parsed.headers).toBe(text);
  expect(parsed.sections).toEqual([
    { kind: "Type", start: 0xa, end: 0xe, bytes: 4, description: "count: 1" },
    {
      kind: "Import",
      start: 0x10,
      end: 0x1b,
      bytes: 11,
      description: "count: 1",
    },
    {
      kind: "Function",
      start: 0x1d,
      end: 0x1f,
      bytes: 2,
      description: "count: 1",
    },
    {
      kind: "Memory",
      start: 0x21,
      end: 0x24,
      bytes: 3,
      description: "count: 1",
    },
    {
      kind: "Export",
      start: 0x26,
      end: 0x36,
      bytes: 16,
      description: "count: 2",
    },
    { kind: "Code", start: 0x38, end: 0x3e, bytes: 6, description: "count: 1" },
    {
      kind: "Custom",
      start: 0x40,
      end: 0x4c,
      bytes: 12,
      description: '"test"',
    },
    {
      kind: "Custom",
      start: 0x4e,
      end: 0x5b,
      bytes: 13,
      description: '"name"',
    },
  ]);
});

it("reads start and data-count values from their payload instead of objdump's placeholder count", () => {
  const sections = parseWasmToolsObjdump(RICH_DUMP, RICH_BYTES).sections;
  expect(sections.map(({ kind, description }) => [kind, description])).toEqual([
    ["Type", "count: 1"],
    ["Function", "count: 1"],
    ["Memory", "count: 1"],
    ["Start", "start: 0"],
    ["DataCount", "count: 1"],
    ["Code", "count: 1"],
    ["Data", "count: 1"],
    ["Custom", '"a"b\0é"'],
    ["Custom", '"name"'],
  ]);
  const otherStart = Buffer.from(RICH_BYTES);
  otherStart[0x19] = 0x05;
  expect(
    parseWasmToolsObjdump(RICH_DUMP, otherStart).sections[3],
  ).toMatchObject({ kind: "Start", description: "start: 5" });
});

it("decodes Rust-escaped custom names and corroborates them with the name bytes", () => {
  const sections = parseWasmToolsObjdump(RICH_DUMP, RICH_BYTES).sections;
  expect(sections[7]).toEqual({
    kind: "Custom",
    start: 0x36,
    end: 0x3e,
    bytes: 8,
    description: '"a"b\0é"',
  });
  for (const printed of [String.raw`a\"b\0\u{e9}`, String.raw`a\"b\u{0}é`])
    expect(
      parseWasmToolsObjdump(
        RICH_DUMP.replace(String.raw`a\"b\0é`, printed),
        RICH_BYTES,
      ).sections[7]?.description,
    ).toBe('"a"b\0é"');
  expect(() =>
    parseWasmToolsObjdump(
      RICH_DUMP.replace(String.raw`a\"b\0é`, String.raw`a\"b\0e`),
      RICH_BYTES,
    ),
  ).toThrow(refused("custom_header_mismatch"));
  for (const printed of [
    String.raw`a\"b\x00`,
    String.raw`a\"b\u{d800}`,
    String.raw`a\"b\u{110000}`,
  ])
    expect(() =>
      parseWasmToolsObjdump(
        RICH_DUMP.replace(String.raw`a\"b\0é`, printed),
        RICH_BYTES,
      ),
    ).toThrow(refused("unsupported_section_name"));
  expect(() =>
    parseWasmToolsObjdump('  custom "unterminated\n', RICH_BYTES),
  ).toThrow(refused("unsupported_section_name"));
});

it("refuses rows that the selected bytes do not corroborate", async () => {
  const text = await golden();
  const bytes = moduleWasmBytes();
  const wrongId = Buffer.from(bytes);
  wrongId[8] = 0x02;
  expect(() => parseWasmToolsObjdump(text, wrongId)).toThrow(
    refused("section_header_mismatch"),
  );
  const wrongSize = Buffer.from(bytes);
  wrongSize[9] = 0x05;
  expect(() => parseWasmToolsObjdump(text, wrongSize)).toThrow(
    refused("section_header_mismatch"),
  );
  expect(() =>
    parseWasmToolsObjdump(
      text.replace("|         4 bytes |", "|         5 bytes |"),
      bytes,
    ),
  ).toThrow(refused("section_ranges"));
  expect(() =>
    parseWasmToolsObjdump(text, bytes.subarray(0, bytes.length - 1)),
  ).toThrow(refused("section_ranges"));
  const withoutLast = text.slice(
    0,
    text.lastIndexOf("\n", text.length - 2) + 1,
  );
  expect(() => parseWasmToolsObjdump(withoutLast, bytes)).toThrow(
    refused("section_coverage"),
  );
  expect(() =>
    parseWasmToolsObjdump(text.replace("  types    ", "  tables   "), bytes),
  ).toThrow(refused("section_header_mismatch"));
  expect(() =>
    parseWasmToolsObjdump(
      RICH_DUMP.replace(
        "|         1 bytes | 1 count\n  data count",
        "|         1 bytes | 2 count\n  data count",
      ),
      RICH_BYTES,
    ),
  ).toThrow(refused("section_count_mismatch"));
});

it("refuses unrecognised or incomplete objdump output", async () => {
  const text = await golden();
  const bytes = moduleWasmBytes();
  expect(() => parseWasmToolsObjdump(text.slice(0, -1), bytes)).toThrow(
    refused("incomplete_output"),
  );
  for (const row of [
    "module.wasm:\tfile format wasm 0x1",
    "  component types                        |        0xa -        0xe |         4 bytes | 1 count",
    "    types                                |        0xa -        0xe |         4 bytes | 1 count",
    "  unknown                                |        0xa -        0xe |         4 bytes | 1 count",
    "  types                                  |        0xa -        0xe |         4 bytes",
    "  constructor                            |        0xa -        0xe |         4 bytes | 1 count",
  ])
    expect(() =>
      parseWasmToolsObjdump(text.replace(/^.*\n/u, `${row}\n`), bytes),
    ).toThrow(refused("unrecognized_section_row"));
  expect(
    parseWasmToolsObjdump("", Buffer.from("0061736d01000000", "hex")).sections,
  ).toEqual([]);
  expect(() => parseWasmToolsObjdump("", bytes)).toThrow(
    refused("section_coverage"),
  );
});

it("frames many custom sections and long names in linear passes", () => {
  const parts: Buffer[] = [Buffer.from("0061736d01000000", "hex")];
  const rows: string[] = [];
  let cursor = 8;
  for (let index = 0; index < 2000; index++) {
    const name = Buffer.from(`s${String(index)}${"x".repeat(100)}`);
    const payload = Buffer.concat([
      Buffer.from([name.length]),
      name,
      Buffer.from("ab"),
    ]);
    const section = Buffer.concat([Buffer.from([0, payload.length]), payload]);
    parts.push(section);
    const dataStart = cursor + 2 + payload.length - 2;
    const end = cursor + section.length;
    rows.push(
      `  custom ${JSON.stringify(name.toString())} ` +
        `| ${`0x${dataStart.toString(16)}`.padStart(10)} - ${`0x${end.toString(16)}`.padStart(10)} | ${"2".padStart(9)} bytes | 1 count`,
    );
    cursor = end;
  }
  const started = performance.now();
  const sections = parseWasmToolsObjdump(
    `${rows.join("\n")}\n`,
    Buffer.concat(parts),
  ).sections;
  expect(sections).toHaveLength(2000);
  expect(sections.at(-1)).toMatchObject({ kind: "Custom", end: cursor });
  expect(performance.now() - started).toBeLessThan(2000);
});
