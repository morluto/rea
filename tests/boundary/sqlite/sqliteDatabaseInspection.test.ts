import { writeDatabaseFixture } from "../../fixtures/sqlite/writeDatabase.js";
import { DatabaseSync } from "node:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it as nativeTest, onTestFinished, vi } from "vitest";
import {
  createSqliteApplicationCollationFixture,
  createSqliteLongNameFixture,
  SQLITE_NATIVE_LIMITS_AVAILABLE,
} from "../../fixtures/sqlite/database.js";
import { inspectSqliteDatabaseSnapshot } from "../../../src/sqlite/SqliteDatabaseInspection.js";
import { SqliteInspectionFailure } from "../../../src/sqlite/SqliteDatabaseLimits.js";
import { jsonByteLength } from "../../../src/domain/jsonSerialization.js";
import type { SqliteValue } from "../../../src/domain/sqlite/sqliteDatabase.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const it = nativeTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE);

const createDatabase = async (sql: string): Promise<string> => {
  const workspace = await createTestWorkspace("rea-sqlite-expansion-");
  onTestFinished(() => removeTestWorkspace(workspace.root));
  const path = workspace.path("private.db");
  writeDatabaseFixture(path, sql);
  return path;
};

const inspectFixture = (
  path: string,
  options: Omit<
    Parameters<typeof inspectSqliteDatabaseSnapshot>[1],
    "path"
  > = {},
) => inspectSqliteDatabaseSnapshot(path, { path, ...options });

const rowValues = (row: readonly SqliteValue[]) =>
  row.map((cell) => ("value" in cell ? cell.value : cell.type));

it("preserves negative-zero REAL values through JSON separately from positive and integer zero", async () => {
  const path = await createDatabase(`
    CREATE TABLE numbers(value);
    INSERT INTO numbers VALUES (-0.0), (0.0), (0), (5e-324), (-5e-324);
  `);
  const result = inspectFixture(path, { table: "numbers" });
  expect(JSON.parse(JSON.stringify(result.rows))).toMatchObject({
    values: [
      [{ type: "real", value: "-0" }],
      [{ type: "real", value: 0 }],
      [{ type: "integer", value: "0" }],
      [{ type: "real", value: Number.MIN_VALUE }],
      [{ type: "real", value: -Number.MIN_VALUE }],
    ],
  });
});

it.each(["table", "view"] as const)(
  "inspects columns when a %s shadows the table-valued PRAGMA name",
  async (kind) => {
    const path = await createDatabase(`
      CREATE TABLE "selected "" table" ("0" TEXT, "" INTEGER);
      INSERT INTO "selected "" table" VALUES ('retained', 7);
      ${kind === "table" ? "CREATE TABLE pragma_table_xinfo(value TEXT)" : "CREATE VIEW pragma_table_xinfo AS SELECT 1"};
    `);
    const result = inspectFixture(path, { table: 'selected " table' });
    expect(result.schema.tables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'selected " table',
          columns: [
            expect.objectContaining({ name: "0", declared_type: "TEXT" }),
            expect.objectContaining({ name: "", declared_type: "INTEGER" }),
          ],
        }),
      ]),
    );
    expect(result.rows).toMatchObject({
      columns: ["0", ""],
      values: [
        [
          { type: "text", value: "retained" },
          { type: "integer", value: "7" },
        ],
      ],
    });
  },
);

it.each([6, 9])(
  "preserves a %i MiB schema statement without expanding its native record",
  async (mebibytes) => {
    const trigger = `CREATE TRIGGER large_definition AFTER INSERT ON records BEGIN /*${"x".repeat(mebibytes * 1024 * 1024)}*/ SELECT 1; END`;
    const path = await createDatabase(`
      CREATE TABLE records(value TEXT);
      ${trigger};
    `);
    const result = inspectFixture(path, { schema_scope: "database" });
    expect(result.schema.triggers).toEqual([
      { name: "large_definition", table: "records", sql: trigger },
    ]);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
      16 * 1024 * 1024,
    );
  },
);

it("inspects a large schema identifier without expanding a native sort record", async () => {
  const name = "x".repeat(4 * 1024 * 1024);
  const sql = `CREATE TABLE "${name}" (value TEXT)`;
  const path = await createDatabase(sql);
  const result = inspectFixture(path, { schema_scope: "database" });
  expect(result.schema.tables).toMatchObject([
    { name, sql, columns: [{ name: "value", declared_type: "TEXT" }] },
  ]);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
    16 * 1024 * 1024,
  );
});

it("accounts for JSON escape expansion of a stored declaration in the reply limit", async () => {
  const path = await createDatabase(`
    CREATE TABLE records(value TEXT);
    CREATE TRIGGER expanded AFTER INSERT ON records BEGIN /*${"\u0001".repeat(3 * 1024 * 1024)}*/ SELECT 1; END;
  `);
  expect(() => inspectFixture(path, { schema_scope: "database" })).toThrowError(
    expect.objectContaining({ reason: "output-limit" }),
  );
  const inventory = inspectFixture(path);
  expect(inventory.schema.triggers).toEqual([
    { name: "expanded", table: "records" },
  ]);
});

it.each(["UTF-8", "UTF-16le", "UTF-16be"])(
  "attributes indexes and triggers declared with another ASCII case to stored %s names",
  async (encoding) => {
    const path = await createDatabase(`
      PRAGMA encoding='${encoding}';
      CREATE TABLE Users(id INTEGER PRIMARY KEY, email TEXT);
      CREATE INDEX users_email ON users(email);
      CREATE TRIGGER audit_insert AFTER INSERT ON users BEGIN SELECT 1; END;
      CREATE TRIGGER audit_delete AFTER DELETE ON USERS BEGIN SELECT 1; END;
      CREATE VIEW recent AS SELECT 1;
      CREATE TRIGGER recent_insert INSTEAD OF INSERT ON Recent BEGIN SELECT 1; END;
      CREATE TABLE "Case_É"(value TEXT);
      CREATE TABLE "Case_é"(value TEXT);
      CREATE INDEX "Upper_Index" ON "Case_É"(value);
      CREATE INDEX "Lower_Index" ON "Case_é"(value);
    `);
    const editor = new DatabaseSync(path, { defensive: false });
    try {
      editor.exec(`
        PRAGMA writable_schema = ON;
        UPDATE sqlite_schema
        SET tbl_name = CASE name
          WHEN 'users_email' THEN 'users'
          WHEN 'Upper_Index' THEN 'case_É'
          WHEN 'Lower_Index' THEN 'case_é'
        END
        WHERE type = 'index'
          AND name IN ('users_email', 'Upper_Index', 'Lower_Index');
        PRAGMA writable_schema = OFF;
      `);
    } finally {
      editor.close();
    }
    const selected = inspectFixture(path, { table: "Users" });
    expect(selected.database_encoding).toBe(encoding);
    expect(selected.schema).toMatchObject({
      scope: "selected_table",
      completeness: "complete",
      tables: [{ name: "Users" }],
      indexes: [{ name: "users_email", table: "Users" }],
      views: [],
    });
    expect(
      selected.schema.triggers.map(({ name, table }) => ({ name, table })),
    ).toEqual([
      { name: "audit_insert", table: "Users" },
      { name: "audit_delete", table: "Users" },
    ]);
    for (const schema_scope of ["inventory", "database"] as const) {
      const result = inspectFixture(path, { schema_scope });
      expect(
        result.schema.indexes.map(({ name, table }) => ({ name, table })),
      ).toEqual([
        { name: "users_email", table: "Users" },
        { name: "Upper_Index", table: "Case_É" },
        { name: "Lower_Index", table: "Case_é" },
      ]);
      expect(
        result.schema.triggers.map(({ name, table }) => ({ name, table })),
      ).toEqual([
        { name: "audit_insert", table: "Users" },
        { name: "audit_delete", table: "Users" },
        { name: "recent_insert", table: "recent" },
      ]);
    }
    expect(() => inspectFixture(path, { table: "users" })).toThrowError(
      expect.objectContaining({
        reason: "selection",
        message:
          "Selected ordinary table does not exist with that exact name: users",
      }),
    );
  },
);

