import { Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { addText } from "../../../src/domain/zip/zipTextMember.fixture.js";
import { z } from "zod";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { rokuPackageSchema } from "../../../src/domain/roku/rokuPackage.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { ROKU_PACKAGE_TOOL_CONTRACTS } from "../../../src/contracts/roku/rokuPackageToolContracts.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { rokuPackageFixture } from "../../../src/roku/RokuPackage.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";
import {
  testDeliveryEnvironment,
  type TestDelivery,
} from "../../support/completeEvidenceByDefault.js";

const rokuContract = contractNamed(
  ROKU_PACKAGE_TOOL_CONTRACTS,
  "inspect_roku_package",
);
const completeRokuEvidenceSchema = rokuContract.outputSchema.safeExtend({
  normalized_result: rokuPackageSchema,
});

const connect = async (
  mcp: TestMcp,
  delivery: TestDelivery = "completeEvidenceByDefault",
) => {
  const session = createTestBinarySession(() => {
    throw new Error("Roku package inspection must not start a deep provider");
  });
  const environment = testDeliveryEnvironment(process.env, delivery);
  const client = await mcp.connect(
    createServer({ kind: "session", session }, { environment }),
    undefined,
    undefined,
    delivery,
  );
  return { client, session };
};

mcpTest(
  "advertises inspect_roku_package and reads the channel manifest",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const advertised = (await client.listTools()).tools.find(
        (tool) => tool.name === "inspect_roku_package",
      );
      expect(advertised?.annotations).toMatchObject({
        readOnlyHint: false,
        idempotentHint: true,
      });
      const root = await createTestTempDirectory("rea-roku-mcp-");
      const path = join(root, "channel.zip");
      await writeFile(path, await rokuPackageFixture());
      const response = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeRokuEvidenceSchema.parse(
        response.structuredContent,
      );
      expect(evidence.normalized_result.identity?.title).toBe("Demo Channel");
      expect(evidence.normalized_result.entry_points).toEqual([
        { name: "Main", path: "source/main.brs", line: 2 },
      ]);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "summarizes a large package by default and retains complete Evidence",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp, "budgeted");
    try {
      const root = await createTestTempDirectory("rea-roku-mcp-");
      const path = join(root, "large.zip");
      const members = Object.fromEntries(
        Array.from({ length: 400 }, (_, index) => [
          `images/generated/tile-${index}.png`,
          "x",
        ]),
      );
      await writeFile(path, await rokuPackageFixture(members));
      const summarized = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path },
      });
      const summary = rokuContract.outputSchema.parse(
        budgetedSummaryOf(summarized),
      );
      expect(summary.operation).toBe("inspect_analysis_view");
      const view = summary.normalized_result;
      if (!("kind" in view) || view.kind !== "summary")
        throw new Error("Expected the retained Roku summary");
      expect(view).toMatchObject({
        parent_operation: "inspect_roku_package",
        summary: {
          identity: { title: "Demo Channel", version: "2.1.00042" },
          component_count: 2,
          function_count: 4,
          network_use_count: 2,
        },
      });
      const chunks: string[] = [];
      let offset = 0;
      for (;;) {
        const response = await client.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source: {
              kind: "retained-evidence",
              evidence_id: view.parent_evidence_id,
            },
            view: { kind: "evidence-json", offset, limit: 2048 },
          },
        });
        expect(response.isError, JSON.stringify(response.content)).not.toBe(
          true,
        );
        const page = z
          .object({
            normalized_result: z.object({
              kind: z.literal("evidence-json"),
              parent_evidence_id: z.literal(view.parent_evidence_id),
              text: z.string(),
              coverage: z.object({ next_offset: z.number().nullable() }),
            }),
          })
          .parse(response.structuredContent).normalized_result;
        chunks.push(page.text);
        if (page.coverage.next_offset === null) break;
        expect(page.coverage.next_offset).toBeGreaterThan(offset);
        offset = page.coverage.next_offset;
      }
      const evidence = completeRokuEvidenceSchema.parse(
        JSON.parse(chunks.join("")),
      );

      expect(evidence.evidence_id).toBe(view.parent_evidence_id);
      expect(evidence.normalized_result.contents).toHaveLength(
        view.summary.content_count,
      );
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "refuses unretained manifest warnings and recovers when the caller raises the limit",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-roku-mcp-budget-");
      const path = join(root, "channel.zip");
      await writeFile(
        path,
        await rokuPackageFixture({ manifest: "bad line\n".repeat(100) }),
      );
      const refused = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path, max_report_bytes: 4096 },
      });
      expect(refused.isError).toBe(true);
      expect(parseMcpToolError(refused).error).toMatchObject({
        details: {
          limit: { parameter: "max_report_bytes", effective_value: 4096 },
        },
      });
      const response = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path, max_report_bytes: 64 * 1024 },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const report = completeRokuEvidenceSchema.parse(
        response.structuredContent,
      ).normalized_result;
      expect(
        report.limitations.filter((line) => line.startsWith("Manifest line ")),
      ).toHaveLength(100);
      const size = Buffer.byteLength(JSON.stringify(report));
      const exact = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path, max_report_bytes: size },
      });
      expect(exact.isError, JSON.stringify(exact.content)).not.toBe(true);
      const short = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path, max_report_bytes: size - 1 },
      });
      expect(short.isError).toBe(true);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "admits an exact finalized helper report size through MCP",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-roku-exact-report-");
      const path = join(root, "helper.zip");
      const writer = new ZipWriter(new Uint8ArrayWriter());
      await addText(writer, "manifest", "title=Minimal\n");
      await addText(writer, "source/helper.brs", "sub Helper()\nend sub\n");
      await writeFile(path, await writer.close());
      const first = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path },
      });
      const report = completeRokuEvidenceSchema.parse(
        first.structuredContent,
      ).normalized_result;
      expect(report.entry_points).toEqual([]);
      expect(report.source_files[0]?.functions).toMatchObject([
        { name: "Helper", end_line: 2 },
      ]);
      const size = Buffer.byteLength(JSON.stringify(report));
      const exact = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path, max_report_bytes: size },
      });
      expect(exact.isError, JSON.stringify(exact.content)).not.toBe(true);
      expect(
        completeRokuEvidenceSchema.parse(exact.structuredContent)
          .normalized_result,
      ).toEqual(report);
      const short = await client.callTool({
        name: "inspect_roku_package",
        arguments: { path, max_report_bytes: size - 1 },
      });
      expect(short.isError).toBe(true);
      expect(parseMcpToolError(short).error).toMatchObject({
        details: {
          limit: { parameter: "max_report_bytes", effective_value: size - 1 },
        },
      });
    } finally {
      await session.close();
    }
  },
);
