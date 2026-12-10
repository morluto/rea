import { expectInspectionHints } from "../../support/mcp/fileInspection.js";
import { expect } from "vitest";
import { BAML_TOOL_CONTRACTS } from "../../../src/contracts/managed/bamlToolContracts.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { bamlDocumentSchema } from "../../../src/domain/managed/baml.js";
import { createServer } from "../../../src/server/createServer.js";
import { baml, bamlDocument, knownType } from "../../fixtures/baml.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";
import {
  testDeliveryEnvironment,
  type TestDelivery,
} from "../../support/completeEvidenceByDefault.js";

const contract = contractNamed(BAML_TOOL_CONTRACTS, "inspect_baml");
const completeEvidenceSchema = contract.outputSchema.safeExtend({
  normalized_result: bamlDocumentSchema,
});

const connect = async (
  mcp: TestMcp,
  delivery: TestDelivery = "completeEvidenceByDefault",
) => {
  const session = createTestBinarySession(() => {
    throw new Error("BAML inspection must not start a deep provider");
  });
  const client = await mcp.connect(
    createServer(
      { kind: "session", session },
      { environment: testDeliveryEnvironment(process.env, delivery) },
    ),
    undefined,
    undefined,
    delivery,
  );
  return { client, session };
};

/** A grid holding `count` named text blocks. */
const gridDocument = (count: number) =>
  bamlDocument(
    baml.attributeInfo(
      0,
      knownType("System.Windows.FrameworkElement"),
      3,
      "Name",
    ),
    baml.elementStart(knownType("System.Windows.Controls.Grid")),
    ...Array.from({ length: count }, (_, index) =>
      Buffer.concat([
        baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
        baml.property(0, `Label${String(index)}`),
        baml.elementEnd(),
      ]),
    ),
    baml.elementEnd(),
  );

const write = (name: string, bytes: Buffer) =>
  createTestTempFile("rea-baml-mcp-", name, bytes);

mcpTest(
  "advertises inspect_baml and decodes the element tree",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp, "budgeted");
    try {
      await expectInspectionHints(client, "inspect_baml");
      const path = await write("main.baml", gridDocument(2));
      const response = await client.callTool({
        name: "inspect_baml",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeEvidenceSchema.parse(response.structuredContent);
      expect(
        evidence.normalized_result.elements.map(({ type, name }) => [
          type,
          name,
        ]),
      ).toEqual([
        ["System.Windows.Controls.Grid", null],
        ["System.Windows.Controls.TextBlock", "Label0"],
        ["System.Windows.Controls.TextBlock", "Label1"],
      ]);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "summarizes a large document by default and retains complete Evidence",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp, "budgeted");
    try {
      const path = await write("large.baml", gridDocument(600));
      const summarized = await client.callTool({
        name: "inspect_baml",
        arguments: { path },
      });
      const summary = contract.outputSchema.parse(
        budgetedSummaryOf(summarized),
      );
      expect(summary.operation).toBe("inspect_analysis_view");
      const view = summary.normalized_result;
      if (!("kind" in view) || view.kind !== "summary")
        throw new Error("Expected the retained BAML summary");
      expect(view).toMatchObject({
        parent_operation: "inspect_baml",
        summary: {
          root_type: "System.Windows.Controls.Grid",
          element_count: 601,
          named_element_count: 600,
        },
      });
      const complete = await client.callTool({
        name: "inspect_baml",
        arguments: { path, detail: "complete" },
      });
      expect(
        completeEvidenceSchema.parse(complete.structuredContent)
          .normalized_result.elements,
      ).toHaveLength(601);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "refuses a document over max_elements and names the budget",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const path = await write("main.baml", gridDocument(3));
      const response = await client.callTool({
        name: "inspect_baml",
        arguments: { path, max_elements: 2 },
      });
      expect(response.isError).toBe(true);
      expect(
        JSON.stringify(response.structuredContent ?? response.content),
      ).toContain("max_elements");
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "reports partial coverage and trailing-byte limitation across complete and summary views",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp, "budgeted");
    try {
      const cleanBytes = gridDocument(1);
      const cleanPath = await write("clean.baml", cleanBytes);
      const trailingPath = await write(
        "trailing.baml",
        Buffer.concat([cleanBytes, Buffer.alloc(16, 0xaa)]),
      );

      const cleanComplete = await client.callTool({
        name: "inspect_baml",
        arguments: { path: cleanPath, detail: "complete" },
      });
      expect(cleanComplete.isError).not.toBe(true);
      const cleanDoc = completeEvidenceSchema.parse(
        cleanComplete.structuredContent,
      ).normalized_result;
      expect(cleanDoc.coverage.status).toBe("complete");
      expect(cleanDoc.limitations).toEqual([]);

      const trailingComplete = await client.callTool({
        name: "inspect_baml",
        arguments: { path: trailingPath, detail: "complete" },
      });
      expect(trailingComplete.isError).not.toBe(true);
      const trailingDoc = completeEvidenceSchema.parse(
        trailingComplete.structuredContent,
      ).normalized_result;
      expect(trailingDoc.coverage.status).toBe("partial");
      expect(trailingDoc.limitations).toEqual([
        "16 byte(s) follow DocumentEnd and were not read.",
      ]);

      const trailingSummary = await client.callTool({
        name: "inspect_baml",
        arguments: { path: trailingPath, detail: "summary" },
      });
      expect(trailingSummary.isError).not.toBe(true);
      const summary = contract.outputSchema.parse(
        trailingSummary.structuredContent,
      );
      if (
        !("kind" in summary.normalized_result) ||
        summary.normalized_result.kind !== "summary"
      )
        throw new Error("Expected retained BAML summary");
      expect(summary.normalized_result.summary.coverage.status).toBe("partial");
      const retained = session.evidenceById(
        summary.normalized_result.parent_evidence_id,
      );
      expect(retained).toBeDefined();
      expect(bamlDocumentSchema.parse(retained?.normalized_result)).toEqual(
        trailingDoc,
      );
      expect(summary.normalized_result.limitations).toEqual([
        "16 byte(s) follow DocumentEnd and were not read.",
      ]);
    } finally {
      await session.close();
    }
  },
);
