import { expectInspectionHints } from "../../support/mcp/fileInspection.js";
import { ERLANG_BEAM_BUDGETS } from "../../../src/domain/erlang/beam.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  erlangBeamChunksFixture,
  erlangBeamDeclaredRowsFixture,
  erlangBeamRowsFixture,
  erlangBeamFixture,
} from "../../../src/erlang/Beam.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";

// distinct-adapter: Packaged CLI and MCP acceptance covers source Evidence and relative paths. This suite checks advertised hints, limit recovery, and retention.
const connect = async (mcp: TestMcp) => {
  const session = createTestBinarySession(() => {
    throw new Error("BEAM inspection must not start a deep provider");
  });
  const client = await mcp.connect(createServer({ kind: "session", session }));
  return { client, session };
};

mcpTest(
  "advertises inspection hints and returns recovery for exhausted BEAM allowances",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    const root = await createTestTempDirectory("rea-beam-capacity-");
    const rowLimit = ERLANG_BEAM_BUDGETS.max_table_rows.default_value;
    const halfRowLimit = Math.floor(rowLimit / 2);
    try {
      await expectInspectionHints(client, "inspect_erlang_beam");
      for (const [label, bytes, settings, budget, remediation] of [
        [
          "atoms",
          erlangBeamChunksFixture([
            ["AtU8", Buffer.from([0xff, 0xff, 0xff, 0xfe, 0x10, 0x61, 0])],
          ]),
          { max_atoms: 1 },
          { max_atoms: 1 },
          expect.stringContaining("Pass a larger max_atoms"),
        ],
        [
          "chunks",
          erlangBeamFixture(),
          { max_chunks: 1 },
          { max_chunks: 1 },
          expect.stringContaining("Pass a larger max_chunks"),
        ],
        [
          "single-table-rows",
          erlangBeamRowsFixture([["ExpT", rowLimit + 1]]),
          {},
          { max_table_rows: rowLimit },
          expect.stringContaining(
            `Pass a larger max_table_rows on the next inspect_erlang_beam call (at least ${String(rowLimit + 1)}`,
          ),
        ],
        [
          "combined-table-rows",
          erlangBeamRowsFixture([
            ["ExpT", halfRowLimit],
            ["ImpT", halfRowLimit],
            ["FunT", rowLimit - halfRowLimit * 2 + 1],
          ]),
          {},
          { max_table_rows: rowLimit },
          expect.stringContaining(
            `Pass a larger max_table_rows on the next inspect_erlang_beam call (at least ${String(rowLimit + 1)}`,
          ),
        ],
      ] as const) {
        const path = join(root, `${label}.beam`);
        await writeFile(path, bytes);
        const response = await client.callTool({
          name: "inspect_erlang_beam",
          arguments: { path, ...settings },
        });
        const error = parseMcpToolError(response).error;
        const [parameter, effective] = Object.entries(budget)[0]!;
        expect(error, label).toMatchObject({
          code: "resource_constraint",
          retryable: false,
          remediation: { action: remediation },
          details: {
            resource: "capacity",
            reported_limits: budget,
            limit: {
              control_kind: "parameter",
              parameter,
              effective_value: effective,
              default_value:
                ERLANG_BEAM_BUDGETS[
                  parameter as keyof typeof ERLANG_BEAM_BUDGETS
                ].default_value,
              applies_at: "next_call",
            },
          },
        });
        expect(error.details?.refusal, label).toMatchObject({
          kind: "adjustable_budget",
          control: parameter,
        });
      }
      const admitted = join(root, "raised-table-rows.beam");
      await writeFile(
        admitted,
        erlangBeamRowsFixture([["ExpT", rowLimit + 1]]),
      );
      const raised = await client.callTool({
        name: "inspect_erlang_beam",
        arguments: { path: admitted, max_table_rows: rowLimit + 1 },
      });
      expect(raised.isError, JSON.stringify(raised.content)).not.toBe(true);
      const malformed = join(root, "malformed-atoms.beam");
      await writeFile(
        malformed,
        erlangBeamChunksFixture([
          ["AtU8", Buffer.from([0xff, 0xff, 0xff, 0xfe, 0x20, 0x61, 0x62])],
        ]),
      );
      const response = await client.callTool({
        name: "inspect_erlang_beam",
        arguments: { path: malformed, max_atoms: 1 },
      });
      expect(parseMcpToolError(response).error).toMatchObject({
        code: "unsupported_target",
        details: { failure_kind: "truncated", format: "beam" },
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "reports impossible BEAM table counts as a truncated target",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    const root = await createTestTempDirectory("rea-beam-malformed-rows-");
    try {
      const path = join(root, "lambda.beam");
      await writeFile(
        path,
        erlangBeamDeclaredRowsFixture([
          ["FunT", ERLANG_BEAM_BUDGETS.max_table_rows.default_value + 1],
        ]),
      );
      const response = await client.callTool({
        name: "inspect_erlang_beam",
        arguments: { path },
      });
      expect(parseMcpToolError(response).error).toMatchObject({
        code: "unsupported_target",
        details: {
          failure_kind: "truncated",
          format: "beam",
          reason: expect.stringContaining("lambda table is truncated"),
        },
      });
    } finally {
      await session.close();
    }
  },
);