it.each([
  {
    selection: "a differently cased table",
    schema: "CREATE TABLE Users(id INTEGER PRIMARY KEY)",
    trigger: "AFTER INSERT ON Users",
    table: "users",
  },
  {
    selection: "an exact view",
    schema: "CREATE VIEW Recent AS SELECT 1 AS id",
    trigger: "INSTEAD OF INSERT ON recent",
    table: "Recent",
  },
])(
  "refuses $selection before expanding declarations under another spelling",
  async ({ schema, trigger, table }) => {
    const path = await createDatabase(`
      ${schema};
      CREATE TRIGGER expanded ${trigger} BEGIN /*${"\u0001".repeat(3 * 1024 * 1024)}*/ SELECT 1; END;
    `);
    expect(() => inspectFixture(path, { table })).toThrowError(
      expect.objectContaining({
        reason: "selection",
        message: `Selected ordinary table does not exist with that exact name: ${table}`,
      }),
    );
  },
);

it.each(["UTF-8", "UTF-16le", "UTF-16be"])(
  "preserves exact %s schema text when decoding native bytes",
  async (encoding) => {
    const sql = 'CREATE TABLE "\uFEFFé𝄞" ("列" TEXT DEFAULT \'\uFEFFvalue\')';
    const path = await createDatabase(`PRAGMA encoding='${encoding}'; ${sql}`);
    const result = inspectFixture(path, { schema_scope: "database" });
    expect(result.schema.tables).toMatchObject([
      {
        name: "\uFEFFé𝄞",
        sql,
        columns: [{ name: "列", default_sql: "'\uFEFFvalue'" }],
      },
    ]);
  },
);

it.each(["UTF-16le", "UTF-16be"])(
  "keeps %s names apart when their characters share a low byte with ASCII letters",
  async (encoding) => {
    const path = await createDatabase(`
      PRAGMA encoding = '${encoding}';
      CREATE TABLE "\u0141_table"(id INTEGER);
      CREATE TABLE "\u0161_table"(id INTEGER);
      CREATE TRIGGER first_trigger AFTER INSERT ON "\u0141_TABLE" BEGIN SELECT 1; END;
      CREATE TRIGGER second_trigger AFTER INSERT ON "\u0161_TABLE" BEGIN SELECT 1; END;
    `);
    expect(inspectFixture(path).schema.triggers).toEqual([
      { name: "first_trigger", table: "\u0141_table" },
      { name: "second_trigger", table: "\u0161_table" },
    ]);
  },
);

it("reads a table whose U+FFFD name matches the replacement text of malformed bytes", async () => {
  const path = await createDatabase(`
    CREATE TABLE "col"(id INTEGER PRIMARY KEY, value TEXT) WITHOUT ROWID, STRICT;
    INSERT INTO "col" VALUES(1, 'unrelated');
    CREATE TABLE "\ufffdol"(value TEXT);
    INSERT INTO "\ufffdol" VALUES('selected');
  `);
  const bytes = await readFile(path);
  let changed = 0;
  for (
    let at = bytes.indexOf("col");
    at !== -1;
    at = bytes.indexOf("col", at + 1)
  ) {
    bytes[at] = 0xff;
    changed += 1;
  }
  expect(changed).toBeGreaterThanOrEqual(2);
  await writeFile(path, bytes);
  const result = inspectFixture(path, { table: "\ufffdol", row_limit: 1 });
  expect(result.schema.tables).toMatchObject([
    {
      name: "\ufffdol",
      without_rowid: false,
      strict: false,
      column_count: 1,
      columns_completeness: "complete",
    },
  ]);
  expect(result.rows?.values).toMatchObject([
    [{ type: "text", value: "selected" }],
  ]);
});

it("counts schema names once when enforcing the complete reply budget", async () => {
  const names = Array.from(
    { length: 48 },
    (_, index) => `${index}_${"x".repeat(128 * 1024)}`,
  );
  const path = await createDatabase(
    names.map((name) => `CREATE TABLE "${name}" (value TEXT);`).join("\n"),
  );
  const result = inspectFixture(path, { schema_scope: "database" });
  expect(result.schema.tables).toHaveLength(names.length);
  expect(result.schema.tables.map((table) => table.name)).toEqual(
    expect.arrayContaining(names),
  );
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
    16 * 1024 * 1024,
  );
});

it.each(["UTF-16le", "UTF-16be"] as const)(
  "budgets %s catalog names by returned JSON rather than internal hex identity",
  async (encoding) => {
    const workspace = await createTestWorkspace("rea-sqlite-catalog-names-");
    onTestFinished(() => removeTestWorkspace(workspace.root));
    const { path, names } = createSqliteLongNameFixture(
      workspace.root,
      encoding,
    );
    for (const schema_scope of ["inventory", "database"] as const) {
      const inspection = inspectFixture(path, { schema_scope });
      expect(inspection.database_encoding).toBe(encoding);
      expect(inspection.schema).toMatchObject({
        scope: schema_scope,
        completeness: "complete",
      });
      expect(inspection.schema.tables).toHaveLength(names.length);
      expect(inspection.schema.tables.map((table) => table.name)).toEqual(
        expect.arrayContaining(names),
      );
      for (const table of inspection.schema.tables) {
        expect(table.columns_completeness).toBe(
          schema_scope === "inventory" ? "not_requested" : "complete",
        );
        if (schema_scope === "database") {
          expect(table.sql).toBe(`CREATE TABLE "${table.name}"(value TEXT)`);
          expect(table.columns).toMatchObject([
            { name: "value", declared_type: "TEXT" },
          ]);
        } else {
          expect(table.sql).toBeUndefined();
          expect(table.columns).toEqual([]);
        }
      }
      expect(jsonByteLength({ ok: true, inspection })).toBeLessThan(
        16 * 1024 * 1024,
      );
    }
  },
);

it("keeps unrelated catalog names outside the selected-table reply budget", async () => {
  const path = await createDatabase(
    "CREATE TABLE selected(value TEXT); INSERT INTO selected VALUES ('retained');",
  );
  const producer = new DatabaseSync(path);
  try {
    producer.exec("BEGIN");
    for (let index = 0; index < 60; index++) {
      const name = `unrelated_${index}_${"x".repeat(300 * 1024)}`;
      producer.exec(`CREATE TABLE "${name}" (value TEXT)`);
    }
    producer.exec("COMMIT");
  } finally {
    producer.close();
  }
  const selected = inspectFixture(path, { table: "selected" });
  expect(selected.schema).toMatchObject({
    scope: "selected_table",
    completeness: "complete",
    tables: [{ name: "selected" }],
    indexes: [],
    views: [],
    triggers: [],
  });
  expect(selected.schema.tables).toHaveLength(1);
  expect(selected.rows).toMatchObject({
    returned_rows: 1,
    values: [[{ type: "text", value: "retained" }]],
  });
  expect(() => inspectFixture(path, { table: "absent" })).toThrowError(
    expect.objectContaining({
      reason: "selection",
      message: expect.stringMatching(/ordinary table.*exact name.*absent/i),
    }),
  );
  for (const schema_scope of ["inventory", "database"] as const)
    expect(() => inspectFixture(path, { schema_scope })).toThrowError(
      expect.objectContaining({ reason: "output-limit" }),
    );
});

