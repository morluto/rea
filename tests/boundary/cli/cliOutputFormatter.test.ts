import { expect, it } from "vitest";

import {
  formatCliOutput,
  prepareDelimitedOutput,
} from "../../../src/cli/cliOutputFormatter.js";

it.each([
  [
    " \t\u00a0\u202f\u2003\u2028\u2029\ufeff",
    "&#32;&#9;&#160;&#8239;&#8195;&#8232;&#8233;&#65279;",
  ],
  ["\u00a0🙂\ufeff", "&#160;🙂&#65279;"],
  ["\u00a0\u0000\u202f", "&#160;\\\\u0000&#8239;"],
  ["\u00a0\r\n\u202f", "&#160;<br>&#8239;"],
  [
    "\tx-);-)\r\n&);(\rB-)\nY-) ; ",
    "&#9;x-&#41;&#59;-)<br>&amp;)&#59;(<br>B-&#41;<br>Y-) ;&#32;",
  ],
  ["\v \u00a0x\u202f \f", "&#11;&#32;&#160;x&#8239;&#32;&#12;"],
  [" \v\u00a0x\u202f\f ", "&#32;&#11;&#160;x&#8239;&#12;&#32;"],
  ["\fleft\fright", "&#12;left\fright"],
])(
  "preserves Markdown table edge spacing in the header and cell for %j",
  (value, expected) => {
    const [header, , row] = formatCliOutput([{ [value]: value }], "md").split(
      "\n",
    );
    expect(header).toBe(`| ${expected} |`);
    expect(row).toBe(`| ${expected} |`);
  },
);

it.each<[string, unknown, "toon" | "json" | "yaml" | "jsonl" | "md", string]>([
  ["no value as TOON", undefined, "toon", ""],
  ["no value as JSON", undefined, "json", ""],
  ["no value as YAML", undefined, "yaml", ""],
  ["no value as Markdown", undefined, "md", ""],
  [
    "only present members as Markdown sections",
    { a: undefined, b: { c: undefined, d: [1] }, e: null, f: "undefined" },
    "md",
    "## b.d\n\n\\[1\\]\n\n## e\n\nnull\n\n## f\n\nundefined",
  ],
  ["a scalar as TOON", 12, "toon", "12"],
  ["text as TOON", "text", "toon", "text"],
  [
    "an object as TOON",
    { a: 1, b: [1, 2], c: { d: "x" } },
    "toon",
    "a: 1\nb[2]: 1,2\nc:\n  d: x",
  ],
  [
    "rows as TOON",
    [
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ],
    "toon",
    "[2]{id,name}:\n  1,a\n  2,b",
  ],
  ["malformed JSON text as JSON", "{not json", "json", '"{not json"'],
  ["plain text as JSON", "plain", "json", '"plain"'],
  [
    "nested BigInt values as JSON",
    { big: 9007199254740993n, nested: [1n, { x: 2n }] },
    "json",
    '{\n  "big": "9007199254740993",\n  "nested": [\n    "1",\n    {\n      "x": "2"\n    }\n  ]\n}',
  ],
  [
    "a BigInt value as JSON Lines",
    { big: 9007199254740993n },
    "jsonl",
    '{"big":"9007199254740993"}',
  ],
  ["rows as JSON Lines", [{ a: 1 }, { a: 2 }], "jsonl", '{"a":1}\n{"a":2}'],
  [
    "an object as YAML",
    { a: 1, b: [1, 2] },
    "yaml",
    "a: 1\nb:\n  - 1\n  - 2\n",
  ],
])("formats %s", (_name, value, format, expected) => {
  expect(formatCliOutput(value, format)).toBe(expected);
});

it.each(['  {"a":9007199254740993}  ', "[1e400]"])(
  "keeps top-level JSON-looking strings unchanged: %s",
  (value) => {
    expect(JSON.parse(formatCliOutput(value, "json"))).toBe(value);
  },
);

it("omits absent Markdown fields without losing empty strings or later cells", () => {
  const present = { empty: "", explicit: null, literal: "undefined" };
  const partial = { absent: undefined, ...present };
  const later = { ...present, optional: 0 };
  const table = formatCliOutput(partial, "md");
  expect(table).toBe(formatCliOutput(present, "md"));
  expect(table).toContain("empty");
  expect(table).toContain("null");
  expect(table).toContain("undefined");
  expect(
    formatCliOutput([{ ...partial, optional: undefined }, later], "md"),
  ).toBe(formatCliOutput([present, later], "md"));
});

it("renders records with only absent fields like empty records at every depth", () => {
  for (const rows of [
    [{ absent: undefined }],
    [{}, { absent: undefined }, {}],
  ]) {
    const empty = rows.map(() => ({}));
    expect(formatCliOutput(rows, "md")).toBe(formatCliOutput(empty, "md"));
    expect(formatCliOutput({ rows }, "md")).toBe(
      formatCliOutput({ rows: empty }, "md"),
    );
  }
});

it("keeps gaps in Markdown arrays and refuses them as delimited rows", () => {
  for (const record of [{}, { absent: undefined }, { n: 0 }]) {
    for (let hole = 0; hole < 3; hole++) {
      const rows: unknown[] = [record, record, record];
      Reflect.deleteProperty(rows, hole);
      const explicit = rows.slice();
      explicit[hole] = null;
      expect(formatCliOutput(rows, "md")).toBe(formatCliOutput(explicit, "md"));
      expect(formatCliOutput({ rows }, "md")).toBe(
        formatCliOutput({ rows: explicit }, "md"),
      );
      for (const format of ["csv", "tsv"] as const) {
        const result = prepareDelimitedOutput(rows, format, {
          fields: ["n"],
          metadata: {},
        });
        expect(result).toMatchObject({
          ok: false,
          error: { _tag: "AnalysisInputError" },
        });
      }
    }
  }
  const empty: unknown[] = [];
  empty.length = 2;
  expect(formatCliOutput(empty, "md")).toBe(
    formatCliOutput([null, null], "md"),
  );
});

