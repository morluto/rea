import {
  renderFailure,
  cliFailurePresentation,
} from "../../../src/cli/outputEnvelope.js";
import { CliOutcome } from "../../../src/cliLogging.js";
import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { captureResultOutput } from "../../support/cli/capturedOutput.js";
import { Writable } from "node:stream";

import { decode as decodeToon } from "@toon-format/toon";
import { estimateTokenCount } from "tokenx";
import { expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

import { formatCliOutput } from "../../../src/cli/cliOutputFormatter.js";
import {
  parseCliOutputArguments,
  renderCliDocument,
} from "../../../src/cli/cliOutput.js";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";
import { projectAppleAssetCatalogPage } from "../../../src/domain/apple/appleAssetCatalog.js";

const parseJsonLines = (text: string): unknown[] =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));

const source = [{ selected: 1 }, { other: 2 }, { selected: null }];

const freezeRecursively = <T>(value: T): T => {
  if (typeof value !== "object" || value === null || Object.isFrozen(value))
    return value;
  for (const child of Object.values(value)) freezeRecursively(child);
  return Object.freeze(value);
};

const runRows = async (
  value: unknown,
  flags: readonly string[],
  expectedExitCode = 0,
): Promise<string> => {
  const args = ["rows", ...flags];
  const { output, text: capturedText } = captureResultOutput(args);
  if (output === undefined) throw new Error("Missing CLI output owner");
  const cli = createCommandCli(output);
  registerCliCommand(cli, "rows", { run: () => new CliOutcome(value) });
  let fallback = "";
  await cli.serve(args, {
    exit: (code) => {
      expect(code).toBe(expectedExitCode);
    },
    stdout: (text) => {
      if (!output.handled) fallback += text;
    },
  });
  expect(fallback).toBe("");
  expect(output.handled).toBe(true);
  expect(output.failed).toBe(false);
  return capturedText();
};

const runFilteredCli = (
  value: unknown,
  format: "json" | "jsonl" | "yaml" | "toon" | "md" | "csv" | "tsv",
  filter?: string,
  fields?: readonly string[],
  expectedExitCode = 0,
): Promise<string> =>
  runRows(
    value,
    [
      "--format",
      format,
      ...(filter === undefined ? [] : ["--filter-output", filter]),
      ...(fields === undefined ? [] : ["--columns", fields.join(",")]),
    ],
    expectedExitCode,
  );

it.each([
  [9007199254740993n, "9007199254740993"],
  [-9007199254740993n, "-9007199254740993"],
  [9007199254740991n, Number.MAX_SAFE_INTEGER],
] as const)(
  "preserves TOON integer %s when selecting a single field",
  async (count, expected) => {
    const result = { count };
    const complete = await runFilteredCli(result, "toon");
    const selected = await runFilteredCli(result, "toon", "count");
    const repeated = await runFilteredCli(
      result,
      "toon",
      "count, count,.count",
    );
    expect(decodeToon(complete)).toEqual({ count: expected });
    expect(decodeToon(selected)).toBe(expected);
    expect(repeated).toBe(selected);
  },
);

it.each([
  "report\n",
  "report\n\n",
  "\n",
  "report\n  \n",
  "  first\nnext",
  "\n  first\n",
  "\ufeffreport",
])(
  "preserves whitespace and leading byte order marks in YAML text %j",
  async (text) => {
    const result = await runFilteredCli({ text }, "yaml", "text");
    expect(parseAllDocuments(result).map((doc) => doc.toJSON())).toEqual([
      text,
    ]);
  },
);

it.each([
  "This diagnostic has a single space on the next line.\n \nend",
  "a".repeat(77) + "📁archive.txt\nend",
])("round-trips long quoted YAML text through UTF-8: %j", async (text) => {
  const result = await runFilteredCli({ text }, "yaml", "text");
  const [document] = parseAllDocuments(Buffer.from(result).toString("utf8"));
  expect(document?.errors).toEqual([]);
  expect(document?.toJSON()).toBe(text);
});

it.each([" \n", "  \n \n", " \t\n", " \n\t\n"])(
  "preserves spaces on otherwise blank YAML lines in nested values %j",
  async (text) => {
    const value = { rows: [{ text }], lines: [text, "\n", "  first\nnext\n"] };
    const result = await runFilteredCli(value, "yaml");
    const documents = parseAllDocuments(result);
    expect(documents.flatMap((doc) => doc.errors)).toEqual([]);
    expect(documents.map((doc) => doc.toJSON())).toEqual([value]);
  },
);

it("keeps YAML path spellings and distinct keys in readers with implicit scalar types", async () => {
  const rows = ["on", "off", "2026-02-23", "12:33", "1_000"].map(
    (logical_path) => ({ logical_path, enabled: false, count: 2 }),
  );
  const names = { yes: "first", on: "second", no: "third", off: "fourth" };
  const output = await runFilteredCli({ rows, names }, "yaml", "rows,names");
  for (const version of ["1.1", "1.2"] as const) {
    const documents = parseAllDocuments(output, { version });
    expect(documents.flatMap((doc) => doc.errors)).toEqual([]);
    expect(documents.map((doc) => doc.toJSON())).toEqual([{ rows, names }]);
  }
});

it("keeps Unicode line breaks distinct from spaces in YAML keys and paths", async () => {
  const value = {
    paths: {
      "a\u0085b": "first\u2028file",
      "a b": "second\u2029file",
      "a\tb": "tab\tfile",
      "a\u2028b": "third\u0085file",
      "a\u2029b": "fourth\\Nfile",
    },
  };
  const output = await runFilteredCli(value, "yaml", "paths");
  for (const text of [output, renderCliDocument(value, "yaml", false)]) {
    expect(text).not.toMatch(/[\t\u0085\u2028\u2029]/u);
    const documents = parseAllDocuments(text);
    expect(documents.flatMap((doc) => doc.errors)).toEqual([]);
    expect(documents.map((doc) => doc.toJSON())).toEqual([value]);
  }
});