it.each(
  (["inventory", "selected_table", "database"] as const).flatMap(
    (schema_scope) =>
      ["sqlite_schema", "sqlite_master"].map((table) => ({
        schema_scope,
        table,
      })),
  ),
)(
  "reads $table rows in $schema_scope scope",
  async ({ schema_scope, table }) => {
    const path = await createDatabase(
      "CREATE TABLE records(id INTEGER); INSERT INTO records VALUES (1);",
    );
    const result = inspectFixture(path, {
      table,
      columns: ["name", "type"],
      schema_scope,
    });

    expect(result.rows).toMatchObject({
      table,
      columns: ["name", "type"],
      order: "rowid",
      values: [
        [
          { type: "text", value: "records" },
          { type: "text", value: "table" },
        ],
      ],
    });
    expect(result.schema.tables).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: table })]),
    );
  },
);

it.each(["sqlite_temp_schema", "sqlite_temp_master", "SQLITE_MASTER"] as const)(
  "still refuses the spelling %s that does not resolve in this schema",
  async (table) => {
    const path = await createDatabase("CREATE TABLE records(id INTEGER);");
    expect(() => inspectFixture(path, { table })).toThrowError(
      expect.objectContaining({
        message: expect.stringContaining("does not exist with that exact name"),
      }),
    );
  },
);

it("rejects malformed schema bytes instead of returning replacement text", async () => {
  const path = await createDatabase(
    "CREATE TABLE records(value TEXT /*schema-marker*/)",
  );
  const bytes = await readFile(path);
  const marker = bytes.indexOf(Buffer.from("schema-marker"));
  if (marker < 0) throw new Error("Schema marker missing");
  bytes[marker] = 0xff;
  await writeFile(path, bytes);
  expect(() => inspectFixture(path, { schema_scope: "database" })).toThrow(
    /schema sql contains malformed UTF-8 text/,
  );
});

it("refuses possible shadow tables when their virtual module is unavailable", async () => {
  const path = await createDatabase(`
    CREATE VIRTUAL TABLE "SeArCh_É" USING fts5(body);
    INSERT INTO "SeArCh_É" VALUES ('retained');
    CREATE TABLE "search_É_manual" (value TEXT);
    CREATE TABLE "search_é_manual" (value TEXT);
    INSERT INTO "search_é_manual" VALUES ('distinct Unicode name');
    CREATE TABLE "SeArCh_Élite" (value TEXT);
  `);
  const bytes = await readFile(path);
  const declaration = bytes.indexOf(Buffer.from("USING fts5"));
  if (declaration < 0) throw new Error("Virtual declaration missing");
  bytes.write("zzzz", declaration + Buffer.byteLength("USING "), "utf8");
  await writeFile(path, bytes);

  for (const table of ["SeArCh_É_data", "search_É_manual"])
    expect(() => inspectFixture(path, { table })).toThrow(
      /cannot determine.*shadow table/i,
    );
  const result = inspectFixture(path, {
    table: "search_é_manual",
    schema_scope: "database",
  });
  expect(result.schema.tables).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "SeArCh_É", kind: "virtual" }),
      expect.objectContaining({ name: "SeArCh_É_data", kind: "unknown" }),
      expect.objectContaining({ name: "search_É_manual", kind: "unknown" }),
      expect.objectContaining({ name: "search_é_manual", kind: "table" }),
      expect.objectContaining({ name: "SeArCh_Élite", kind: "table" }),
    ]),
  );
  expect(result.rows).toMatchObject({
    values: [[{ type: "text", value: "distinct Unicode name" }]],
  });
  expect(result.limitations.join("\n")).toMatch(/shadow table/i);
});

it("rejects an oversized generated cell through SQLite's native value limit", async () => {
  const path = await createDatabase(`
    CREATE TABLE records (
      id INTEGER,
      payload BLOB GENERATED ALWAYS AS (zeroblob(72 * 1024 * 1024)) VIRTUAL
    );
    INSERT INTO records(id) VALUES (1);
  `);
  try {
    inspectFixture(path, { table: "records", row_limit: 1 });
    throw new Error("An oversized generated cell must not be projected");
  } catch (cause: unknown) {
    expect(cause).toMatchObject({
      code: "ERR_SQLITE_ERROR",
      errcode: 18,
    });
  }
});

it("reports additional rows without expanding an unselected generated cell", async () => {
  const path = await createDatabase(`
    CREATE TABLE records (
      id INTEGER,
      payload BLOB GENERATED ALWAYS AS (
        CASE WHEN id = 2 THEN zeroblob(72 * 1024 * 1024) ELSE X'01' END
      ) VIRTUAL
    );
    INSERT INTO records(id) VALUES (1), (2);
  `);
  const result = inspectFixture(path, { table: "records", row_limit: 1 });
  expect(result.rows).toMatchObject({
    columns: ["id", "payload"],
    values: [
      [
        { type: "integer", value: "1" },
        { type: "blob", hex: "01" },
      ],
    ],
    returned_rows: 1,
    truncated: true,
  });
});

it.each(["UTF-16le", "UTF-16be"])(
  "returns large %s blob and text cells when each page fits the reply budget",
  async (encoding) => {
    const count = 5 * 1024 * 1024;
    const path = await createDatabase(`
      PRAGMA encoding='${encoding}';
      CREATE TABLE records(payload);
      INSERT INTO records VALUES (zeroblob(${String(count)})),
        (replace(hex(zeroblob(${String(count / 2)})), '00', 'a'));
    `);
    const read = (row_offset: number) =>
      inspectFixture(path, { table: "records", row_limit: 1, row_offset }).rows
        ?.values[0]?.[0];
    const blob = read(0);
    if (blob?.type !== "blob") throw new Error("Expected a BLOB cell");
    expect(blob.hex.length).toBe(count * 2);
    expect(/^0+$/u.test(blob.hex)).toBe(true);
    const text = read(1);
    if (text?.type !== "text") throw new Error("Expected a TEXT cell");
    expect(text.value === "a".repeat(count / 2)).toBe(true);
    expect(
      text.bytes_hex ===
        (encoding === "UTF-16le" ? "6100" : "0061").repeat(count / 2),
    ).toBe(true);
  },
);

it.each([
  { sampleBytes: 1024, count: 2048 },
  { sampleBytes: 1024 * 1024, count: 2 },
])(
  "counts JSON escapes across $count selected rows with $sampleBytes text bytes each",
  async ({ sampleBytes, count }) => {
    const path = await createDatabase(`
      CREATE TABLE records(payload TEXT);
      WITH RECURSIVE
        entries(id) AS (
          VALUES(1) UNION ALL SELECT id + 1 FROM entries WHERE id < ${String(count)}
        ),
        sample(value) AS (
          SELECT replace(hex(zeroblob(${String(sampleBytes)})), '00', char(1))
        )
      INSERT INTO records SELECT value FROM entries CROSS JOIN sample;
    `);
    const selected = { table: "records" };
    const single = inspectFixture(path, { ...selected, row_limit: 1 }).rows;
    expect(single).toMatchObject({ returned_rows: 1, truncated: true });
    const cell = single?.values[0]?.[0];
    if (cell?.type !== "text")
      throw new Error("Expected the escaped text cell");
    expect(cell.value.length).toBe(sampleBytes);
    expect(cell.value.charCodeAt(0)).toBe(1);
    expect(() =>
      inspectFixture(path, { ...selected, row_limit: count }),
    ).toThrowError(expect.objectContaining({ reason: "output-limit" }));
  },
);

