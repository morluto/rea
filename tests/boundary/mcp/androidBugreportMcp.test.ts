import { expectInspectionHints } from "../../support/mcp/fileInspection.js";
import { androidBugreportSchema } from "../../../src/domain/android/bugreport.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { ANDROID_BUGREPORT_TOOL_CONTRACTS } from "../../../src/contracts/android/androidBugreportToolContracts.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  ANDROID_BUGREPORT_FIXTURE_REPORT,
  ANDROID_BUGREPORT_FIXTURE_TEXT,
  androidBugreportFixture,
} from "../../../src/android/AndroidBugreport.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";

const bugreportContract = contractNamed(
  ANDROID_BUGREPORT_TOOL_CONTRACTS,
  "inspect_android_bugreport",
);
const completeEvidenceSchema = bugreportContract.outputSchema.safeExtend({
  normalized_result: androidBugreportSchema,
});

const session = () =>
  createTestBinarySession(() => {
    throw new Error("Bugreport inspection must not start a deep provider");
  });

const connect = async (mcp: TestMcp) => {
  const owner = session();
  const client = await mcp.connect(
    createServer({ kind: "session", session: owner }),
  );
  return { client, session: owner };
};

const writeFixture = async (
  prefix: string,
  options?: Parameters<typeof androidBugreportFixture>[0],
): Promise<string> => {
  const path = join(await createTestTempDirectory(prefix), "bugreport.zip");
  await writeFile(path, await androidBugreportFixture(options));
  return path;
};

mcpTest(
  "advertises inspect_android_bugreport and indexes the main report",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      await expectInspectionHints(client, "inspect_android_bugreport");
      const path = await writeFixture("rea-bugreport-mcp-");
      const response = await client.callTool({
        name: "inspect_android_bugreport",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeEvidenceSchema.parse(response.structuredContent);
      expect(evidence.normalized_result).toMatchObject({
        format_version: "2.0",
        main_report: {
          path: ANDROID_BUGREPORT_FIXTURE_REPORT,
          selected_by: "main-entry",
        },
        header: { build: "BUILD.1", sdk_version: "36" },
        coverage: { status: "complete" },
      });
      expect(
        evidence.normalized_result.sections.map(({ title }) => title),
      ).toEqual([
        "DUMPSYS CRITICAL",
        "SYSTEM LOG",
        "BLOCKED PROCESS WAIT-CHANNELS",
        "DUMPSYS",
      ]);
      expect(evidence.normalized_result.services).toHaveLength(3);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "returns the inventory with partial coverage when no main report can be selected",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const path = await writeFixture("rea-bugreport-mcp-none-", {
        members: {
          "main_entry.txt": null,
          [ANDROID_BUGREPORT_FIXTURE_REPORT]: null,
        },
      });
      const response = await client.callTool({
        name: "inspect_android_bugreport",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const result = completeEvidenceSchema.parse(
        response.structuredContent,
      ).normalized_result;
      expect(result).toMatchObject({
        main_report: null,
        sections: [],
        coverage: { status: "partial", entries: 7 },
      });
      expect(
        result.limitations.some((line) =>
          line.startsWith("No main report was selected"),
        ),
      ).toBe(true);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "names max_report_bytes and the report's size when the report is larger",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const path = await writeFixture("rea-bugreport-mcp-budget-");
      const required = Buffer.byteLength(ANDROID_BUGREPORT_FIXTURE_TEXT);
      const response = await client.callTool({
        name: "inspect_android_bugreport",
        arguments: { path, max_report_bytes: 64 },
      });
      const { error } = parseMcpToolError(response);
      expect(error).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          limit: {
            control_kind: "parameter",
            parameter: "max_report_bytes",
            effective_value: 64,
            required_value: required,
          },
        },
      });
      const admitted = await client.callTool({
        name: "inspect_android_bugreport",
        arguments: { path, max_report_bytes: required },
      });
      expect(admitted.isError, JSON.stringify(admitted.content)).not.toBe(true);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "summarizes a bugreport over the agent result budget and keeps complete Evidence retained",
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
      const small = await writeFixture("rea-bugreport-mcp-small-");
      const inline = await client.callTool({
        name: "inspect_android_bugreport",
        arguments: { path: small },
      });
      expect(inline.isError, JSON.stringify(inline.content)).not.toBe(true);
      expect(
        completeEvidenceSchema.parse(inline.structuredContent).operation,
      ).toBe("inspect_android_bugreport");

      const sections = Array.from(
        { length: 400 },
        (_, index) =>
          `------ GENERATED SECTION ${String(index).padStart(4, "0")} (cat /proc/${String(index)}/stat) ------\nbody\n------ 0.${String(index).padStart(3, "0")}s was the duration of 'GENERATED SECTION ${String(index).padStart(4, "0")}' ------\n`,
      ).join("");
      const large = await writeFixture("rea-bugreport-mcp-large-", {
        report: `${ANDROID_BUGREPORT_FIXTURE_TEXT}${sections}`,
      });
      const summarized = await client.callTool({
        name: "inspect_android_bugreport",
        arguments: { path: large },
      });
      expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
        true,
      );
      const summary = bugreportContract.outputSchema.parse(
        budgetedSummaryOf(summarized),
      );
      expect(summary).toMatchObject({
        operation: "inspect_analysis_view",
        normalized_result: {
          kind: "summary",
          parent_operation: "inspect_android_bugreport",
          summary: {
            header: { build: "BUILD.1" },
            section_count: 404,
            service_count: 3,
            slowest_sections: expect.arrayContaining([
              expect.objectContaining({ title: "DUMPSYS CRITICAL" }),
            ]),
          },
        },
      });
      const { parent_evidence_id: parentId } = summary.normalized_result as {
        readonly parent_evidence_id: string;
      };
      const complete = await client.callTool({
        name: "inspect_android_bugreport",
        arguments: { path: large, detail: "complete" },
      });
      const evidence = completeEvidenceSchema.parse(complete.structuredContent);
      expect(evidence.evidence_id).toBe(parentId);
      expect(evidence.normalized_result.sections).toHaveLength(404);
    } finally {
      await owner.close();
    }
  },
);