it("escapes controls in a selected YAML scalar without changing literal backslashes", async () => {
  const text = "\\L\u0085\u009b31mabc\u2028def\u2029\ufffe\uffff";
  const output = await runFilteredCli({ text }, "yaml", "text");
  expect(output).not.toMatch(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/u);
  const [document] = parseAllDocuments(output);
  expect(document?.errors).toEqual([]);
  expect(document?.toJSON()).toBe(text);
});

it("round-trips YAML rows that share the same coverage object", async () => {
  const coverage = Object.freeze({ complete: true });
  const rows = Array.from({ length: 128 }, (_, id) => ({ id, coverage }));
  const result = await runFilteredCli({ rows }, "yaml");
  const documents = parseAllDocuments(result);
  expect(documents.flatMap((doc) => doc.errors)).toEqual([]);
  expect(documents.map((doc) => doc.toJSON())).toEqual([{ rows }]);
});

it("preserves line breaks around long indented YAML fields", async () => {
  const text = `  ${"line ".repeat(20)}end\n  \nnext`;
  const value = { rows: [{ text }, { text: `\n${text}\n` }] };
  const result = await runFilteredCli(value, "yaml", "rows[].text");
  const documents = parseAllDocuments(result);
  expect(documents.flatMap((doc) => doc.errors)).toEqual([]);
  expect(documents.map((doc) => doc.toJSON())).toEqual([value]);
});

it.each(["--- next section", "..."])(
  "keeps %s inside a long YAML scalar after field selection",
  async (suffix) => {
    const text = `${"Sample report ".repeat(5)}truncated ${suffix}`;
    const result = await runFilteredCli({ text }, "yaml", "text");
    for (const yaml of [result, renderCliDocument(text, "yaml", false)]) {
      const documents = parseAllDocuments(yaml);
      expect(documents.flatMap((doc) => doc.errors)).toEqual([]);
      expect(documents.map((doc) => doc.toJSON())).toEqual([text]);
    }
  },
);

it("preserves a leading byte order mark in the first YAML key", async () => {
  const value = { "\ufeffname": "file", name: "other" };
  const result = await runFilteredCli(value, "yaml");
  const [document] = parseAllDocuments(result);
  expect(document?.errors).toEqual([]);
  expect(document?.toJSON()).toEqual(value);
});

it("preserves the last YAML field in a result and a standalone document", async () => {
  const value = { text: "report\n\n" };
  const result = await runFilteredCli(value, "yaml");
  const standalone = renderCliDocument(value, "yaml", false);
  for (const yaml of [result, standalone])
    expect(parseAllDocuments(yaml).map((doc) => doc.toJSON())).toEqual([value]);
});

it("preserves trailing blank lines in a YAML failure message", () => {
  const failure = { code: "UNKNOWN", message: "report\n\n" };
  const result = renderFailure(
    failure,
    { command: "rows", duration: "1ms" },
    undefined,
    cliFailurePresentation(
      parseCliOutputArguments(["--format", "yaml"]),
      false,
    ),
    false,
  );
  expect(parseAllDocuments(result).map((doc) => doc.toJSON())).toEqual([
    failure,
  ]);
});

const namedRowsDocument = freezeRecursively({
  rows: [{ name: "first" }, { name: "second" }, { name: "third" }],
});

it("selects fields after comma and space in CLI output", async () => {
  const output = await runFilteredCli(
    { name: "sample", source: "local" },
    "json",
    "name, source",
  );
  expect(JSON.parse(output)).toEqual({ name: "sample", source: "local" });
});

it.each(["json", "jsonl"] as const)(
  "keeps a repeated field selection scalar in %s rows",
  async (format) => {
    const once = await runFilteredCli(source, format, "selected");
    expect(
      await runFilteredCli(source, format, "selected, selected,.selected"),
    ).toBe(once);
  },
);

it.each(["csv", "tsv"] as const)(
  "exports one collection for a repeated %s path after resolving separator spaces",
  async (format) => {
    const value = { page: namedRowsDocument };
    const filter = "page.rows, page.rows";
    const output = await runFilteredCli(value, format, filter, ["name"]);
    const [meta, ...lines] = output.trimEnd().split(/\r?\n/u);
    expect(JSON.parse(meta!.slice("# rea-delimited-v1 ".length))).toMatchObject(
      {
        selected_path: ["page", "rows"],
      },
    );
    expect(lines).toEqual(["name", "first", "second", "third"]);
    const distinct = { ...value, " page": namedRowsDocument };
    const error = await runFilteredCli(distinct, format, filter, ["name"], 1);
    expect(JSON.parse(error)).toMatchObject({ code: "invalid_request" });
  },
);

it("preserves exact whitespace keys in a multi-field filter", async () => {
  const value = {
    setting: "example",
    " source": "literal source",
    source: "ordinary source",
    "\tnote": "literal note",
    note: "ordinary note",
    "user name": "Ada",
  };
  const output = await runFilteredCli(
    value,
    "json",
    "setting, source,\tnote, user name",
  );
  expect(JSON.parse(output)).toEqual({
    setting: "example",
    " source": "literal source",
    "\tnote": "literal note",
    "user name": "Ada",
  });
});

it("keeps a literal selector when an array record owns the exact key", async () => {
  const value = [
    { setting: 1, source: "ordinary" },
    { setting: 2, " source": "literal", source: "ordinary" },
  ];
  const output = await runFilteredCli(value, "json", "setting, source");
  expect(JSON.parse(output)).toEqual([
    { setting: 1 },
    { setting: 2, " source": "literal" },
  ]);
});

