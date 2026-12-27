import { writeDatabaseFixture } from "../fixtures/sqlite/writeDatabase.js";
import { sha256 as digest } from "../support/sha256.js";
import {
  lstat,
  readFile,
  rename,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, onTestFinished } from "vitest";
import { z } from "zod";
import {
  expandProviderCapabilities,
  expandToolAvailability,
  providerCapabilitySet,
  toolAvailabilitySummaryInventory,
} from "../../src/contracts/toolOutputSchemaPrimitives.js";

import { SQLITE_NATIVE_LIMITS_AVAILABLE } from "../fixtures/sqlite/database.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { sqliteDatabaseSchema } from "../../src/domain/sqlite/sqliteDatabase.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { budgetedSummaryOf } from "../fixtures/mcpClientProjection.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  cliTest,
  createSharedMcpSession,
  type TestCli,
} from "../support/cli/cliFixture.js";

const parityMcp = createSharedMcpSession(async (registerCleanup, isClosed) => {
  if (isClosed()) throw new Error("SQLite parity MCP session is closed");
  return (await connectLocalToolsMcp({}, registerCleanup)).call;
});
afterAll(() => parityMcp.close());

const sqliteCliInput = (path: string, ...flags: string[]) => ({
  arguments: ["inspect-sqlite-database", path, ...flags],
  environment: { REA_LOG_LEVEL: "silent" },
});

const pagedCliRows = async (cli: TestCli, path: string): Promise<unknown> => {
  const result = await cli.run(
    sqliteCliInput(
      path,
      "--table",
      "selected",
      "--column",
      "id",
      "--row-offset",
      "1",
      "--row-limit",
      "1",
      "--json",
    ),
  );
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  return result.json;
};

cliTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "reports index terms on request through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-index-terms-");
    const path = join(root, "indexed.db");
    writeDatabaseFixture(
      path,
      "CREATE TABLE items (team TEXT, item_key TEXT, UNIQUE (team, item_key))",
    );
    const byDefault = await cli.run(
      sqliteCliInput(path, "--schema-scope", "database", "--json"),
    );
    expect(byDefault.exitCode, byDefault.stderr).toBe(0);
    const [defaultIndex] = sqliteDatabaseSchema.parse(
      parseEvidence(byDefault.json).normalized_result,
    ).schema.indexes;
    expect(defaultIndex).toMatchObject({ name: "sqlite_autoindex_items_1" });
    expect(defaultIndex).not.toHaveProperty("terms");

    const selected = await cli.run(
      sqliteCliInput(
        path,
        "--schema-scope",
        "database",
        "--include-index-terms",
        "--json",
      ),
    );
    expect(selected.exitCode, selected.stderr).toBe(0);
    expect(
      sqliteDatabaseSchema.parse(parseEvidence(selected.json).normalized_result)
        .schema.indexes,
    ).toMatchObject([
      {
        name: "sqlite_autoindex_items_1",
        sql: null,
        terms: [
          { seqno: 0, cid: 0, name: "team", key: true },
          { seqno: 1, cid: 1, name: "item_key", key: true },
          { seqno: 2, cid: -1, name: null, key: false },
        ],
      },
    ]);
    const call = await parityMcp.session.call();
    const response = await call("inspect_sqlite_database", {
      path,
      schema_scope: "database",
      include_index_terms: true,
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expectCliMcpEvidenceParity(selected.json, response.structuredContent, path);
  },
);

cliTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "pages selected rows in a stated order identically through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-page-");
    const path = join(root, "selected.db");
    writeDatabaseFixture(
      path,
      `
        CREATE TABLE selected(id INTEGER, label TEXT);
        INSERT INTO selected(id, label) VALUES (1, 'first'), (2, 'second'), (3, 'third');
        CREATE TABLE keyed(id INTEGER, label TEXT, PRIMARY KEY(id DESC)) WITHOUT ROWID;
        INSERT INTO keyed(id, label) VALUES (1, 'low'), (2, 'mid'), (3, 'high');`,
    );
    const call = await parityMcp.session.call();
    const expected = {
      parameters: { row_offset: 1, row_limit: 1 },
      normalized_result: {
        rows: {
          columns: ["id"],
          order: "rowid",
          row_offset: 1,
          row_limit: 1,
          returned_rows: 1,
          next_row_offset: 2,
          values: [[{ type: "integer", value: "2" }]],
        },
      },
    };
    const paged = await call("inspect_sqlite_database", {
      path,
      table: "selected",
      columns: ["id"],
      row_offset: 1,
      row_limit: 1,
    });
    expect(paged.isError).not.toBe(true);
    expect(paged.structuredContent).toMatchObject(expected);
    expect(await pagedCliRows(cli, path)).toMatchObject(expected);
    const primaryKey = await call("inspect_sqlite_database", {
      path,
      table: "keyed",
      columns: ["id"],
    });
    expect(primaryKey.isError).not.toBe(true);
    expect(primaryKey.structuredContent).toMatchObject({
      normalized_result: {
        rows: {
          order: "primary_key",
          values: [
            [{ type: "integer", value: "3" }],
            [{ type: "integer", value: "2" }],
            [{ type: "integer", value: "1" }],
          ],
        },
      },
    });
    const refused = await call("inspect_sqlite_database", {
      path,
      row_offset: 1,
    });
    expect(parseMcpToolError(refused).error).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "inspect_sqlite_database",
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["row_offset"],
            reason: "invalid_value",
          }),
        ]),
      },
    });
  },
);

for (const expectedErrno of ["ELOOP", "ENAMETOOLONG"] as const) {
  cliTest.skipIf(expectedErrno === "ELOOP" && process.platform === "win32")(
    `reports an initial ${expectedErrno} path failure through CLI and MCP`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-sqlite-path-failure-");
      const path =
        expectedErrno === "ELOOP"
          ? join(root, "cycle-a", "selected.db")
          : join(root, "a".repeat(300), "selected.db");
      if (expectedErrno === "ELOOP") {
        await symlink("cycle-b", join(root, "cycle-a"));
        await symlink("cycle-a", join(root, "cycle-b"));
      }
      const result = await cli.run(sqliteCliInput(path, "--json"));
      expect(result.exitCode).toBe(1);
      const expectedError = {
        code: "invalid_request",
        details: {
          issues: [
            {
              path: ["path"],
              reason: "invalid_value",
              message: expect.stringContaining(expectedErrno),
            },
          ],
        },
      };
      expect(result.json).toMatchObject(expectedError);
      const call = await parityMcp.session.call();
      const response = await call("inspect_sqlite_database", { path });
      const mcpError = parseMcpToolError(response).error;
      expect(mcpError).toMatchObject(expectedError);
    },
  );
}

cliTest(
  "reports the combined database and WAL byte budget through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-size-budget-");
    const path = join(root, "selected.db");
    const walPath = `${path}-wal`;
    const maximum = 2 * 1024 * 1024 * 1024;
    const databaseBytes = maximum / 2;
    const walBytes = databaseBytes + 1;
    await writeFile(path, "");
    await writeFile(walPath, "");
    await truncate(path, databaseBytes);
    await truncate(walPath, walBytes);
    const before = await Promise.all(
      [path, walPath].map(async (filePath) => ({
        path: filePath,
        state: await lstat(filePath, { bigint: true }),
      })),
    );
    const cliResult = await cli.run(
      sqliteCliInput(path, "--worker-timeout-ms", "60000", "--json"),
    );
    const call = await parityMcp.session.call();
    const mcpResponse = await call("inspect_sqlite_database", {
      path,
      worker_timeout_ms: 60000,
    });
    const mcpError = parseMcpToolError(mcpResponse).error;
    const expectedError = {
      code: "resource_constraint",
      category: "resource_constraint",
      retryable: false,
      details: {
        reported_limits: {
          sqlite_snapshot_input_bytes: maximum,
          observed_sqlite_snapshot_input_bytes: String(maximum + 1),
        },
      },
    };
    expect(cliResult.exitCode).toBe(1);
    expect(cliResult.json).toMatchObject(expectedError);
    expect(mcpError).toMatchObject(expectedError);
    const after = await Promise.all(
      before.map(async ({ path: filePath }) => ({
        path: filePath,
        state: await lstat(filePath, { bigint: true }),
      })),
    );
    for (const [index, original] of before.entries()) {
      const current = after[index];
      expect(current?.state).toMatchObject({
        dev: original.state.dev,
        ino: original.state.ino,
        mode: original.state.mode,
        size: original.state.size,
        mtimeNs: original.state.mtimeNs,
        ctimeNs: original.state.ctimeNs,
      });
    }
  },
);