it("rejects the combined representation of individually small generated cells", async () => {
  const columns = Array.from(
    { length: 6 },
    (_, index) =>
      `payload_${String(index)} BLOB GENERATED ALWAYS AS (zeroblob(2 * 1024 * 1024)) VIRTUAL`,
  );
  const path = await createDatabase(`
    CREATE TABLE records (id INTEGER, ${columns.join(", ")});
    INSERT INTO records(id) VALUES (1);
  `);
  try {
    inspectFixture(path, { table: "records", row_limit: 1 });
    throw new Error(
      "Aggregate row expansion must be rejected before projection",
    );
  } catch (cause: unknown) {
    expect(cause).toBeInstanceOf(SqliteInspectionFailure);
    expect(cause).toMatchObject({ reason: "output-limit" });
  }
});

it("attributes compile and row evaluation errors to each failing generated column", async () => {
  const workspace = await createTestWorkspace("rea-sqlite-evaluation-");
  onTestFinished(() => removeTestWorkspace(workspace.root));
  const path = workspace.path("private.db");
  const producer = new DatabaseSync(path, { defensive: false });
  try {
    producer.function("application_digest", { deterministic: true }, (value) =>
      String(value),
    );
    producer.exec(`
      CREATE TABLE t(
        id INTEGER,
        payload TEXT,
        digest TEXT GENERATED ALWAYS AS (application_digest(payload)) VIRTUAL,
        stored_digest TEXT GENERATED ALWAYS AS (application_digest(payload)) STORED,
        field GENERATED ALWAYS AS (payload) VIRTUAL,
        upper_payload GENERATED ALWAYS AS (upper(payload)) VIRTUAL
      );
      INSERT INTO t(id, payload) VALUES (1, '{"k":1}'), (2, 'not json');
      PRAGMA writable_schema = ON;
      UPDATE sqlite_schema
        SET sql = replace(sql, 'field GENERATED ALWAYS AS (payload)', 'field GENERATED ALWAYS AS (json_extract(payload, ''$.k''))')
        WHERE name = 't';
      PRAGMA writable_schema = OFF;
    `);
  } finally {
    producer.close();
  }
  const failure = (input: { columns?: string[]; row_limit?: number }) => {
    try {
      inspectFixture(path, { table: "t", ...input });
    } catch (cause: unknown) {
      return cause;
    }
    throw new Error("Expected a generated-column evaluation failure");
  };
  const prefix = `SQLite cannot evaluate selected column(s) of table "t" on REA's read-only connection: `;
  expect(failure({})).toMatchObject({
    reason: "column-evaluation",
    message: `${prefix}"digest": unknown function: application_digest(); "field": malformed JSON`,
    readableColumns: ["id", "payload", "stored_digest", "upper_payload"],
  });
  expect(failure({ columns: ["field", "id", "field"] })).toMatchObject({
    message: `${prefix}"field": malformed JSON`,
    readableColumns: ["id"],
  });
  expect(failure({ columns: ["digest"] })).toMatchObject({
    message: `${prefix}"digest": unknown function: application_digest()`,
    readableColumns: ["id", "payload", "stored_digest"],
  });
  expect(
    inspectFixture(path, {
      table: "t",
      columns: ["field", "stored_digest", "upper_payload"],
      row_limit: 1,
    }).rows,
  ).toMatchObject({
    values: [
      [
        { type: "integer", value: "1" },
        { type: "text", value: '{"k":1}' },
        { type: "text", value: '{"K":1}' },
      ],
    ],
    truncated: true,
  });
});

const createApplicationDatabase = async (
  sql: string,
  edit?: (bytes: Buffer) => void,
): Promise<string> => {
  const workspace = await createTestWorkspace("rea-sqlite-evaluation-");
  onTestFinished(() => removeTestWorkspace(workspace.root));
  const path = workspace.path("private.db");
  const producer = new DatabaseSync(path);
  try {
    producer.function("application_digest", { deterministic: true }, (value) =>
      String(value),
    );
    producer.exec(sql);
  } finally {
    producer.close();
  }
  if (edit !== undefined) {
    const bytes = await readFile(path);
    edit(bytes);
    await writeFile(path, bytes);
  }
  return path;
};

it("never recommends a selected column whose own probe fails for another reason", async () => {
  const path = await createApplicationDatabase(`
    CREATE TABLE t(
      id INTEGER,
      digest TEXT GENERATED ALWAYS AS (application_digest(id)) VIRTUAL,
      payload BLOB GENERATED ALWAYS AS (zeroblob(72 * 1024 * 1024)) VIRTUAL
    );
    INSERT INTO t(id) VALUES (1);
  `);
  expect(() =>
    inspectFixture(path, { table: "t", columns: ["payload", "digest", "id"] }),
  ).toThrow(
    expect.objectContaining({
      reason: "column-evaluation",
      message: `SQLite cannot evaluate selected column(s) of table "t" on REA's read-only connection: "payload": string or blob too big; "digest": unknown function: application_digest()`,
      readableColumns: ["id"],
    }),
  );
});

it("recommends stored columns outside an inventory-scope selection without decoding malformed names", async () => {
  const path = await createApplicationDatabase(
    `
    CREATE TABLE t(
      id INTEGER,
      "col" TEXT,
      payload TEXT,
      digest TEXT GENERATED ALWAYS AS (application_digest(payload)) VIRTUAL
    );
    INSERT INTO t(id, "col", payload) VALUES (1, 'kept', 'value');
  `,
    (bytes) => {
      const marker = Buffer.from('"col"');
      const offset = bytes.indexOf(marker);
      if (offset < 0 || bytes.indexOf(marker, offset + 1) !== -1)
        throw new Error("Expected unique authored column marker");
      bytes[offset + 1] = 0xff;
    },
  );
  expect(() =>
    inspectFixture(path, {
      table: "t",
      schema_scope: "inventory",
      columns: ["digest"],
    }),
  ).toThrow(
    expect.objectContaining({
      reason: "column-evaluation",
      message: `SQLite cannot evaluate selected column(s) of table "t" on REA's read-only connection: "digest": unknown function: application_digest()`,
      readableColumns: ["id", "payload"],
    }),
  );
  expect(
    inspectFixture(path, {
      table: "t",
      schema_scope: "inventory",
      columns: ["id", "payload"],
    }).rows,
  ).toMatchObject({
    values: [
      [
        { type: "integer", value: "1" },
        { type: "text", value: "value" },
      ],
    ],
  });
});

it("samples above 1000 rows and safe integer limits within the byte budget", async () => {
  const path = await createDatabase(`CREATE TABLE items(value INTEGER);
    WITH RECURSIVE numbers(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM numbers WHERE value < 1002)
    INSERT INTO items SELECT value FROM numbers;`);
  for (const row_limit of [1001, Number.MAX_SAFE_INTEGER]) {
    const result = inspectFixture(path, { table: "items", row_limit });
    expect(result.rows).toMatchObject({
      row_limit,
      returned_rows: Math.min(row_limit, 1002),
      truncated: row_limit < 1002,
    });
  }
});

it("pages a rowid table in rowid order without repeating or dropping rows", async () => {
  const path = await createDatabase(`CREATE TABLE items(value TEXT);
    INSERT INTO items(value) VALUES ('a'), ('b'), ('c'), ('d'), ('e');`);
  const first = inspectFixture(path, { table: "items", row_limit: 2 });
  expect(first.rows).toMatchObject({
    order: "rowid",
    row_offset: 0,
    returned_rows: 2,
    truncated: true,
    next_row_offset: 2,
  });
  const second = inspectFixture(path, {
    table: "items",
    row_limit: 2,
    row_offset: first.rows?.next_row_offset ?? 0,
  });
  expect(second.rows).toMatchObject({
    order: "rowid",
    row_offset: 2,
    returned_rows: 2,
    truncated: true,
    next_row_offset: 4,
  });
  const last = inspectFixture(path, {
    table: "items",
    row_limit: 2,
    row_offset: second.rows?.next_row_offset ?? 0,
  });
  expect(last.rows).toMatchObject({
    row_offset: 4,
    returned_rows: 1,
    truncated: false,
    next_row_offset: null,
  });
  expect(
    [first, second, last].flatMap((page) =>
      (page.rows?.values ?? []).map(rowValues),
    ),
  ).toEqual([["a"], ["b"], ["c"], ["d"], ["e"]]);
});