it.each([
  ["rows[0].name", ["first"]],
  ["rows[1].name", ["second"]],
  ["rows[-1].name", ["third"]],
  ["rows[1,].name", ["second", "third"]],
  ["rows[-1,].name", ["third"]],
  ["rows[,2].name", ["first", "second"]],
  ["rows[0,1.99999999999999999].name", ["first"]],
  ["rows[1.99999999999999999,].name", ["second", "third"]],
  ["rows[-1.99999999999999999,].name", ["third"]],
  ["rows[ -.99999999999999999 , 1. ].name", ["first"]],
  ["rows[.9,-.9].name", []],
  ["rows[-9,2].name", ["first", "second"]],
  ["rows[2,1].name", []],
  ["rows[].name", ["first", "second", "third"]],
  ["rows[-4].name", []],
  ["rows[3].name", []],
] as const)("selects the requested rows for %s", async (filter, names) => {
  const output = await runFilteredCli(namedRowsDocument, "json", filter);
  expect(JSON.parse(output)).toEqual({ rows: names.map((name) => ({ name })) });
});

it("keeps index and open-ended selections consistent in JSON Lines", async () => {
  const output = await runFilteredCli(
    namedRowsDocument,
    "jsonl",
    "rows[0].name, rows[-1,].name",
  );
  const records = parseJsonLines(output);
  expect(records.slice(0, -1)).toEqual([{ name: "first" }, { name: "third" }]);
  expect(records.at(-1)).toMatchObject({
    $rea: "jsonl/v1",
    type: "metadata",
    records: { emitted: 2, source: 3 },
  });
});

it("selects indices directly from a root array in source order", async () => {
  const value = namedRowsDocument.rows;
  const output = await runFilteredCli(value, "json", "[-1].name,[0].name");
  expect(JSON.parse(output)).toEqual([{ name: "first" }, { name: "third" }]);
});

it.each(["yaml", "toon", "md"] as const)(
  "emits a selected null as %s",
  async (format) => {
    const stdout = await runFilteredCli({ binding: null }, format, "binding");
    if (format === "yaml") {
      const documents = parseAllDocuments(stdout);
      expect(documents).toHaveLength(1);
      expect(documents[0]?.toJSON()).toBeNull();
    } else {
      expect(stdout).toBe("null\n");
    }
  },
);

it.each(["csv", "tsv"] as const)(
  "exports only explicitly selected %s fields and retains page metadata",
  async (format) => {
    const value = {
      normalized_result: {
        rows: [{ name: "alpha", note: "café", other: "not selected" }],
        coverage: {
          status: "page",
          examined: 1,
          total: 3,
          next_offset: 1,
          exhausted: false,
        },
        source_coverage: { status: "partial" },
        source_complete: false,
        view: { offset: 0, limit: 1, fields: ["name", "note"] },
      },
    };
    const output = await runFilteredCli(
      value,
      format,
      "normalized_result.rows",
      ["note", "name"],
    );
    const [metadataLine, header, row] = output.trimEnd().split(/\r?\n/u);
    expect(
      JSON.parse(metadataLine!.slice("# rea-delimited-v1 ".length)),
    ).toMatchObject({
      selected_path: ["normalized_result", "rows"],
      coverage: { total: 3, next_offset: 1 },
      source_coverage: { status: "partial" },
      source_complete: false,
      view: { offset: 0, limit: 1 },
    });
    expect(header).toBe(format === "csv" ? "note,name" : "note\tname");
    expect(row).toBe(format === "csv" ? "café,alpha" : "café\talpha");
    expect(output).not.toContain("not selected");
  },
);

it.each(["csv", "tsv"] as const)(
  "keeps single empty cells as records in %s exports",
  async (format) => {
    const rows = [
      { name: "" },
      { name: null },
      {},
      { name: 0 },
      { name: false },
    ];
    const output = await runFilteredCli({ rows }, format, "rows", ["name"]);
    const ending = format === "csv" ? "\r\n" : "\n";
    expect(output.split(ending).slice(1)).toEqual([
      "name",
      '""',
      '""',
      '""',
      "0",
      "false",
      "",
    ]);
  },
);

it.each(["csv", "tsv"] as const)(
  "preserves the continuation and final page of a %s guidance export",
  async (format) => {
    for (const page of [
      { offset: 0, has_more: true, next_cursor: "next-page" },
      { offset: 1, has_more: false },
    ]) {
      const pagination = { limit: 1, total_matches: 2, ...page };
      const output = await runFilteredCli(
        {
          matches: [{ heading: "Overview", next_cursor: "row" }],
          ...pagination,
        },
        format,
        "matches",
        ["heading"],
      );
      const [metadataLine, ...rows] = output.trimEnd().split(/\r?\n/u);
      expect(
        JSON.parse(metadataLine!.slice("# rea-delimited-v1 ".length))
          .pagination,
      ).toEqual(pagination);
      expect(rows).toEqual(["heading", "Overview"]);
    }
  },
);

it.each(["csv", "tsv"] as const)(
  "keeps the rest of source coverage when exporting its issues as %s",
  async (format) => {
    const source = freezeRecursively({
      normalized_result: {
        source_coverage: {
          status: "partial",
          issues: [{ code: "missing-body", detail: "not selected" }],
        },
      },
    });
    const output = await runFilteredCli(
      source,
      format,
      "normalized_result.source_coverage.issues",
      ["code"],
    );
    const [metadata, ...rows] = output.trimEnd().split(/\r?\n/u);
    expect(
      JSON.parse(metadata!.slice("# rea-delimited-v1 ".length)),
    ).toMatchObject({
      selected_path: ["normalized_result", "source_coverage", "issues"],
      source_coverage: { status: "partial", issues: null },
    });
    expect(output).not.toContain("not selected");
    expect(rows).toEqual(["code", "missing-body"]);
  },
);

