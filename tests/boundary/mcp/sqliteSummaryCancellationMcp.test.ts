import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { SqliteDatabaseService } from "../../../src/application/sqlite/SqliteDatabaseService.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  sqliteDatabaseSchema,
  sqliteValueSchema,
} from "../../../src/domain/sqlite/sqliteDatabase.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { SqliteDatabaseProvider } from "../../../src/sqlite/SqliteDatabaseProvider.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { SQLITE_NATIVE_LIMITS_AVAILABLE } from "../../fixtures/sqlite/database.js";
import { launchSqliteWorker } from "../../fixtures/sqlite/worker.js";
import { writeDatabaseFixture } from "../../fixtures/sqlite/writeDatabase.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

it.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE).each([
  { count: 360, width: 2 },
  { count: 63, width: 63 },
])(
  "stops validating retained SQLite rows when MCP cancels a $count-row, $width-column summary",
  async ({ count, width }) => {
    const { client, session } = await createApplicationMcpHarness({
      serverOptions: {
        sqliteDatabase: new SqliteDatabaseService(
          new SqliteDatabaseProvider(process.env, launchSqliteWorker),
        ),
      },
    });
    const extraColumns = Array.from(
      { length: width - 2 },
      (_, index) => `extra_${index}`,
    );
    const declarations = extraColumns
      .map((name) => `, ${name} INTEGER`)
      .join("");
    const cellValues = extraColumns.map(() => ", 1").join("");
    const path = join(
      await createTestTempDirectory("rea-sqlite-summary-"),
      "rows.db",
    );
    writeDatabaseFixture(
      path,
      `CREATE TABLE samples(marker INTEGER, note TEXT${declarations});
        CREATE INDEX note_index ON samples(note);
        CREATE VIEW sample_names AS SELECT note FROM samples;
        CREATE TRIGGER sample_insert AFTER INSERT ON samples BEGIN SELECT 1; END;
        WITH RECURSIVE marker(n) AS (
          VALUES(7000001) UNION ALL SELECT n+1 FROM marker WHERE n < ${7000000 + count}
        ) INSERT INTO samples SELECT n, 'sample'${cellValues} FROM marker;`,
    );
    const parent = parseEvidence(
      await callStructured(client, "inspect_sqlite_database", {
        path,
        table: "samples",
        row_limit: count,
        schema_scope: "database",
        include_index_terms: true,
        detail: "complete",
      }),
    );
    const { rows } = sqliteDatabaseSchema.parse(parent.normalized_result);
    expect(rows?.values).toHaveLength(count);
    expect(rows?.columns).toHaveLength(width);
    const markers = new Set(
      Array.from({ length: count }, (_, index) => String(7000001 + index)),
    );
    const records = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const before = records();
    expect(before).toContain(parent.evidence_id);
    const request = {
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { kind: "summary" },
      },
    };
    const controller = new AbortController();
    const reason = new Error("cancel retained SQLite summary");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const visited = new Set<string>();
    const markerOf = (value: unknown) =>
      isRecord(value) &&
      value.type === "integer" &&
      typeof value.value === "string" &&
      markers.has(value.value)
        ? value.value
        : undefined;
    const visit = (value: unknown) => {
      const marker = markerOf(value);
      if (marker === undefined) return;
      if (visited.size === 0) {
        setImmediate(() => controller.abort(reason));
        queued.arrive();
      }
      visited.add(marker);
    };
    const ownKeys = Reflect.ownKeys;
    const compare = vi.spyOn(Reflect, "ownKeys").mockImplementation((value) => {
      visit(value);
      return ownKeys(value);
    });
    const parseCell = sqliteValueSchema.safeParse;
    const scan = vi
      .spyOn(sqliteValueSchema, "safeParse")
      .mockImplementation((value, parameters) => {
        visit(value);
        return parseCell(value, parameters);
      });
    const restore = () => {
      scan.mockRestore();
      compare.mockRestore();
      observed.restore();
    };
    onTestFinished(() => {
      controller.abort();
      restore();
    });
    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, "SQLite row validation");
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      "SQLite summary cancellation",
    );
    restore();
    expect.soft(visited.size).toBeLessThan(count);
    expect.soft(observed.replies).toEqual([]);
    expect(records()).toEqual(before);
    await expect(client.ping()).resolves.toEqual({});

    const summary = parseEvidence(
      await callStructured(client, request.name, request.arguments),
    );
    expect(summary.normalized_result).toMatchObject({
      kind: "summary",
      parent_evidence_id: parent.evidence_id,
      summary: {
        schema_scope: "database",
        table_count: 1,
        index_count: 1,
        view_count: 1,
        trigger_count: 1,
        rows: {
          table: "samples",
          column_count: width,
          returned_rows: count,
          truncated: false,
          next_row_offset: null,
        },
      },
    });
  },
);
