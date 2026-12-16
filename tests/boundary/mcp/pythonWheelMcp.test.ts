import { expectInspectionHints } from "../../support/mcp/fileInspection.js";
import { pythonWheelSchema } from "../../../src/domain/python/wheel.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { PYTHON_WHEEL_TOOL_CONTRACTS } from "../../../src/contracts/python/pythonWheelToolContracts.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  PYTHON_WHEEL_FIXTURE_DIST_INFO,
  PYTHON_WHEEL_FIXTURE_NAME,
  pythonWheelFixture,
  pythonWheelRecordHash,
} from "../../../src/python/PythonWheel.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";

const wheelContract = contractNamed(
  PYTHON_WHEEL_TOOL_CONTRACTS,
  "inspect_python_wheel",
);
const completeWheelEvidenceSchema = wheelContract.outputSchema.safeExtend({
  normalized_result: pythonWheelSchema,
});

const session = () =>
  createTestBinarySession(() => {
    throw new Error("Wheel inspection must not start a deep provider");
  });

const connect = async (mcp: TestMcp) => {
  const owner = session();
  const client = await mcp.connect(
    createServer({ kind: "session", session: owner }),
  );
  return { client, session: owner };
};

mcpTest(
  "advertises inspect_python_wheel and verifies members against RECORD",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      await expectInspectionHints(client, "inspect_python_wheel");
      const root = await createTestTempDirectory("rea-wheel-mcp-");
      const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
      await writeFile(path, await pythonWheelFixture());
      const response = await client.callTool({
        name: "inspect_python_wheel",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeWheelEvidenceSchema.parse(
        response.structuredContent,
      );
      expect(evidence.normalized_result).toMatchObject({
        filename: { distribution: "demo_pkg", version: "1.2.3" },
        metadata: { name: "demo-pkg", version: "1.2.3" },
        record_states: { verified: 6, hash_mismatch: 0, no_hash: 1 },
        coverage: { status: "complete" },
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "reports a member that no longer matches its RECORD digest without failing the call",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-wheel-mcp-mismatch-");
      const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
      const shipped = new TextEncoder().encode("def main():\n    return 0\n");
      // The member was replaced after RECORD was written for the shipped bytes.
      await writeFile(
        path,
        await pythonWheelFixture({
          members: { "demo_pkg/cli.py": "def main():\n    return 1\n" },
          editRecord: (rows) =>
            rows.map((row) =>
              row[0] === "demo_pkg/cli.py"
                ? ([row[0], pythonWheelRecordHash(shipped), row[2]] as const)
                : row,
            ),
        }),
      );
      const response = await client.callTool({
        name: "inspect_python_wheel",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const result = completeWheelEvidenceSchema.parse(
        response.structuredContent,
      ).normalized_result;
      expect(result.record_states).toMatchObject({
        verified: 5,
        hash_mismatch: 1,
      });
      expect(
        result.contents.find(({ path }) => path === "demo_pkg/cli.py")?.record,
      ).toBe("hash-mismatch");
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "does not advise a larger budget than the maximum a measured RECORD needs",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-wheel-mcp-record-");
      const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
      // A RECORD one byte past the 16 MiB max_metadata_bytes maximum.
      const maximum = 16 * 1024 * 1024;
      await writeFile(
        path,
        await pythonWheelFixture({ record: "x".repeat(maximum + 1) }),
      );
      const response = await client.callTool({
        name: "inspect_python_wheel",
        arguments: { path, max_metadata_bytes: 1024 * 1024 },
      });
      const { error } = parseMcpToolError(response);
      expect(error.code).toBe("resource_constraint");
      expect(error.message).toContain(
        `${PYTHON_WHEEL_FIXTURE_DIST_INFO}/RECORD`,
      );
      expect(error.remediation.action).toContain(
        `The request requires ${String(maximum + 1)} bytes, above the max_metadata_bytes maximum`,
      );
      expect(error.remediation.action).not.toMatch(/Raise max_metadata_bytes/u);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "summarizes a wheel over the agent result budget and keeps complete Evidence retained",
  async ({ mcp }) => {
    const owner = session();
    const environment = testDeliveryEnvironment(process.env, "budgeted");
    const client = await mcp.connect(
      createServer({ kind: "session", session: owner }, { environment }),
      undefined,
      undefined,
      "budgeted",
    );
    try {
      const root = await createTestTempDirectory("rea-wheel-mcp-");
      const small = join(root, PYTHON_WHEEL_FIXTURE_NAME);
      await writeFile(small, await pythonWheelFixture());
      const inline = await client.callTool({
        name: "inspect_python_wheel",
        arguments: { path: small },
      });
      expect(inline.isError, JSON.stringify(inline.content)).not.toBe(true);
      expect(
        completeWheelEvidenceSchema.parse(inline.structuredContent).operation,
      ).toBe("inspect_python_wheel");

      const largePath = join(
        await createTestTempDirectory("rea-wheel-mcp-large-"),
        PYTHON_WHEEL_FIXTURE_NAME,
      );
      const members = Object.fromEntries(
        Array.from({ length: 400 }, (_, index) => [
          `demo_pkg/generated/member_${String(index).padStart(4, "0")}.py`,
          "x",
        ]),
      );
      await writeFile(largePath, await pythonWheelFixture({ members }));
      const summarized = await client.callTool({
        name: "inspect_python_wheel",
        arguments: { path: largePath },
      });
      expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
        true,
      );
      const summary = wheelContract.outputSchema.parse(
        budgetedSummaryOf(summarized),
      );
      expect(summary).toMatchObject({
        operation: "inspect_analysis_view",
        normalized_result: {
          kind: "summary",
          parent_operation: "inspect_python_wheel",
          summary: {
            name: "demo-pkg",
            record_states: { verified: 406, no_hash: 1 },
          },
        },
      });
      const { parent_evidence_id: parentId, summary: facts } =
        summary.normalized_result as {
          readonly parent_evidence_id: string;
          readonly summary: { readonly content_count: number };
        };
      const complete = await client.callTool({
        name: "inspect_python_wheel",
        arguments: { path: largePath, detail: "complete" },
      });
      const evidence = completeWheelEvidenceSchema.parse(
        complete.structuredContent,
      );
      expect(evidence.evidence_id).toBe(parentId);
      expect(facts.content_count).toBe(
        evidence.normalized_result.contents.length,
      );
    } finally {
      await owner.close();
    }
  },
);