it.each([
  ["inspect_elf_unwind_ranges", "ranges", { returned: 1, total: 2 }],
  [
    "inspect_pe_unwind_ranges",
    "entries",
    { kind: "primary", returned: 1, total: 2 },
  ],
  ["inspect_cpp_classes", "classes", { kind: "rtti", returned: 1, total: 2 }],
  ["inspect_dwarf_units", "units", {}],
  [
    "inspect_delphi_map",
    "rows",
    { status: "partial", table_present: true, observed_matches: 2 },
  ],
] as const)(
  "exports the continuation and terminal offsets of %s only for %s",
  async (operation, table, details) => {
    for (const [format, offset, next] of [
      ["csv", 0, 1],
      ["tsv", 1, null],
    ] as const) {
      const page = { offset, limit: 1, next_offset: next, ...details };
      const report = {
        operation,
        normalized_result: {
          ...(table === "units" ? { total_units: 2 } : {}),
          page: { ...page, extra: "unselected" },
          [table]: [{ label: "selected" }],
          sibling: [{ label: "other" }],
        },
      };
      for (const key of [table, "sibling"]) {
        const text = await runFilteredCli(
          report,
          format,
          `normalized_result.${key}`,
          ["label"],
        );
        const [line, ...rows] = text.trimEnd().split(/\r?\n/u);
        expect(rows).toEqual(["label", key === table ? "selected" : "other"]);
        expect(
          JSON.parse(line!.slice("# rea-delimited-v1 ".length)).pagination,
        ).toEqual(
          key !== table
            ? {}
            : key === "units"
              ? { ...page, returned: 1, total: 2 }
              : page,
        );
      }
    }
  },
);