it.each(["UTF-16le", "UTF-16be"] as const)(
  "orders a %s WITHOUT ROWID table by its decoded primary key",
  async (encoding) => {
    const path = await createDatabase(
      `PRAGMA encoding='${encoding}'; CREATE TABLE keyed(k INTEGER, label TEXT, PRIMARY KEY(k)) WITHOUT ROWID; INSERT INTO keyed VALUES (2, 'b'), (1, 'a');`,
    );
    const result = inspectFixture(path, { table: "keyed", row_limit: 20 });
    expect(result.rows).toMatchObject({ order: "primary_key" });
    expect(result.rows?.values.map(rowValues)).toEqual([
      ["1", "a"],
      ["2", "b"],
    ]);
  },
);

it("orders by a free rowid spelling when a virtual generated column shadows one", async () => {
  const path = await createDatabase(`
    CREATE TABLE generated(name TEXT, rowid TEXT GENERATED ALWAYS AS (name || '!') VIRTUAL);
    INSERT INTO generated(name) VALUES ('b'), ('a');`);
  const result = inspectFixture(path, {
    table: "generated",
    columns: ["name"],
    row_limit: 20,
  });
  expect(result.rows).toMatchObject({ order: "rowid" });
  expect(result.rows?.values.map(rowValues)).toEqual([["b"], ["a"]]);
});

it("does not decode an unselected malformed primary-key name on a rowid table", async () => {
  const path = await createApplicationDatabase(
    `CREATE TABLE wide("key" INTEGER PRIMARY KEY, label TEXT);
     INSERT INTO wide("key", label) VALUES (1, 'a'), (2, 'b');`,
    (bytes) => {
      const marker = Buffer.from('"key"');
      const offset = bytes.indexOf(marker);
      if (offset < 0 || bytes.indexOf(marker, offset + 1) !== -1)
        throw new Error("Expected unique authored key marker");
      bytes[offset + 1] = 0xff;
    },
  );
  const result = inspectFixture(path, {
    table: "wide",
    schema_scope: "inventory",
    columns: ["label"],
    row_limit: 20,
  });
  expect(result.rows).toMatchObject({ order: "rowid" });
  expect(result.rows?.values.map(rowValues)).toEqual([["a"], ["b"]]);
});

it("orders a WITHOUT ROWID table by its primary key, including DESC direction and collation", async () => {
  const path = await createDatabase(`
    CREATE TABLE ordered(k INTEGER, label TEXT COLLATE NOCASE, PRIMARY KEY(k DESC, label)) WITHOUT ROWID;
    CREATE INDEX ordered_label ON ordered(label);
    INSERT INTO ordered VALUES (1, 'b'), (3, 'a'), (2, 'c'), (3, 'd');`);
  const result = inspectFixture(path, { table: "ordered", row_limit: 20 });
  expect(result.rows).toMatchObject({ order: "primary_key", truncated: false });
  expect(result.rows?.values.map(rowValues)).toEqual([
    ["3", "a"],
    ["3", "d"],
    ["2", "c"],
    ["1", "b"],
  ]);
});

it("keeps repeated primary-key terms in the order the index states them", async () => {
  const path = await createDatabase(`
    CREATE TABLE repeated(a TEXT, PRIMARY KEY(a COLLATE BINARY, a COLLATE NOCASE DESC)) WITHOUT ROWID;
    INSERT INTO repeated VALUES ('A'), ('a'), ('B');`);
  const result = inspectFixture(path, { table: "repeated", row_limit: 20 });
  expect(result.rows).toMatchObject({ order: "primary_key" });
  expect(result.rows?.values.map(rowValues)).toEqual([["A"], ["B"], ["a"]]);
});

it("orders by the first rowid spelling the table leaves unshadowed", async () => {
  const path =
    await createDatabase(`CREATE TABLE shadowed(rowid TEXT, value TEXT);
    INSERT INTO shadowed(rowid, value) VALUES ('z', 'first'), ('a', 'second'), ('z', 'third');`);
  const first = inspectFixture(path, { table: "shadowed", row_limit: 2 });
  expect(first.rows).toMatchObject({
    order: "rowid",
    row_offset: 0,
    truncated: true,
    next_row_offset: 2,
  });
  expect(first.rows?.values.map(rowValues)).toEqual([
    ["z", "first"],
    ["a", "second"],
  ]);
  const second = inspectFixture(path, {
    table: "shadowed",
    row_limit: 2,
    row_offset: first.rows?.next_row_offset ?? 0,
  });
  expect(second.rows?.values.map(rowValues)).toEqual([["z", "third"]]);
});

it("does not publish a next offset the row-offset rule would refuse", async () => {
  const path = await createDatabase(
    `CREATE TABLE shadowed(rowid TEXT, _rowid_ TEXT, oid TEXT);
     INSERT INTO shadowed VALUES ('a', 'a', 'a'), ('b', 'b', 'b');`,
  );
  const result = inspectFixture(path, { table: "shadowed", row_limit: 1 });
  expect(result.rows).toMatchObject({
    order: "unspecified",
    truncated: true,
    next_row_offset: null,
  });
});

it("pages by a declared rowid alias when all standard names are shadowed", async () => {
  const path = await createDatabase(`
    CREATE TABLE keyed("item id" INTEGER PRIMARY KEY, "RoWiD" TEXT,
      "_rowid_" TEXT, "OID" TEXT, label TEXT);
    INSERT INTO keyed("item id", label) VALUES (20, 'later'), (4, 'first');
  `);
  const input = {
    path,
    table: "keyed",
    schema_scope: "inventory" as const,
    columns: ["label"],
    row_limit: 1,
  };
  const first = inspectSqliteDatabaseSnapshot(path, input);
  expect(first.rows).toMatchObject({
    order: "rowid",
    columns: ["label"],
    values: [[{ type: "text", value: "first" }]],
    truncated: true,
    next_row_offset: 1,
  });
  const next = inspectSqliteDatabaseSnapshot(path, {
    ...input,
    row_offset: 1,
  });
  expect(next.rows).toMatchObject({
    order: "rowid",
    row_offset: 1,
    values: [[{ type: "text", value: "later" }]],
    truncated: false,
    next_row_offset: null,
  });
});

it("discovers a WITHOUT ROWID primary key the inventory projection omits", async () => {
  const path = await createDatabase(`
    CREATE TABLE keyed(k INTEGER, label TEXT, PRIMARY KEY(k)) WITHOUT ROWID;
    INSERT INTO keyed VALUES (2, 'b'), (1, 'a');`);
  const result = inspectFixture(path, {
    table: "keyed",
    schema_scope: "inventory",
    columns: ["label"],
    row_limit: 1,
  });
  expect(result.rows).toMatchObject({
    order: "primary_key",
    columns: ["label"],
    truncated: true,
    next_row_offset: 1,
  });
  expect(result.rows?.values.map(rowValues)).toEqual([["a"]]);
});

