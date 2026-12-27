import { expect, it } from "vitest";
import type { SqliteDatabase } from "../sqlite/sqliteDatabase.js";
import { projectAnalysisView } from "./analysisView.js";
import { sqliteDatabaseSummaryViewResultSchema } from "./summarySchemas/sqliteDatabaseSummarySchema.js";

const report = {
  artifact: {
    path: "/artifacts/sample.db",
    sha256: "a".repeat(64),
    bytes: 4096,
  },
  wal: null,
  engine: { name: "SQLite", version: "3.53.0" },
  database_encoding: "UTF-8",
  worker_timeout_ms: 30_000,
  schema: {
    scope: "selected_table",
    completeness: "complete",
    tables: [],
    indexes: [
      {
        name: "sample_idx",
        table: "sample",
        root_page: 3,
      },
    ],
    views: [],
    triggers: [],
  },
  rows: {
    table: "sample",
    columns: ["sample_id"],
    values: [[{ type: "integer", value: "91" }]],
    row_limit: 1,
    returned_rows: 1,
    row_offset: 8,
    truncated: true,
    order: "rowid",
    next_row_offset: 9,
  },
  limitations: ["Producer limitation"],
} satisfies SqliteDatabase;

const project = (normalizedResult: unknown) =>
  projectAnalysisView(
    {
      predicateType: "rea.analysis",
      evidenceId: `ev_${"b".repeat(64)}`,
      operation: "inspect_sqlite_database",
      normalizedResult,
      limitations: ["Parent limitation"],
    },
    { kind: "summary" },
  );

it.each([
  [report.rows, { returned_rows: 1, next_row_offset: 9 }],
  [
    { ...report.rows, order: "unspecified", next_row_offset: null },
    { returned_rows: 1, next_row_offset: null },
  ],
  [null, null],
])(
  "preserves the reported SQLite row window in its summary",
  (rows, expected) => {
    const result = project({ ...report, rows });
    if (!result.ok) throw result.error;
    const projected = sqliteDatabaseSummaryViewResultSchema.parse(result.value);
    if (expected === null) expect(projected.summary.rows).toBeNull();
    else expect(projected.summary.rows).toMatchObject(expected);
    expect(projected.summary).toMatchObject({
      index_count: 1,
      limitation_count: 1,
    });
    expect(projected.limitations).toEqual([
      "Parent limitation",
      "Producer limitation",
    ]);
  },
);

it.each([
  ["reported count", { returned_rows: 0 }, []],
  [
    "row limit",
    {
      returned_rows: 2,
      values: [...report.rows.values, ...report.rows.values],
      next_row_offset: 10,
    },
    [],
  ],
  ["row width", { values: [[]] }, []],
  ["row continuation", { next_row_offset: 10 }, []],
  ["unordered continuation", { order: "unspecified" }, []],
  [
    "cell shape",
    { values: [[{ type: "integer", value: "01" }]] },
    ["values", 0, 0, "value"],
  ],
] as const)(
  "refuses an invalid SQLite %s at its original path",
  (_, changes, path) => {
    expect(
      project({ ...report, rows: { ...report.rows, ...changes } }),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["source", "normalized_result", "rows", ...path],
          }),
        ]),
      },
    });
  },
);

it("reports malformed SQLite index terms even when the index header is invalid", () => {
  const indexes = [{ ...report.schema.indexes[0], root_page: -1, terms: null }];
  expect(
    project({ ...report, schema: { ...report.schema, indexes } }),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: [
            "source",
            "normalized_result",
            "schema",
            "indexes",
            0,
            "root_page",
          ],
        }),
        expect.objectContaining({
          path: [
            "source",
            "normalized_result",
            "schema",
            "indexes",
            0,
            "terms",
          ],
        }),
      ]),
    },
  });
});

it("retains unrelated SQLite validation errors when the catalog is malformed", () => {
  expect(
    project({
      ...report,
      schema: null,
      rows: { ...report.rows, values: null },
      limitations: [0],
    }),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: expect.arrayContaining(
        [["schema"], ["rows", "values"], ["limitations", 0]].map((path) =>
          expect.objectContaining({
            path: ["source", "normalized_result", ...path],
          }),
        ),
      ),
    },
  });
});

it("reports a missing SQLite row window once", () => {
  const { rows: _rows, ...missingRows } = report;
  expect(project(missingRows)).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({
          path: ["source", "normalized_result", "rows"],
        }),
      ],
    },
  });
});
