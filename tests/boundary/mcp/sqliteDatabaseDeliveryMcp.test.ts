import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import { SQLITE_TOOL_CONTRACTS } from "../../../src/contracts/sqlite/sqliteToolContracts.js";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import { sqliteDatabaseSchema } from "../../../src/domain/sqlite/sqliteDatabase.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { SQLITE_NATIVE_LIMITS_AVAILABLE } from "../../fixtures/sqlite/database.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const contract = SQLITE_TOOL_CONTRACTS.find(
  ({ name }) => name === "inspect_sqlite_database",
)!;
const completeSchema = contract.outputSchema.safeExtend({
  normalized_result: sqliteDatabaseSchema,
});

it.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE)(
  "summarizes SQLite rows over the response budget and reads retained bytes after removing the snapshot",
  async () => {
    const root = await createTestTempDirectory("rea-sqlite-mcp-delivery-");
    const path = join(root, "sample.db");
    const marker = "SQLite retained text.";
    const payload = marker.padEnd(1024 * 1024, "a");
    const database = new DatabaseSync(path);
    try {
      database.exec("CREATE TABLE samples (payload TEXT)");
      const insert = database.prepare("INSERT INTO samples VALUES (?)");
      for (let row = 0; row < 4; row++) insert.run(payload);
    } finally {
      database.close();
    }

    const { client } = await connectLocalToolsMcp(
      { REA_AGENT_RESULT_BUDGET_BYTES: "4096" },
      onTestFinished,
      {},
      undefined,
      "budgeted",
    );
    const inventory = await client.callTool({
      name: contract.name,
      arguments: { path, detail: "complete" },
    });
    expect(inventory.isError, JSON.stringify(inventory.content)).not.toBe(true);
    expect(
      completeSchema.parse(inventory.structuredContent).normalized_result.rows,
    ).toBeNull();

    const selection = { path, table: "samples", columns: ["payload"] };
    const complete = await client.callTool({
      name: contract.name,
      arguments: { ...selection, row_limit: 1, detail: "complete" },
    });
    expect(complete.isError).not.toBe(true);
    expect(
      completeSchema.parse(complete.structuredContent).normalized_result.rows
        ?.values[0]?.[0],
    ).toEqual({
      type: "text",
      value: payload,
      bytes_hex: Buffer.from(payload).toString("hex"),
      encoding: "UTF-8",
    });

    const summarized = await client.callTool({
      name: contract.name,
      arguments: { ...selection, row_limit: 3 },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const summary = contract.outputSchema.parse(budgetedSummaryOf(summarized));
    expect(summary.normalized_result).toMatchObject({
      kind: "summary",
      parent_operation: contract.name,
      summary: {
        table_count: 1,
        rows: {
          returned_rows: 3,
          next_row_offset: 3,
          truncated: true,
          order: "rowid",
        },
      },
    });
    const view = summary.normalized_result;
    if (!("kind" in view) || view.kind !== "summary")
      throw new Error("Expected a retained SQLite summary");
    expect(view.limitations).toContain(
      "See the retained parent Evidence for complete limitations.",
    );
    const { view_digest, ...unsigned } = view;
    expect(view_digest).toBe(digestCanonicalValue(unsigned, "Analysis view"));
    await unlink(path);
    const page = async (offset: number) => {
      const retained = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: view.parent_evidence_id,
          },
          view: { kind: "evidence-json", offset },
        },
      });
      expect(retained.isError, JSON.stringify(retained.content)).not.toBe(true);
      return z
        .object({
          normalized_result: z.object({ text: z.string() }),
        })
        .parse(retained.structuredContent).normalized_result.text;
    };
    const first = await page(0);
    const valueOffset = first.indexOf(marker);
    expect(valueOffset).toBeGreaterThanOrEqual(0);
    const afterValue = await page(valueOffset + payload.length);
    expect(afterValue.slice(0, 120)).toContain(
      `"bytes_hex":"${Buffer.from(marker).toString("hex")}`,
    );
  },
);