it.each(["", ", key INTEGER PRIMARY KEY DESC", ", key INT PRIMARY KEY"])(
  "refuses a row offset for shadowed built-in names without a declared rowid alias (%s)",
  async (keyDeclaration) => {
    const path = await createDatabase(
      `CREATE TABLE shadowed(rowid TEXT, _rowid_ TEXT, oid TEXT${keyDeclaration});
       INSERT INTO shadowed(rowid, _rowid_, oid) VALUES ('a', 'a', 'a'), ('b', 'b', 'b');`,
    );
    expect(inspectFixture(path, { table: "shadowed" }).rows).toMatchObject({
      order: "unspecified",
      row_offset: 0,
      next_row_offset: null,
    });
    expect(() =>
      inspectFixture(path, { table: "shadowed", row_offset: 1 }),
    ).toThrow(
      expect.objectContaining({
        reason: "row-offset",
        message: expect.stringContaining("row_offset"),
      }),
    );
  },
);

nativeTest.skipIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "rejects a runtime without native limits before querying the snapshot",
  async () => {
    const path = await createDatabase("CREATE TABLE items(value INTEGER)");
    expect(() => inspectFixture(path, { schema_scope: "database" })).toThrow(
      "DatabaseSync.limits",
    );
  },
);

it("classifies SQLite's result-column capacity refusal without blaming the database", async () => {
  const path = await createDatabase(
    "CREATE TABLE records(email TEXT); INSERT INTO records VALUES ('sample');",
  );
  const reader = new DatabaseSync(path, { readOnly: true });
  const engineColumnLimit = (() => {
    try {
      return reader.limits.column;
    } finally {
      reader.close();
    }
  })();
  const columns = (count: number): string[] =>
    Array.from({ length: count }, () => "email");
  const atLimit = inspectFixture(path, {
    table: "records",
    columns: columns(engineColumnLimit),
  });
  expect(atLimit.rows).toMatchObject({
    columns: columns(engineColumnLimit),
    returned_rows: 1,
  });
  expect(() =>
    inspectFixture(path, {
      table: "records",
      columns: columns(engineColumnLimit + 1),
    }),
  ).toThrow(
    expect.objectContaining({
      reason: "column-limit",
      selectedColumns: engineColumnLimit + 1,
      engineColumnLimit,
      message: expect.stringContaining("too many columns in result set"),
    }),
  );
});

it("reports more inventory columns than bind parameters as the same capacity refusal", async () => {
  const path = await createDatabase("CREATE TABLE records(value TEXT);");
  const reader = new DatabaseSync(path, { readOnly: true });
  onTestFinished(() => reader.close());
  const { column: engineColumnLimit, variableNumber } = reader.limits;
  const selectedColumns = Math.max(variableNumber, engineColumnLimit) + 1;
  expect(() =>
    inspectFixture(path, {
      table: "records",
      schema_scope: "inventory",
      columns: Array.from({ length: selectedColumns }, () => "value"),
    }),
  ).toThrow(
    expect.objectContaining({
      reason: "column-limit",
      selectedColumns,
      engineColumnLimit,
    }),
  );
});

it.each(["inventory", "selected_table", "database"] as const)(
  "keeps unavailable row sources separate from generated expressions in %s scope",
  async (schema_scope) => {
    const workspace = await createTestWorkspace("rea-sqlite-collation-");
    onTestFinished(() => removeTestWorkspace(workspace.root));
    const path = createSqliteApplicationCollationFixture(workspace.root);
    const before = await readFile(path);
    const schema = inspectFixture(path, { schema_scope: "database" });
    expect(schema.rows).toBeNull();
    expect(schema.schema.tables[0]).toMatchObject({
      name: "items",
      without_rowid: true,
      sql: expect.stringContaining("COLLATE APPLICATION_COLLATION"),
      columns: [
        expect.objectContaining({ name: "name", hidden: 0 }),
        expect.objectContaining({ name: "value", hidden: 0 }),
        expect.objectContaining({ name: "generated_value", hidden: 2 }),
      ],
    });
    for (const columns of [undefined, ["value"], ["generated_value"]])
      expect(() =>
        inspectFixture(path, {
          table: "items",
          schema_scope,
          ...(columns === undefined ? {} : { columns }),
        }),
      ).toThrow(
        expect.objectContaining({
          reason: "row-evaluation",
          message: expect.stringMatching(
            /rows of table "items".*(?:no query solution|no such collation sequence)/,
          ),
        }),
      );
    expect(Buffer.compare(await readFile(path), before)).toBe(0);
  },
);