cliTest.skipIf(process.platform === "win32" || !SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "reports an unavailable capability when a closed database sidecar path is too long",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-long-basename-");
    const path = join(root, "x".repeat(255));
    const originalPath = join(root, "selected.db");
    writeDatabaseFixture(
      originalPath,
      "CREATE TABLE selected(value TEXT); INSERT INTO selected VALUES ('retained');",
    );
    await rename(originalPath, path);
    const selectedBefore = await lstat(path, { bigint: true });
    await expect(lstat(`${path}-wal`)).rejects.toMatchObject({
      code: "ENAMETOOLONG",
    });
    await expect(lstat(`${path}-journal`)).rejects.toMatchObject({
      code: "ENAMETOOLONG",
    });

    const cliResult = await cli.run(sqliteCliInput(path, "--json"));
    const call = await parityMcp.session.call();
    const mcpResult = await call("inspect_sqlite_database", { path });
    const expectedError = {
      code: "capability_unavailable",
      category: "unsupported_provider",
      retryable: false,
      details: {
        provider_id: "sqlite",
        operation: "inspect_sqlite_database",
        reason: expect.stringContaining("ENAMETOOLONG"),
      },
    };
    expect(cliResult.exitCode).toBe(1);
    expect(cliResult.json).toMatchObject(expectedError);
    expect(parseMcpToolError(mcpResult).error).toMatchObject(expectedError);
    const selectedAfter = await lstat(path, { bigint: true });
    expect(selectedAfter).toMatchObject({
      dev: selectedBefore.dev,
      ino: selectedBefore.ino,
      mode: selectedBefore.mode,
      size: selectedBefore.size,
      mtimeNs: selectedBefore.mtimeNs,
      ctimeNs: selectedBefore.ctimeNs,
    });
  },
);

cliTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "bounds default context and projects exact columns without evaluating unrelated cells",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-selective-");
    const path = join(root, "selected.db");
    writeDatabaseFixture(
      path,
      `
        CREATE TABLE selected(id INTEGER, "" TEXT, payload BLOB GENERATED ALWAYS AS (zeroblob(72*1024*1024)) VIRTUAL);
        CREATE TABLE unrelated(value TEXT);
        CREATE VIEW unrelated_view AS SELECT value FROM unrelated;
        CREATE INDEX selected_id ON selected(id);
        CREATE TRIGGER selected_trigger AFTER INSERT ON selected BEGIN SELECT 1; END;
        WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<21)
        INSERT INTO selected(id, "") SELECT n, 'retained' FROM numbers;
      `,
    );
    const before = await readFile(path);
    const call = await parityMcp.session.call();
    const inventory = await call("inspect_sqlite_database", { path });
    expect(inventory.isError).not.toBe(true);
    const inventoryEvidence = parseEvidence(inventory.structuredContent);
    expect(inventoryEvidence.parameters).not.toHaveProperty(
      "worker_timeout_ms",
    );
    expect(
      sqliteDatabaseSchema.parse(inventoryEvidence.normalized_result)
        .worker_timeout_ms,
    ).toBe(30_000);
    const schema = z
      .object({
        normalized_result: z.object({
          schema: z.object({
            scope: z.literal("inventory"),
            tables: z.array(
              z.object({
                name: z.string(),
                columns: z.array(z.unknown()),
                columns_completeness: z.literal("not_requested"),
              }),
            ),
          }),
        }),
      })
      .parse(inventory.structuredContent).normalized_result.schema;
    expect(schema.tables.map((table) => table.name)).toEqual([
      "selected",
      "unrelated",
    ]);
    expect(schema.tables.every((table) => table.columns.length === 0)).toBe(
      true,
    );
    expect(JSON.stringify(inventory.structuredContent)).not.toContain(
      "zeroblob",
    );
    const selected = await call("inspect_sqlite_database", {
      path,
      table: "selected",
      columns: ["", "id", "id"],
      worker_timeout_ms: 42000,
      producer_limits: { input_bytes: 512 * 1024 * 1024 },
    });
    expect(selected.isError).not.toBe(true);
    expect(selected.structuredContent).toMatchObject({
      parameters: {
        worker_timeout_ms: 42000,
        producer_limits: { input_bytes: 512 * 1024 * 1024 },
      },
      limitations: expect.arrayContaining([
        expect.stringContaining(
          `combined input ${String(512 * 1024 * 1024)} bytes per inspection`,
        ),
      ]),
      normalized_result: {
        worker_timeout_ms: 42000,
        schema: {
          scope: "selected_table",
          tables: [{ name: "selected" }],
          views: [],
          indexes: [{ name: "selected_id" }],
          triggers: [{ name: "selected_trigger" }],
        },
        rows: {
          columns: ["", "id", "id"],
          row_limit: 20,
          returned_rows: 20,
          truncated: true,
          values: expect.arrayContaining([
            [
              {
                type: "text",
                value: "retained",
                bytes_hex: "72657461696e6564",
                encoding: "UTF-8",
              },
              { type: "integer", value: "1" },
              { type: "integer", value: "1" },
            ],
          ]),
        },
      },
    });
    const cliResult = await cli.run(
      sqliteCliInput(
        path,
        "--table",
        "selected",
        "--column",
        "id",
        "--column",
        "",
        "--row-limit",
        "1",
        "--worker-timeout-ms",
        "42000",
        "--producer-limits",
        "{}",
        "--json",
      ),
    );
    expect(cliResult.exitCode, cliResult.stdout + cliResult.stderr).toBe(0);
    expect(cliResult.json).toMatchObject({
      parameters: { worker_timeout_ms: 42000, producer_limits: {} },
      normalized_result: {
        worker_timeout_ms: 42000,
        rows: { columns: ["id", ""], returned_rows: 1 },
      },
    });
    for (const { input, issue } of [
      {
        input: { path, columns: ["id"] },
        issue: { path: ["columns"], reason: "invalid_value" },
      },
      {
        input: { path, schema_scope: "selected_table" },
        issue: { path: ["schema_scope"], reason: "invalid_value" },
      },
      {
        input: { path, table: "selected", columns: [] },
        issue: { path: ["columns"], reason: "out_of_range", minimum: 1 },
      },
      {
        input: { path, table: "selected", columns: ["ID"] },
        issue: { path: ["columns"], reason: "invalid_format" },
      },
    ]) {
      const response = await call("inspect_sqlite_database", input);
      expect(parseMcpToolError(response).error).toMatchObject({
        code: "invalid_request",
        details: {
          operation: "inspect_sqlite_database",
          issues: expect.arrayContaining([expect.objectContaining(issue)]),
        },
      });
    }
    expect(Buffer.compare(await readFile(path), before)).toBe(0);
  },
);

cliTest(
  "discovers SQLite runtime availability before inspecting a database through CLI and MCP",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: ["capabilities", "--json"],
      environment: { REA_LOG_LEVEL: "silent" },
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const status = z
      .object({
        open: z.literal(false),
        capabilities: z.array(providerCapabilitySet),
      })
      .parse(result.json);
    expect(expandProviderCapabilities(status.capabilities)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: "inspect_sqlite_database",
          available: SQLITE_NATIVE_LIMITS_AVAILABLE,
          reason: SQLITE_NATIVE_LIMITS_AVAILABLE
            ? null
            : expect.stringContaining(
                "supported Node.js 24.x and 26.x runtimes",
              ),
          availability_code: SQLITE_NATIVE_LIMITS_AVAILABLE
            ? null
            : "unsupported_version",
          limitations: [expect.stringContaining("DatabaseSync.limits")],
          effects: {
            mutates_artifact: false,
            launches_process: true,
            may_show_ui: false,
            may_access_network: false,
            may_write_filesystem: true,
            changes_permissions: false,
            requires_root: false,
          },
        }),
      ]),
    );
    const call = await parityMcp.session.call();
    const response = await call("binary_session", {});
    expect(response.isError).not.toBe(true);
    const sessionStatus = z
      .object({
        result: z.object({
          tool_availability: toolAvailabilitySummaryInventory,
        }),
      })
      .parse(response.structuredContent);
    expect(
      expandToolAvailability(sessionStatus.result.tool_availability),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "inspect_sqlite_database",
          available: SQLITE_NATIVE_LIMITS_AVAILABLE,
          remediation: SQLITE_NATIVE_LIMITS_AVAILABLE
            ? null
            : expect.stringContaining(
                "supported Node.js 24.x and 26.x runtimes",
              ),
        }),
      ]),
    );
  },
);