const exportColumn = async (
  report: unknown,
  format: "csv" | "tsv",
  table: string,
  column: string,
) => {
  const output = await runFilteredCli(
    report,
    format,
    `normalized_result.${table}`,
    [column],
  );
  const [line, ...rows] = output.trimEnd().split(/\r?\n/u);
  expect(line).toMatch(/^# rea-delimited-v1 /u);
  return {
    rows,
    pagination: JSON.parse(line!.slice("# rea-delimited-v1 ".length))
      .pagination,
  };
};

it.each(["csv", "tsv"] as const)(
  "only exports the asset catalog record cursor for the paged %s table",
  async (format) => {
    const sha256 = "a".repeat(64);
    const result = projectAppleAssetCatalogPage({
      targetSha256: sha256,
      catalogs: [
        {
          path: "Assets.car",
          sha256,
          records: [{ Name: "One" }, { Name: "Two" }, { Name: "Three" }],
        },
      ],
      resourceReferences: [
        {
          sourceNodeId: "node",
          sourcePath: "Panel.nib",
          sourceArchiveSha256: sha256,
          field: "NSImageName",
          key: "One",
        },
      ],
      offset: 1,
      limit: 1,
    });
    for (const [table, column, value] of [
      ["records", "asset_name", "Two"],
      ["catalogs", "path", "Assets.car"],
      ["resource_key_matches", "key", "One"],
    ] as const) {
      const { rows, pagination } = await exportColumn(
        { operation: "inspect_asset_catalog", normalized_result: result },
        format,
        table,
        column,
      );
      expect(rows).toEqual([column, value]);
      expect(pagination).toEqual(
        table === "records"
          ? { offset: 1, limit: 1, next_offset: 2, truncated: true }
          : {},
      );
    }
  },
);

it.each(["csv", "tsv"] as const)(
  "keeps the native trace node cursor off unpaged %s rows",
  async (format) => {
    const exportTable = async (
      table: string,
      column: string,
      capped = false,
    ) => {
      return exportColumn(
        {
          operation: "trace_native_values",
          normalized_result: {
            nodes: [{ id: "n1" }],
            edges: [{ source: "n1", target: "n2" }],
            procedures: [{ address: "main" }],
            unknowns: [{ procedure: "main", reason: "unresolved" }],
            next_offset: 1,
            page_truncated: true,
            traversal: capped
              ? { status: "truncated", reasons: ["max_nodes"] }
              : { status: "complete" },
            truncated: true,
          },
        },
        format,
        table,
        column,
      );
    };
    for (const [table, column] of [
      ["procedures", "address"],
      ["unknowns", "procedure"],
    ] as const) {
      expect(await exportTable(table, column)).toEqual({
        rows: [column, "main"],
        pagination: {},
      });
      expect((await exportTable(table, column, true)).pagination).toEqual({
        truncated: true,
      });
    }
    for (const [table, column] of [
      ["nodes", "id"],
      ["edges", "source"],
    ] as const)
      expect(await exportTable(table, column)).toEqual({
        rows: [column, "n1"],
        pagination: { next_offset: 1, truncated: true },
      });
  },
);

it.each(["csv", "tsv"] as const)(
  "keeps NTFS journal byte offsets separate from MFT record indices in %s",
  async (format) => {
    for (const [start, index, limit, nextByte, nextSlot] of [
      [0, 0, 1, 8, 3],
      [8, 0, 0, null, 0],
      [0, 3, 1, 8, null],
    ] as const) {
      const report = {
        operation: "inspect_ntfs_journal",
        parameters: {
          start_file_offset: start,
          max_rows: 1,
          mft_record_start: index,
          mft_record_limit: limit,
        },
        normalized_result: {
          rows: [{ kind: start === 0 ? "coverage" : "event" }],
          nextFileOffset: nextByte,
          mftMetadata: {
            record_headers: limit === 0 ? [] : [{ index }],
            record_header_start_index: index,
            next_record_header_index: nextSlot,
          },
        },
      };
      for (const [table, column, pagination] of [
        ["rows", "kind", { offset: start, limit: 1, next_offset: nextByte }],
        [
          "mftMetadata.record_headers",
          "index",
          { offset: index, limit, next_offset: nextSlot },
        ],
      ] as const) {
        const exported = await exportColumn(report, format, table, column);
        expect(exported.pagination).toEqual(pagination);
      }
    }
  },
);

it.each(["csv", "tsv"] as const)(
  "keeps JVM member item cursors in %s",
  async (format) => {
    for (const [offset, limit, next] of [
      [0, 16, 16],
      [16, 8, null],
    ] as const) {
      const returned = next === null ? 8 : limit;
      const report = {
        operation: "inspect_jvm_members",
        parameters: { table: "methods", offset, limit },
        normalized_result: {
          table: "methods",
          items: [{ index: offset, name: "run", descriptor: "()V" }],
          coverage: {
            status: "page",
            examined: returned,
            total: 24,
            next_offset: next,
            exhausted: next === null,
          },
        },
      };
      expect(await exportColumn(report, format, "items", "name")).toEqual({
        rows: ["name", "run"],
        pagination: { offset, limit, next_offset: next },
      });
    }
    const omitted = {
      operation: "inspect_jvm_members",
      parameters: { table: "methods" },
      normalized_result: {
        table: "methods",
        items: [{ index: 0, name: "run", descriptor: "()V" }],
        coverage: {
          status: "page",
          examined: 32,
          total: 40,
          next_offset: 32,
          exhausted: false,
        },
      },
    };
    expect(await exportColumn(omitted, format, "items", "name")).toEqual({
      rows: ["name", "run"],
      pagination: { next_offset: 32 },
    });
  },
);

it.each(["csv", "tsv"] as const)(
  "keeps native search cursors off scope-wide %s tables",
  async (format) => {
    for (const [operation, scopeTables] of [
      [
        "search_bytes",
        ["skipped_uninitialized", "skipped_not_loaded", "skipped_overlays"],
      ],
      ["search_instructions", ["ranges", "skipped"]],
    ] as const) {
      const instruction = operation === "search_instructions";
      for (const next_cursor of ["resume", null]) {
        const page = {
          next_cursor,
          ...(instruction ? { truncated: next_cursor !== null } : {}),
        };
        const searched = {
          ...Object.fromEntries(
            scopeTables.map((key) => [
              key,
              [{ start: "0x10", segment: ".bss" }],
            ]),
          ),
          ...(!instruction ? { blocks: [{ start: "0x20" }] } : {}),
        };
        const report = {
          operation,
          normalized_result: {
            ...page,
            searched,
            matches: [{ address: "0x20" }],
          },
        };
        expect(
          await exportColumn(report, format, "matches", "address"),
        ).toEqual({
          rows: ["address", "0x20"],
          pagination: page,
        });
        if (!instruction)
          expect(
            await exportColumn(report, format, "searched.blocks", "start"),
          ).toEqual({
            rows: ["start", "0x20"],
            pagination: page,
          });
        for (const key of scopeTables) {
          const range = key === "ranges";
          expect(
            await exportColumn(
              report,
              format,
              `searched.${key}`,
              range ? "start" : "segment",
            ),
          ).toEqual({
            rows: range ? ["start", "0x10"] : ["segment", ".bss"],
            pagination: {},
          });
        }
      }
    }
  },
);

it("does not substitute an outer field for a selected metadata collection", async () => {
  const output = await runFilteredCli(
    {
      unknowns: [{ kind: "outer" }],
      limitations: ["Partial capture"],
      page: { unknowns: [{ kind: "inner", statement: "not selected" }] },
    },
    "csv",
    "page.unknowns",
    ["kind"],
  );
  const [metadata, ...rows] = output.trimEnd().split("\r\n");
  expect(
    JSON.parse(metadata!.slice("# rea-delimited-v1 ".length)),
  ).toMatchObject({
    unknowns: null,
    limitations: ["Partial capture"],
  });
  expect(rows).toEqual(["kind", "inner"]);
});

it("retains owning-view metadata when rows are selected through a nested page", async () => {
  const value = {
    normalized_result: {
      kind: "managed-members",
      parent_evidence_id: "evd_parent",
      parent_operation: "inspect_managed_members",
      parent_digest: "parent",
      coverage: { total: 4, next_offset: 2, exhausted: false },
      source_coverage: { status: "partial" },
      limitations: ["Source bodies were not available"],
      unknowns: [{ reason: "body_unavailable", member: "Run" }],
      view: {
        kind: "managed-members",
        collection: "methods",
        offset: 1,
        limit: 1,
      },
      page: { collection: "methods", rows: [{ name: "Run" }] },
    },
  };
  const output = await runFilteredCli(
    value,
    "csv",
    "normalized_result.page.rows",
    ["name"],
  );
  const [metadataLine] = output.split(/\r?\n/u);
  expect(
    JSON.parse(metadataLine!.slice("# rea-delimited-v1 ".length)),
  ).toMatchObject({
    selected_path: ["normalized_result", "page", "rows"],
    coverage: { total: 4, next_offset: 2 },
    source_coverage: { status: "partial" },
    limitations: ["Source bodies were not available"],
    unknowns: [{ reason: "body_unavailable", member: "Run" }],
    view: { collection: "methods", offset: 1, limit: 1 },
    provenance: {
      parent_evidence_id: "evd_parent",
      parent_operation: "inspect_managed_members",
      parent_digest: "parent",
    },
  });
});

it("refuses spreadsheet formula-leading text in CSV but preserves it in JSON", async () => {
  const value = { rows: [{ logical_path: "=1+1" }] };
  const csv = await runFilteredCli(value, "csv", "rows", ["logical_path"], 1);
  expect(JSON.parse(csv)).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    message: expect.stringContaining("formula-leading"),
  });
  const json = await runFilteredCli(value, "json");
  expect(JSON.parse(json)).toEqual(value);
});

it("returns a structured limitation when a selected CSV cell is nested", async () => {
  const output = await runFilteredCli(
    { normalized_result: { rows: [{ nested: { value: "not flattened" } }] } },
    "csv",
    "normalized_result.rows",
    ["nested"],
    1,
  );
  expect(JSON.parse(output)).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    details: {
      issues: [
        {
          message: expect.stringContaining("not flattened"),
        },
      ],
    },
  });
});