it("counts only populated fields when selecting the sparse Markdown layout", () => {
  const records = Array.from({ length: 5 }, (_, i) => ({
    [`value_${i}`]: i,
    unused: undefined,
  }));
  expect(formatCliOutput(records, "md")).toContain("| Record");
});

it("keeps large integers in sparse Markdown records", () => {
  const records = Array.from({ length: 8 }, (_, index) => ({
    [`count_${index}`]: 9007199254740993n + BigInt(index),
  }));
  const markdown = formatCliOutput(records, "md");
  expect(markdown).toContain("| Record");
  expect(markdown).toContain("9007199254740993");
  expect(markdown).toContain("9007199254741000");
});

const parseDelimited = (source: string, delimiter: string): string[][] => {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else quoted = false;
      } else cell += character;
      continue;
    }
    if (character === '"' && cell.length === 0) {
      quoted = true;
      continue;
    }
    if (character === delimiter) {
      record.push(cell);
      cell = "";
      continue;
    }
    if (character === "\r" || character === "\n") {
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      record.push(cell);
      records.push(record);
      record = [];
      cell = "";
      continue;
    }
    cell += character;
  }
  if (cell.length > 0 || record.length > 0) {
    record.push(cell);
    records.push(record);
  }
  return records;
};

it.each([
  { format: "csv" as const, delimiter: "," },
  { format: "tsv" as const, delimiter: "\t" },
])(
  "round-trips escaped $format fields and Unicode values",
  ({ format, delimiter }) => {
    const rows = [
      {
        name: 'A, "quoted" name',
        note: "first line\r\nsecond\tline — café 雪",
        count: 0,
        ignored: { nested: true },
      },
      { name: "", note: "", count: false },
      { name: "欠", count: null },
    ];
    const output = formatCliOutput(rows, format, {
      fields: ["name", "note", "count"],
      metadata: {
        version: 1,
        coverage: { status: "page", examined: 3, total: 8, next_offset: 3 },
        view: { offset: 0, limit: 3 },
      },
    });
    const lineEnding = format === "csv" ? "\r\n" : "\n";
    const metadataEnd = output.indexOf(lineEnding);
    const metadataLine = output.slice(0, metadataEnd);
    const records = output
      .slice(metadataEnd + lineEnding.length)
      .replace(/\r?\n$/u, "");
    expect(
      JSON.parse(metadataLine!.slice("# rea-delimited-v1 ".length)),
    ).toEqual({
      version: 1,
      coverage: { status: "page", examined: 3, total: 8, next_offset: 3 },
      view: { offset: 0, limit: 3 },
    });
    expect(parseDelimited(records, delimiter)).toEqual([
      ["name", "note", "count"],
      ['A, "quoted" name', "first line\r\nsecond\tline — café 雪", "0"],
      ["", "", "false"],
      ["欠", "", ""],
    ]);
  },
);

it.each(["  =1+1", "+1", "-1", "@SUM(A1:A2)"])(
  "refuses formula-leading string cells without changing the source value %j",
  (value) => {
    const row = { target: value };
    const result = prepareDelimitedOutput([row], "csv", {
      fields: ["target"],
      metadata: {},
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        userMessage: expect.stringContaining("formula-leading"),
      },
    });
    expect(row.target).toBe(value);
  },
);

it("keeps a null word size null and a native word size numeric", () => {
  const wasm = { format: "wasm", bits: null };
  const native = { format: "elf", bits: 64 };
  expect(formatCliOutput(wasm, "json")).toBe(
    '{\n  "format": "wasm",\n  "bits": null\n}',
  );
  expect(formatCliOutput(native, "json")).toBe(
    '{\n  "format": "elf",\n  "bits": 64\n}',
  );
  expect(formatCliOutput(wasm, "yaml")).toBe("format: wasm\nbits: null\n");
  expect(formatCliOutput(native, "yaml")).toBe("format: elf\nbits: 64\n");
  expect(formatCliOutput(wasm, "toon")).toBe("format: wasm\nbits: null");
  expect(formatCliOutput(native, "toon")).toBe("format: elf\nbits: 64");
  expect(formatCliOutput(wasm, "md")).toContain("| bits   | null  |");
  expect(formatCliOutput(native, "md")).toContain("| bits   | 64    |");
  for (const format of ["csv", "tsv"] as const) {
    const rows = formatCliOutput([wasm, native], format, {
      fields: ["bits"],
      metadata: {},
    });
    const lineEnding = format === "csv" ? "\r\n" : "\n";
    const body = rows.slice(rows.indexOf(lineEnding) + lineEnding.length);
    expect(
      parseDelimited(
        body.replace(/\r?\n$/u, ""),
        format === "csv" ? "," : "\t",
      ),
    ).toEqual([["bits"], [""], ["64"]]);
  }
});

it("refuses formula-leading column headers", () => {
  expect(
    prepareDelimitedOutput([{ value: "safe" }], "csv", {
      fields: ["=header"],
      metadata: {},
    }),
  ).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
});

it("preserves nested big integers in dense Markdown cells and mixed arrays", () => {
  const count = 9007199254740993n;
  const rows = [{ detail: { count } }, { detail: [count] }];
  const markdown = formatCliOutput(rows, "md");
  expect(markdown).toContain('\\{"count"&#58;"9007199254740993"\\}');
  expect(markdown).toContain('\\["9007199254740993"\\]');
  expect(formatCliOutput([count, null], "md")).toBe(
    '\\["9007199254740993",null\\]',
  );
});