cliTest.skipIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "reports the required native SQLite limits capability through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-unavailable-");
    const path = join(root, "selected.db");
    writeDatabaseFixture(path, "CREATE TABLE items(value INTEGER)");
    const result = await cli.run(sqliteCliInput(path, "--json"));
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "capability_unavailable",
      message: expect.stringContaining("DatabaseSync.limits"),
    });
    const call = await parityMcp.session.call();
    const response = await call("inspect_sqlite_database", { path });
    expect(response.isError).toBe(true);
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "capability_unavailable",
      message: expect.stringContaining("DatabaseSync.limits"),
    });
  },
);

const sourceState = async (path: string) => {
  const bytes = await readFile(path);
  const metadata = await stat(path, { bigint: true });
  return {
    bytes,
    device: metadata.dev,
    inode: metadata.ino,
    size: metadata.size,
    modified: metadata.mtimeNs,
    changed: metadata.ctimeNs,
  };
};

const createLosslessSnapshot = (path: string): void => {
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      PRAGMA journal_mode=PERSIST;
      CREATE TABLE "odd "" table" (
        id INTEGER PRIMARY KEY,
        payload BLOB,
        amount REAL,
        missing TEXT,
        text_value TEXT,
        negative_zero,
        generated TEXT GENERATED ALWAYS AS (hex(payload)) VIRTUAL
      );
      CREATE UNIQUE INDEX "quoted "" index" ON "odd "" table"(payload, id);
      CREATE VIEW readable AS SELECT id FROM "odd "" table";
      CREATE TRIGGER observed AFTER INSERT ON "odd "" table" BEGIN SELECT 1; END;
      CREATE TABLE keyed(k TEXT PRIMARY KEY) WITHOUT ROWID, STRICT;
    `);
    const insert = database.prepare(
      'INSERT INTO "odd "" table"(id,payload,amount,missing,text_value,negative_zero) VALUES(?,?,?,NULL,CAST(X\'80ff\' AS TEXT),?)',
    );
    insert.setReadBigInts(true);
    expect(
      insert.run(
        9007199254740993n,
        Buffer.from("deadbeef", "hex"),
        Infinity,
        -0,
      ).lastInsertRowid,
    ).toBe(9007199254740993n);
    insert.run(9007199254740994n, Buffer.from("deadbeef", "hex"), Infinity, -0);
  } finally {
    database.close();
  }
};

cliTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "inspects a lossless SQLite snapshot with a retained rollback journal through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-public-");
    const path = join(root, "selected.db");
    createLosslessSnapshot(path);
    const original = await readFile(path);
    const journalPath = `${path}-journal`;
    const { bytes: journalBytes, ...journalIdentity } =
      await sourceState(journalPath);
    expect(journalBytes.length).toBeGreaterThanOrEqual(28);
    const result = await cli.run({
      arguments: [
        "inspect-sqlite-database",
        "selected.db",
        "--schema-scope",
        "database",
        "--table",
        'odd " table',
        "--row-limit",
        "1",
        "--json",
      ],
      cwd: root,
      environment: {
        REA_LOG_LEVEL: "silent",
        REA_ANALYSIS_PROVIDER: "ghidra",
        REA_GHIDRA_HOME: "/unconfigured/ghidra",
      },
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(result.json).toMatchObject({
      operation: "inspect_sqlite_database",
      confidence: "observed",
      subject: { local_path: path, identity: { sha256: digest(original) } },
      normalized_result: {
        artifact: { path, sha256: digest(original), bytes: original.length },
        wal: null,
        schema: {
          completeness: "complete",
          tables: expect.arrayContaining([
            expect.objectContaining({
              name: 'odd " table',
              columns: expect.arrayContaining([
                expect.objectContaining({
                  name: "id",
                  primary_key_position: 1,
                }),
                expect.objectContaining({ name: "generated", hidden: 2 }),
              ]),
            }),
            expect.objectContaining({
              name: "keyed",
              without_rowid: true,
              strict: true,
            }),
          ]),
          indexes: expect.arrayContaining([
            expect.objectContaining({
              name: 'quoted " index',
              table: 'odd " table',
            }),
          ]),
          views: [
            { name: "readable", sql: expect.stringContaining("SELECT id") },
          ],
          triggers: [
            {
              name: "observed",
              table: 'odd " table',
              sql: expect.stringContaining("AFTER INSERT"),
            },
          ],
        },
        rows: {
          table: 'odd " table',
          columns: [
            "id",
            "payload",
            "amount",
            "missing",
            "text_value",
            "negative_zero",
            "generated",
          ],
          order: "rowid",
          returned_rows: 1,
          row_limit: 1,
          truncated: true,
          values: [
            [
              {
                type: "integer",
                value: "9007199254740993",
              },
              { type: "blob", hex: "deadbeef" },
              { type: "real", value: "Infinity" },
              { type: "null" },
              { type: "text", value: "\ufffd\ufffd", bytes_hex: "80ff" },
              { type: "real", value: "-0" },
              {
                type: "text",
                value: "DEADBEEF",
                bytes_hex: "4445414442454546",
              },
            ],
          ],
        },
      },
    });
    const call = await parityMcp.session.call();
    const response = await call("inspect_sqlite_database", {
      path,
      table: 'odd " table',
      schema_scope: "database",
      row_limit: 1,
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expectCliMcpEvidenceParity(
      result.json,
      response.structuredContent,
      "selected.db",
    );
    expect(Buffer.compare(await readFile(path), original)).toBe(0);
    const { bytes: afterBytes, ...afterIdentity } =
      await sourceState(journalPath);
    expect(afterBytes.equals(journalBytes)).toBe(true);
    expect(afterIdentity).toEqual(journalIdentity);
  },
);

cliTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "attributes an unevaluable generated column to its selection, not the readable database path",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-generated-");
    const path = join(root, "hashes.db");
    const producer = new DatabaseSync(path);
    try {
      producer.function(
        "application_digest",
        { deterministic: true },
        (value) => (typeof value === "string" ? `digest:${value}` : null),
      );
      producer.exec(`
        CREATE TABLE t(a TEXT, b TEXT GENERATED ALWAYS AS (application_digest(a)) VIRTUAL);
        INSERT INTO t(a) VALUES ('hello'), ('world');
      `);
    } finally {
      producer.close();
    }
    const before = await readFile(path);
    const call = await parityMcp.session.call();
    const message = `SQLite cannot evaluate selected column(s) of table "t" on REA's read-only connection: "b": unknown function: application_digest()`;
    const expectedError = {
      code: "capability_unavailable",
      retryable: false,
      message,
      details: {
        provider_id: "sqlite",
        reason: message,
        related_parameters: ["columns", "table", "schema_scope"],
      },
      remediation: {
        action: expect.stringContaining(
          'Select columns whose values were read: columns: ["a"];',
        ),
      },
    };
    for (const columns of [["b", "a"], undefined]) {
      const result = await cli.run(
        sqliteCliInput(
          path,
          "--table",
          "t",
          ...(columns ?? []).flatMap((column) => ["--column", column]),
          "--json",
        ),
      );
      expect(result.exitCode, result.stdout + result.stderr).toBe(1);
      expect(result.json).toMatchObject(expectedError);
      expect(result.json).toMatchObject({
        details: {
          related_cli_flags: {
            columns: "--column",
            table: "--table",
            schema_scope: "--schema-scope",
          },
        },
      });
      expect(result.stdout).not.toContain("invalid_format");
      const response = await call("inspect_sqlite_database", {
        path,
        table: "t",
        ...(columns === undefined ? {} : { columns }),
      });
      const mcpError = parseMcpToolError(response).error;
      expect(mcpError).toMatchObject(expectedError);
      expect(mcpError.details).not.toHaveProperty("related_cli_flags");
      expect(JSON.stringify(mcpError)).not.toContain("--column");
    }
    const base = await cli.run(
      sqliteCliInput(path, "--table", "t", "--column", "a", "--json"),
    );
    expect(base.exitCode, base.stdout + base.stderr).toBe(0);
    expect(base.json).toMatchObject({
      normalized_result: { rows: { columns: ["a"], returned_rows: 2 } },
    });
    const schema = await call("inspect_sqlite_database", {
      path,
      schema_scope: "database",
    });
    expect(schema.isError).not.toBe(true);
    expect(schema.structuredContent).toMatchObject({
      normalized_result: {
        rows: null,
        schema: {
          tables: [
            {
              name: "t",
              sql: expect.stringContaining("application_digest(a)"),
              columns: [{ name: "a" }, { name: "b", hidden: 2 }],
            },
          ],
        },
      },
    });
    expect(Buffer.compare(await readFile(path), before)).toBe(0);
  },
);

cliTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "summarizes rows over the agent result budget and keeps the complete cells retained",
  async () => {
    const { call } = await connectLocalToolsMcp(
      {},
      onTestFinished,
      {},
      undefined,
      "budgeted",
    );
    const root = await createTestTempDirectory("rea-sqlite-budget-");
    const path = join(root, "notes.db");
    writeDatabaseFixture(
      path,
      `CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT);
        INSERT INTO notes(body) VALUES ('short');
        ${"INSERT INTO notes(body) VALUES ('bulk-' || hex(randomblob(40000)));".repeat(4)}`,
    );
    const inventory = await call("inspect_sqlite_database", { path });
    expect(inventory.isError, JSON.stringify(inventory.content)).not.toBe(true);
    expect(
      sqliteDatabaseSchema.parse(
        parseEvidence(inventory.structuredContent).normalized_result,
      ).schema.tables,
    ).toMatchObject([{ name: "notes" }]);

    const summarized = await call("inspect_sqlite_database", {
      path,
      table: "notes",
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const summary = parseEvidence(budgetedSummaryOf(summarized));
    expect(summary).toMatchObject({
      operation: "inspect_analysis_view",
      normalized_result: {
        kind: "summary",
        parent_operation: "inspect_sqlite_database",
        summary: {
          schema_scope: "selected_table",
          table_count: 1,
          rows: {
            table: "notes",
            column_count: 2,
            returned_rows: 5,
            truncated: false,
            order: "rowid",
            next_row_offset: null,
          },
        },
      },
    });
    expect(JSON.stringify(summary)).not.toContain("bulk-");
    const { parent_evidence_id: parentId } = summary.normalized_result as {
      readonly parent_evidence_id: string;
    };
    const moved = `${path}.moved`;
    await rename(path, moved);
    const retained = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: parentId },
      view: { kind: "evidence-json", offset: 0 },
    });
    expect(retained.isError, JSON.stringify(retained.content)).not.toBe(true);
    expect(JSON.stringify(retained.structuredContent)).toContain("short");
    await rename(moved, path);

    const complete = await call("inspect_sqlite_database", {
      path,
      table: "notes",
      detail: "complete",
    });
    const evidence = parseEvidence(complete.structuredContent);
    expect(evidence.evidence_id).toBe(parentId);
    expect(
      sqliteDatabaseSchema.parse(evidence.normalized_result).rows?.values,
    ).toHaveLength(5);
  },
);

cliTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "reports a corrupt database through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-sqlite-corrupt-");
    const path = join(root, "corrupt.db");
    const header = Buffer.from("SQLite format 3\0");
    await writeFile(path, Buffer.concat([header, Buffer.alloc(4096, 0xff)]));
    const result = await cli.run(sqliteCliInput(path, "--json"));
    expect(result.exitCode).toBe(1);
    const call = await parityMcp.session.call();
    const reply = await call("inspect_sqlite_database", { path });
    for (const error of [result.json, parseMcpToolError(reply).error])
      expect(error).toMatchObject({
        code: "unsupported_target",
        details: {
          path,
          failure_kind: "malformed",
          format: "sqlite",
          reason: expect.stringContaining("file is not a database"),
        },
      });
  },
);