it("returns a structured limitation when the selected view is not a row array", async () => {
  const output = await runFilteredCli(
    { normalized_result: { summary: { count: 1 } } },
    "tsv",
    "normalized_result.summary",
    ["count"],
    1,
  );
  expect(JSON.parse(output)).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    details: {
      issues: [
        {
          message: expect.stringContaining("row-array path"),
        },
      ],
    },
  });
});

it("renders only each record's own fields in heterogeneous Markdown tables", async () => {
  const value: unknown = JSON.parse(
    '[{"name":"first","constructor":"ctor","toString":"text","__proto__":"proto","enabled":false,"count":0},{"name":"second"},{"name":"third","constructor":0,"toString":false,"__proto__":null}]',
  );
  freezeRecursively(value);
  const json = await runFilteredCli(value, "json");
  expect(JSON.parse(json)).toEqual(value);
  const markdown = await runFilteredCli(value, "md");
  const rows = markdown
    .trim()
    .split("\n")
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  expect(rows[0]).toEqual([
    "name",
    "constructor",
    "toString",
    "\\_\\_proto\\_\\_",
    "enabled",
    "count",
  ]);
  expect(rows.slice(2)).toEqual([
    ["first", "ctor", "text", "proto", "false", "0"],
    ["second", "", "", "", "", ""],
    ["third", "0", "false", "null", "", ""],
  ]);
});

it("formats arrays of empty objects without columns as JSON in Markdown", async () => {
  const value: unknown = [{}, {}];
  freezeRecursively(value);
  const json = await runFilteredCli(value, "json");
  expect(JSON.parse(json)).toEqual(value);
  const markdown = await runFilteredCli(value, "md");
  expect(markdown).toBe("\\[\\{\\},\\{\\}\\]\n");
});

it.each(
  (["json", "jsonl"] as const).flatMap((format) =>
    [false, true].map((full) => ({ format, full })),
  ),
)(
  "preserves filtered array positions in $format (full: $full)",
  async ({ format, full }) => {
    const value = Object.freeze(
      source.map((item) => Object.freeze({ ...item })),
    );
    const text = await runRows(value, [
      "--format",
      format,
      "--filter-output",
      "selected",
      ...(full ? ["--full-output"] : []),
    ]);
    if (full && format === "jsonl") {
      const records = parseJsonLines(text);
      expect(records.slice(0, -1)).toEqual([1, null, null]);
      expect(records.at(-1)).toMatchObject({
        $rea: "jsonl/v1",
        type: "metadata",
        records: { path: ["data"], emitted: 3, source: 3, filter: "selected" },
        context: { ok: true, meta: { command: "rows" } },
      });
    } else if (full)
      expect(JSON.parse(text)).toMatchObject({
        ok: true,
        data: [1, null, null],
        meta: { command: "rows" },
      });
    else if (format === "json")
      expect(JSON.parse(text)).toEqual([1, null, null]);
    else expect(text).toBe("1\nnull\nnull\n");
    expect(value).toEqual(source);
  },
);

it.each(["json", "jsonl"] as const)(
  "counts the normalized filtered %s records",
  async (format) => {
    const text = await runRows(source, [
      "--format",
      format,
      "--filter-output",
      "selected",
      "--token-count",
    ]);
    expect(text).toBe(
      `${estimateTokenCount(format === "json" ? renderCliDocument([1, null, null], "json", false) : formatCliOutput([1, null, null], format) + "\n")}\n`,
    );
  },
);

it.each(["selected", "toString", "constructor"])(
  "normalizes only owned nested selection arrays for %s",
  async (filter) => {
    const value = [[{ selected: false }, {}], [{ selected: 0 }], []];
    const before = structuredClone(value);
    const { output, text: capturedText } = captureResultOutput([
      "--json",
      "--filter-output",
      filter,
    ]);
    await output?.write(value, {
      command: "rows",
      duration: "0ms",
    });
    expect(JSON.parse(capturedText())).toEqual(
      filter === "selected"
        ? [[false, null], [0], []]
        : [[null, null], [null], []],
    );
    expect(value).toEqual(before);
  },
);

it("finishes JSONL after a bounded large record before a missing selection", async () => {
  const value = [{ selected: "x".repeat(80 * 1024) }, {}];
  const chunks: Buffer[] = [];
  const output = createCliResultOutput(
    parseCliOutputArguments([
      "--format",
      "jsonl",
      "--filter-output",
      "selected",
    ]),
    new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        setImmediate(callback);
      },
    }),
  );
  if (output === undefined) throw new Error("Missing CLI output owner");
  await output.write(value, {
    command: "rows",
    duration: "0ms",
  });
  const lines = Buffer.concat(chunks).toString().trimEnd().split("\n");
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    value[0]?.selected,
    null,
  ]);
  expect(output.failed).toBe(false);
});

it("keeps single fields wrapped inside slices even when the root would unwrap them", async () => {
  const rows = freezeRecursively([
    { ["__proto__"]: 0, extra: true },
    { ["__proto__"]: null },
    {},
    { ["__proto__"]: { id: 1 } },
  ]);
  const root = await runFilteredCli(rows, "json", "__proto__");
  const sliced = await runFilteredCli(rows, "json", "[0,].__proto__");
  expect(JSON.parse(root)).toEqual([
    0,
    null,
    null,
    { ["__proto__"]: { id: 1 } },
  ]);
  expect(JSON.parse(sliced)).toEqual([
    { ["__proto__"]: 0 },
    { ["__proto__"]: null },
    {},
    { ["__proto__"]: { id: 1 } },
  ]);
});

it("does not invent selected JSON members from the object prototype", async () => {
  const value = freezeRecursively({ selected: { present: 7 } });
  const output = await runFilteredCli(value, "json", "selected.__proto__");
  expect(JSON.parse(output)).toEqual({ selected: {} });
  expect(value).toEqual({ selected: { present: 7 } });
});