describe("SQLite short-page truncation and reusable TextDecoder codecs", () => {
  it("skips redundant truncation probes on short pages while classifying exact-fit pages accurately", async () => {
    const path = await createDatabase(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);
      INSERT INTO items (label) VALUES ('first'), ('second'), ('third');
    `);
    const prepareSpy = vi.spyOn(DatabaseSync.prototype, "prepare");
    const probeQueries = (): string[] =>
      prepareSpy.mock.calls
        .map(([sql]) => sql)
        .filter((sql) => /^SELECT 1 FROM .* LIMIT 1 OFFSET \?$/.test(sql));

    try {
      prepareSpy.mockClear();
      const shortPage = inspectFixture(path, { table: "items", row_limit: 10 });
      expect(shortPage.rows).toMatchObject({
        row_offset: 0,
        row_limit: 10,
        truncated: false,
        next_row_offset: null,
      });
      expect(shortPage.rows?.values).toHaveLength(3);
      expect(probeQueries()).toHaveLength(0);

      prepareSpy.mockClear();
      const exactNonTruncated = inspectFixture(path, {
        table: "items",
        row_limit: 3,
      });
      expect(exactNonTruncated.rows).toMatchObject({
        row_limit: 3,
        truncated: false,
        next_row_offset: null,
      });
      expect(exactNonTruncated.rows?.values).toHaveLength(3);
      expect(probeQueries()).toHaveLength(1);

      prepareSpy.mockClear();
      const exactTruncated = inspectFixture(path, {
        table: "items",
        row_limit: 2,
      });
      expect(exactTruncated.rows).toMatchObject({
        row_limit: 2,
        truncated: true,
        next_row_offset: 2,
      });
      expect(exactTruncated.rows?.values).toHaveLength(2);
      expect(probeQueries()).toHaveLength(1);

      prepareSpy.mockClear();
      const offsetShortPage = inspectFixture(path, {
        table: "items",
        row_offset: 2,
        row_limit: 5,
      });
      expect(offsetShortPage.rows).toMatchObject({
        row_offset: 2,
        row_limit: 5,
        truncated: false,
        next_row_offset: null,
      });
      expect(offsetShortPage.rows?.values).toHaveLength(1);
      expect(probeQueries()).toHaveLength(0);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it.each([
    {
      encoding: "UTF-8",
      markerBytes: Buffer.from("schema-marker", "utf8"),
      corruptBytes: [0xff],
    },
    {
      encoding: "UTF-16le",
      markerBytes: Buffer.from("schema-marker", "utf16le"),
      corruptBytes: [0x00, 0xd8],
    },
    {
      encoding: "UTF-16be",
      markerBytes: Buffer.from("schema-marker", "utf16le").swap16(),
      corruptBytes: [0xd8, 0x00],
    },
  ] as const)(
    "resets shared %s fatal and lenient decoders cleanly after malformed schema errors",
    async ({ encoding, markerBytes, corruptBytes }) => {
      const badPath = await createDatabase(
        `PRAGMA encoding='${encoding}'; CREATE TABLE records(value TEXT /*schema-marker*/);`,
      );
      const raw = await readFile(badPath);
      const index = raw.indexOf(markerBytes);
      expect(index).toBeGreaterThanOrEqual(0);
      corruptBytes.forEach((byte, offset) => {
        raw[index + offset] = byte;
      });
      await writeFile(badPath, raw);

      expect(() =>
        inspectSqliteDatabaseSnapshot(badPath, {
          path: badPath,
          schema_scope: "database",
        }),
      ).toThrowError(
        expect.objectContaining({
          reason: "malformed",
          message: expect.stringContaining(`malformed ${encoding} text`),
        }),
      );

      const goodPath = await createDatabase(`
        PRAGMA encoding='${encoding}';
        CREATE TABLE "t_é𝄞" (label TEXT);
        INSERT INTO "t_é𝄞" VALUES ('\uFEFFalpha'), ('bravo𝄞');
      `);
      for (let pass = 0; pass < 2; pass++) {
        const result = inspectSqliteDatabaseSnapshot(goodPath, {
          path: goodPath,
          table: "t_é𝄞",
          schema_scope: "database",
        });
        expect(result.database_encoding).toBe(encoding);
        expect(result.schema.tables).toMatchObject([{ name: "t_é𝄞" }]);
        expect(
          result.rows?.values.map((row) =>
            row.map((entry) => ("value" in entry ? entry.value : entry.type)),
          ),
        ).toEqual([["\uFEFFalpha"], ["bravo𝄞"]]);
      }
    },
  );
});

const encodeTextBytes = (
  value: string,
  encoding: "UTF-8" | "UTF-16le" | "UTF-16be",
): Buffer => {
  const bytes = Buffer.from(value, encoding === "UTF-8" ? "utf8" : "utf16le");
  if (encoding === "UTF-16be") bytes.swap16();
  return bytes;
};

describe("SQLite lenient text decoder isolation across cells", () => {
  it.each([
    {
      encoding: "UTF-8",
      incompleteHex: "61f09f",
      secondMalformedHex: "ff00c0af62e282",
      secondMalformedValue: "\uFFFD\0\uFFFD\uFFFDb\uFFFD",
    },
    {
      encoding: "UTF-16le",
      incompleteHex: "610000d8",
      secondMalformedHex: "410042",
      secondMalformedValue: "A\uFFFD",
    },
    {
      encoding: "UTF-16be",
      incompleteHex: "0061d800",
      secondMalformedHex: "004100",
      secondMalformedValue: "A\uFFFD",
    },
  ] as const)(
    "flushes malformed %s cells before decoding subsequent BOM-prefixed cells",
    async ({
      encoding,
      incompleteHex,
      secondMalformedHex,
      secondMalformedValue,
    }) => {
      const follow1 = "\uFEFFalphaé𝄞";
      const follow2 = "\uFEFFbravo𝄞";
      const path = await createDatabase(
        `PRAGMA encoding='${encoding}'; CREATE TABLE items(id INTEGER PRIMARY KEY, first TEXT, pad INTEGER, second TEXT);`,
      );
      const writer = new DatabaseSync(path);
      try {
        writer
          .prepare(
            `INSERT INTO items VALUES (1, CAST(X'${incompleteHex}' AS TEXT), 0, ?)`,
          )
          .run(follow1);
        if (encoding === "UTF-8") {
          writer
            .prepare(
              `INSERT INTO items VALUES (2, CAST(X'${secondMalformedHex}' AS TEXT), 0, ?)`,
            )
            .run(follow2);
        } else {
          writer
            .prepare("INSERT INTO items VALUES (2, 'AB', 258, ?)")
            .run(follow2);
        }
      } finally {
        writer.close();
      }
      if (encoding !== "UTF-8") {
        const raw = await readFile(path);
        const ab = encodeTextBytes("AB", encoding);
        const follow2Bytes = encodeTextBytes(follow2, encoding);
        const serialType = 13 + 2 * follow2Bytes.length;
        const needle = Buffer.concat([
          Buffer.from([0x05, 0x00, 0x15, 0x02, serialType]),
          ab,
          Buffer.from([0x01, 0x02]),
          follow2Bytes,
        ]);
        const index = raw.indexOf(needle);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(raw.indexOf(needle, index + 1)).toBe(-1);
        raw[index + 2] = 0x13;
        raw[index + 3] = 0x03;
        await writeFile(path, raw);
      }

      const result = inspectFixture(path, {
        table: "items",
        columns: ["first", "second"],
      });
      expect(result.database_encoding).toBe(encoding);
      expect(result.rows?.values).toEqual([
        [
          {
            type: "text",
            value: "a\uFFFD",
            bytes_hex: incompleteHex,
            encoding,
          },
          {
            type: "text",
            value: follow1,
            bytes_hex: encodeTextBytes(follow1, encoding).toString("hex"),
            encoding,
          },
        ],
        [
          {
            type: "text",
            value: secondMalformedValue,
            bytes_hex: secondMalformedHex,
            encoding,
          },
          {
            type: "text",
            value: follow2,
            bytes_hex: encodeTextBytes(follow2, encoding).toString("hex"),
            encoding,
          },
        ],
      ]);
    },
  );
});

it("omits index terms by default and returns ordered pragma_index_xinfo terms when opted in", async () => {
  const path = await createDatabase(`
    CREATE TABLE items(team TEXT, key TEXT, note TEXT, UNIQUE(team, key));
    CREATE INDEX items_expr ON items(lower(note) COLLATE NOCASE DESC, team);
    CREATE TABLE other(code TEXT UNIQUE);
  `);

  const defaultResult = inspectFixture(path, { schema_scope: "database" });
  expect(defaultResult.schema.indexes.length).toBeGreaterThanOrEqual(3);
  for (const index of defaultResult.schema.indexes) {
    expect(index.terms).toBeUndefined();
    expect("terms" in index).toBe(false);
  }

  const expanded = inspectFixture(path, {
    schema_scope: "database",
    include_index_terms: true,
  });
  const autoUnique = expanded.schema.indexes.find(
    (index) => index.table === "items" && index.sql === null,
  );
  expect(autoUnique).toBeDefined();
  expect(autoUnique?.terms).toEqual([
    {
      seqno: 0,
      cid: 0,
      name: "team",
      desc: false,
      collation: "BINARY",
      key: true,
    },
    {
      seqno: 1,
      cid: 1,
      name: "key",
      desc: false,
      collation: "BINARY",
      key: true,
    },
    {
      seqno: 2,
      cid: -1,
      name: null,
      desc: false,
      collation: "BINARY",
      key: false,
    },
  ]);

  const exprIndex = expanded.schema.indexes.find(
    (index) => index.name === "items_expr",
  );
  expect(exprIndex?.terms).toEqual([
    {
      seqno: 0,
      cid: -2,
      name: null,
      desc: true,
      collation: "NOCASE",
      key: true,
    },
    {
      seqno: 1,
      cid: 0,
      name: "team",
      desc: false,
      collation: "BINARY",
      key: true,
    },
    {
      seqno: 2,
      cid: -1,
      name: null,
      desc: false,
      collation: "BINARY",
      key: false,
    },
  ]);

  const selected = inspectFixture(path, {
    table: "items",
    schema_scope: "selected_table",
    include_index_terms: true,
  });
  expect(
    selected.schema.indexes.every((index) => index.table === "items"),
  ).toBe(true);
  expect(
    selected.schema.indexes.every((index) => Array.isArray(index.terms)),
  ).toBe(true);

  const inventory = inspectFixture(path, {
    schema_scope: "inventory",
    include_index_terms: true,
  });
  expect(inventory.schema.indexes).toHaveLength(expanded.schema.indexes.length);
  for (const index of inventory.schema.indexes) {
    expect(index.sql).toBeUndefined();
    expect(Array.isArray(index.terms)).toBe(true);
  }
});

const createAttachedSchemaDatabase = async (sql: string): Promise<string> => {
  const workspace = await createTestWorkspace("rea-sqlite-attached-");
  onTestFinished(() => removeTestWorkspace(workspace.root));
  const path = workspace.path("attached.db");
  const application = new DatabaseSync(":memory:");
  try {
    application.prepare("ATTACH ? AS app").run(path);
    application.exec(`
      CREATE TABLE app.messages(id INTEGER PRIMARY KEY, body TEXT);
      CREATE INDEX app.messages_body ON messages(body);
      INSERT INTO app.messages VALUES (1, 'kept');
      ${sql}
      CREATE TABLE app.later(value TEXT UNIQUE);
    `);
  } finally {
    application.close();
  }
  return path;
};

it.each([
  {
    kind: "view",
    sql: "CREATE VIEW app.recent AS SELECT body FROM app.messages;",
    stored: {
      views: [
        {
          name: "recent",
          sql: "CREATE VIEW recent AS SELECT body FROM app.messages",
        },
      ],
      triggers: [],
    },
  },
  {
    kind: "trigger",
    sql: "CREATE TRIGGER app.recent AFTER INSERT ON messages BEGIN SELECT body FROM app.messages; END;",
    stored: {
      views: [],
      triggers: [
        {
          name: "recent",
          table: "messages",
          sql: "CREATE TRIGGER recent AFTER INSERT ON messages BEGIN SELECT body FROM app.messages; END",
        },
      ],
    },
  },
])(
  "reads tables and rows when a $kind names the schema its application attaches",
  async ({ kind, sql, stored }) => {
    const path = await createAttachedSchemaDatabase(sql);
    const result = inspectFixture(path, {
      schema_scope: "database",
      table: "messages",
    });
    expect(result.schema).toMatchObject({
      tables: [{ name: "messages" }, { name: "later" }],
      indexes: [{ name: "messages_body" }, { table: "later" }],
      ...stored,
    });
    expect(result.rows?.values.map(rowValues)).toEqual([["1", "kept"]]);
    expect(result.limitations).toContainEqual(
      expect.stringContaining(
        `${kind} recent cannot reference objects in database app`,
      ),
    );
  },
);

it.each([
  {
    title: "an incomplete table",
    edit: "UPDATE sqlite_schema SET sql = 'CREATE TABLE later(' WHERE name = 'later'",
    refused: "later",
  },
  {
    title: "an index on an absent column",
    edit: `UPDATE sqlite_schema SET sql = 'CREATE INDEX messages_body ON messages(absent)' WHERE name = 'messages_body'`,
    refused: "messages_body",
  },
  {
    title: "an index row that creates a table",
    edit: "UPDATE sqlite_schema SET sql = 'CREATE TABLE messages_body(value TEXT PRIMARY KEY) WITHOUT ROWID' WHERE name = 'messages_body'",
    refused: "messages_body",
  },
  {
    title: "a second table row with a loaded table's name",
    edit: "INSERT INTO sqlite_schema VALUES ('table', 'messages', 'messages', 0, 'CREATE TABLE messages(')",
    refused: "messages",
  },
  {
    title: "a second index row with a loaded index's name",
    edit: "INSERT INTO sqlite_schema VALUES ('index', 'messages_body', 'messages', 0, 'CREATE INDEX messages_body ON messages(absent)')",
    refused: "messages_body",
  },
  {
    title: "a view row that creates the table a malformed row names",
    edit: `UPDATE sqlite_schema SET sql = 'CREATE TABLE later(' WHERE name = 'later';
      DELETE FROM sqlite_schema WHERE tbl_name = 'later' AND type = 'index';
      INSERT INTO sqlite_schema SELECT 'view', 'mask', 'mask', rootpage, 'CREATE TABLE later(other)' FROM sqlite_schema WHERE name = 'later'`,
    refused: "later",
  },
  {
    title: "two tables with swapped definitions",
    edit: `DELETE FROM sqlite_schema WHERE type = 'index';
      UPDATE sqlite_schema SET sql = 'CREATE TABLE later(value TEXT)' WHERE name = 'messages';
      UPDATE sqlite_schema SET sql = 'CREATE TABLE messages(id INTEGER PRIMARY KEY, body TEXT)' WHERE name = 'later'`,
    refused: "messages",
  },
  {
    title: "a second view that names another schema",
    edit: "INSERT INTO sqlite_schema VALUES ('view', 'elsewhere', 'elsewhere', 0, 'CREATE VIEW elsewhere AS SELECT 1 FROM other.messages')",
    refused: "elsewhere",
  },
  {
    title: "a view whose schema name SQLite reserves",
    edit: "UPDATE sqlite_schema SET sql = 'CREATE VIEW recent AS SELECT 1 FROM temp.messages' WHERE name = 'recent'",
    refused: "recent",
  },
])(
  "refuses $title behind a view naming an attached schema",
  async ({ edit, refused }) => {
    const path = await createAttachedSchemaDatabase(
      "CREATE VIEW app.recent AS SELECT body FROM app.messages;",
    );
    const editor = new DatabaseSync(path, { defensive: false });
    try {
      editor.exec(`PRAGMA writable_schema = ON;
        UPDATE sqlite_schema SET rowid = -1 WHERE name = 'recent'`);
      editor.exec(edit);
    } finally {
      editor.close();
    }
    expect(() => inspectFixture(path)).toThrowError(
      expect.objectContaining({
        errcode: 11,
        message: expect.stringContaining(
          `malformed database schema (${refused})`,
        ),
      }),
    );
  },
);

it.each(["UTF-8", "UTF-16le", "UTF-16be"])(
  "reads a %s database whose view names a quoted attached schema",
  async (encoding) => {
    const workspace = await createTestWorkspace("rea-sqlite-attached-name-");
    onTestFinished(() => removeTestWorkspace(workspace.root));
    const path = workspace.path("attached.db");
    const application = new DatabaseSync(":memory:");
    try {
      application.exec(`PRAGMA encoding = '${encoding}'`);
      application.prepare("ATTACH ? AS ?").run(path, 'urn:ä#"q"');
      application.exec(`
        CREATE TABLE "urn:ä#""q""".messages(body TEXT);
        INSERT INTO "urn:ä#""q""".messages VALUES ('kept');
        CREATE VIEW "urn:ä#""q""".recent AS SELECT body FROM "urn:ä#""q""".messages;
        CREATE TABLE "urn:ä#""q""".labels(name TEXT, value INTEGER, PRIMARY KEY(name COLLATE NOCASE DESC)) WITHOUT ROWID;
        CREATE INDEX "urn:ä#""q""".by_value ON labels(value DESC);
        INSERT INTO "urn:ä#""q""".labels VALUES ('z', 1), ('A', 2), ('m', 3);
      `);
    } finally {
      application.close();
    }
    const original = await readFile(path);
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      const result = inspectFixture(path, { table: "messages" });
      expect(result.database_encoding).toBe(encoding);
      expect(result.rows?.values.map(rowValues)).toEqual([["kept"]]);
      const page = inspectFixture(path, {
        table: "labels",
        columns: ["value"],
        include_index_terms: true,
        row_limit: 1,
        row_offset: 1,
      });
      expect(page.rows).toMatchObject({
        order: "primary_key",
        truncated: true,
        next_row_offset: 2,
      });
      expect(page.rows?.values.map(rowValues)).toEqual([["3"]]);
      expect(
        page.schema.indexes.find((index) => index.name === "by_value")
          ?.terms?.[0],
      ).toMatchObject({ name: "value", desc: true, key: true });
      expect(
        exec.mock.calls.some(([statement]) =>
          /writable_schema/iu.test(statement),
        ),
      ).toBe(false);
    } finally {
      exec.mockRestore();
    }
    expect((await readFile(path)).equals(original)).toBe(true);
  },
);