it("escapes table delimiters and line breaks in Markdown cells", async () => {
  const value = freezeRecursively({
    selected: {
      pipe: "left|right",
      backslash: "left\\right",
      lines: "first line\nsecond line",
    },
  });

  const output = await runFilteredCli(value, "md", "selected");

  expect(output).toContain("left\\|right");
  expect(output).toContain("left\\\\right");
  expect(output).toContain("first line<br>second line");
  expect(output).not.toContain("left|right");
  expect(value.selected).toEqual({
    pipe: "left|right",
    backslash: "left\\right",
    lines: "first line\nsecond line",
  });
});

const projectionSource = freezeRecursively([
  {
    rows: [
      { id: 0, left: "l0", right: "r0", retained: [0, 10] },
      { id: 1, left: "l1", right: "r1", retained: [1, 11] },
      { id: 2, left: "l2", right: "r2", retained: [2, 12] },
      { id: 3, left: "l3", right: "r3", retained: [3, 13] },
    ],
  },
]);

const overlappingPaths = [
  "rows[0,3].left,rows[1,4].right",
  "rows[1,4].right,rows[0,3].left",
] as const;

it("projects sibling fields over the same open slice without losing empty rows", async () => {
  const rows = [
    { skip: true },
    { left: 1, right: 2, extra: 3 },
    null,
    { left: 4 },
  ];
  const output = await runFilteredCli(
    { rows },
    "json",
    "rows[-3,].right,rows[-3,].left,rows[-3,].right",
  );
  expect(JSON.parse(output)).toEqual({
    rows: [{ left: 1, right: 2 }, {}, { left: 4 }],
  });
});

it("keeps whole fields and own prototype names in sorted multi-field rows", async () => {
  const rows = freezeRecursively<unknown[]>([
    { name: "a", ["__proto__"]: { id: 1, extra: true }, skip: 2 },
    { name: "b", constructor: null },
  ]);
  const fields = ["name", "__proto__.id", "constructor", "__proto__", "name"];
  for (const order of [fields, fields.toReversed()]) {
    const filter = order.map((field) => `rows[].${field}`).join(",");
    expect(await runFilteredCli({ rows }, "json", filter)).toBe(
      '{"rows":[{"__proto__":{"id":1,"extra":true},"name":"a"},{"constructor":null,"name":"b"}]}\n',
    );
  }
});

it("expires whole-row and field selections at shared boundaries and skips gaps", async () => {
  const rows = Array.from({ length: 8 }, (_, id) => ({
    id,
    name: String(id),
    extra: true,
  }));
  const selectors = [
    "rows[0,3].id",
    "rows[1,2]",
    "rows[2,4].name",
    "rows[3].id",
    "rows[5,5]",
    "rows[-2,].id",
  ];
  for (const order of [selectors, selectors.toReversed()]) {
    const output = await runFilteredCli({ rows }, "json", order.join(","));
    expect(JSON.parse(output)).toEqual({
      rows: [
        { id: 0 },
        rows[1],
        { id: 2, name: "2" },
        { id: 3, name: "3" },
        { id: 6 },
        { id: 7 },
      ],
    });
  }
});

it.each([
  "values[0,1][0,1].value,values[0,1].1.value",
  "values[0,1].1.value,values[0,1][0,1].value",
])("unions a nested slice with a numeric cell path: %s", async (filter) => {
  const values = [[{ value: "left", type: "text" }, { value: "right" }, {}]];
  expect(JSON.parse(await runFilteredCli({ values }, "json", filter))).toEqual({
    values: [[{ value: "left" }, { value: "right" }]],
  });
});

it("reports conflicting nested properties in selector order even when their slices start later", async () => {
  const rows = [{}, Object.assign([1], { label: "one" })];
  const { output } = captureResultOutput([
    "--json",
    "--filter-output",
    "rows[1,2].label,rows[0,2].length,rows[1,2][0]",
  ]);
  await output?.write({ rows }, { command: "rows", duration: "0ms" });
  expect(output?.error).toMatchObject({
    code: "invalid_request",
    message: expect.stringContaining('non-index property "label"'),
  });
});

it("projects consecutive slices through nested root arrays and merges cell fields", async () => {
  const value = freezeRecursively([
    [
      { left: 1, right: 2 },
      { left: 3, right: 4 },
    ],
    [{ left: 5, right: 6 }],
  ]);
  const output = await runFilteredCli(
    value,
    "json",
    "[0,2][0,1].left,[0,1][0,2].right",
  );
  expect(JSON.parse(output)).toEqual([
    [{ left: 1, right: 2 }, { right: 4 }],
    [{ left: 5 }],
  ]);
});

it.each([
  ["rows[0,2][-2,-1]", { rows: [[1], [3]] }],
  ["rows[0,2][1,1]", { rows: [[], []] }],
  ["rows[0,2][,1]", { rows: [[1], [3]] }],
] as const)("retains parsed slice bounds for %s", async (filter, expected) => {
  const output = await runFilteredCli(
    {
      rows: [
        [1, 2],
        [3, 4],
      ],
    },
    "json",
    filter,
  );
  expect(JSON.parse(output)).toEqual(expected);
});

it.each(["json", "jsonl", "yaml", "toon", "md"] as const)(
  "unions overlapping sibling slices independent of path order in %s",
  async (format) => {
    const expected = [
      {
        rows: [
          { left: "l0" },
          { left: "l1", right: "r1" },
          { left: "l2", right: "r2" },
          { right: "r3" },
        ],
      },
    ];
    const outputs = await Promise.all(
      overlappingPaths.map((filter) =>
        runFilteredCli(projectionSource, format, filter),
      ),
    );
    expect(outputs[0]).toBe(outputs[1]);
    if (format === "json") expect(JSON.parse(outputs[0]!)).toEqual(expected);
    else if (format === "jsonl")
      expect(parseJsonLines(outputs[0]!)).toEqual(expected);
    else expect(outputs[0]).toBe(renderCliDocument(expected, format, false));
    expect(projectionSource[0]?.rows[0]?.retained).toEqual([0, 10]);
  },
);

const parentAndChildPaths = [
  "rows[0,2],rows[1,3].right",
  "rows[1,3].right,rows[0,2]",
] as const;

it.each(["json", "jsonl", "yaml", "toon", "md"] as const)(
  "preserves missing selected array values in %s",
  async (format) => {
    const value = freezeRecursively([{ selected: 1 }, {}, { selected: null }]);
    const selected = [1, undefined, null];
    const output = await runFilteredCli(value, format, "selected");
    if (format === "json") expect(JSON.parse(output)).toEqual([1, null, null]);
    else if (format === "jsonl")
      expect(parseJsonLines(output)).toEqual([1, null, null]);
    else if (format === "md") expect(output).toBe("\\[1,null,null\\]\n");
    else expect(output).toBe(renderCliDocument(selected, format, false));
    expect(value).toEqual([{ selected: 1 }, {}, { selected: null }]);
  },
);

it.each(["json", "jsonl", "yaml", "toon", "md"] as const)(
  "lets whole-parent selection dominate child paths without mutating source in %s",
  async (format) => {
    const expected = [
      {
        rows: [
          projectionSource[0]!.rows[0],
          projectionSource[0]!.rows[1],
          { right: "r2" },
        ],
      },
    ];
    const before = structuredClone(projectionSource);
    const outputs = await Promise.all(
      parentAndChildPaths.map((filter) =>
        runFilteredCli(projectionSource, format, filter),
      ),
    );
    expect(outputs[0]).toBe(outputs[1]);
    if (format === "json") expect(JSON.parse(outputs[0]!)).toEqual(expected);
    else if (format === "jsonl")
      expect(parseJsonLines(outputs[0]!)).toEqual(expected);
    else expect(outputs[0]).toBe(renderCliDocument(expected, format, false));
    expect(projectionSource).toEqual(before);
  },
);

it.each(["[0,1].left,right", "right,[0,1].left"])(
  "preserves root implicit keys with slices for %s",
  async (filter) => {
    expect(
      JSON.parse(
        await runFilteredCli(
          [
            { left: 1, right: 2 },
            { left: 3, right: 4 },
          ],
          "json",
          filter,
        ),
      ),
    ).toEqual([{ left: 1, right: 2 }, { right: 4 }]);
  },
);

it("keeps root numeric keys as per-item keys when mixed with slices", async () => {
  expect(
    JSON.parse(
      await runFilteredCli(
        [{ left: 1, "1": { right: 2 } }, { "1": { right: 4 } }],
        "json",
        "[0,1].left,1.right",
      ),
    ),
  ).toEqual([{ left: 1, "1": { right: 2 } }, { "1": { right: 4 } }]);
});

it.each([
  ["rows[0,1].left,rows.1.right", { rows: [{ left: 1 }, { right: 4 }] }],
  ["rows.1.right,rows[0,1].left", { rows: [{ left: 1 }, { right: 4 }] }],
  ["rows.1.right", { rows: { "1": { right: 4 } } }],
  ["rows[0,1].left,rows.99.right", { rows: [{ left: 1 }] }],
  ["rows[0,1].left,rows.0.right", { rows: [{ left: 1, right: 2 }] }],
] as const)(
  "preserves sibling and key-only projections for %s",
  async (filter, expected) => {
    expect(
      JSON.parse(
        await runFilteredCli(
          {
            rows: [
              { left: 1, right: 2 },
              { left: 3, right: 4 },
            ],
          },
          "json",
          filter,
        ),
      ),
    ).toEqual(expected);
  },
);

it("retains sparse slice positions while ignoring an absent explicit index", async () => {
  const rows = new Array(3);
  rows[2] = { value: 3 };
  expect(
    JSON.parse(await runFilteredCli({ rows }, "json", "rows[1,]")),
  ).toEqual({
    rows: [null, { value: 3 }],
  });
  expect(
    JSON.parse(
      await runFilteredCli(
        { rows },
        "json",
        "rows[0,1],rows.1.value,rows.2.value",
      ),
    ),
  ).toEqual({ rows: [null, { value: 3 }] });
});

it.each(["json", "jsonl", "yaml", "toon", "md"] as const)(
  "refuses incompatible array properties in %s",
  async (format) => {
    const args = [
      "--format",
      format,
      "--filter-output",
      "rows[0,1],rows.length",
    ];
    const { output, text: capturedText } = captureResultOutput(args);
    await output?.write({ rows: [1, 2] }, { command: "rows", duration: "0ms" });
    expect(output?.error).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("non-index property"),
    });
    expect(capturedText()).toContain("invalid_request");
  },
);

it.each(["[0,1][0,1].left,right", "right,[0,1][0,1].left"])(
  "merges recursively implicit root fields for %s",
  async (filter) => {
    const value = freezeRecursively([
      [{ left: 1, right: 2 }, { right: 4 }],
      [[{ right: 6 }]],
      [],
      [{ left: 7 }],
    ]);
    expect(JSON.parse(await runFilteredCli(value, "json", filter))).toEqual([
      [{ left: 1, right: 2 }, { right: 4 }],
      [[{ right: 6 }]],
    ]);
  },
);

it.each(["id,[1,4].name", "[1,4].name,id"])(
  "keeps gaps and nested runs when merging implicit fields for %s",
  async (filter) => {
    const rows = freezeRecursively([
      { id: 1 },
      { id: 2, name: "two" },
      { name: "three" },
      { id: 4, name: "four" },
      { id: 5 },
      { name: "skip" },
      [{ id: 6 }, { id: 7 }, {}, { id: 8 }],
      { id: 9 },
    ]);
    expect(JSON.parse(await runFilteredCli(rows, "json", filter))).toEqual([
      { id: 1 },
      { id: 2, name: "two" },
      { name: "three" },
      { id: 4, name: "four" },
      { id: 5 },
      [{ id: 6 }, { id: 7 }, { id: 8 }],
      { id: 9 },
    ]);
  },
);
