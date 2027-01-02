import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { rawInventorySchema } from "../../../src/domain/native/rawInventory.js";
import { createServer } from "../../../src/server/createServer.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createSchemaClient } from "../../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";

const connect = async (name: string) => {
  const session = createTestBinarySession(() => {
    throw new Error("No provider needed");
  });
  const server = createServer(
    { kind: "session", session },
    { environment: testDeliveryEnvironment(process.env, "budgeted") },
  );
  const client = createSchemaClient(name);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await session.close();
  });
  return { client, session };
};

const UNITS = 1_000;

const writeBlob = async () => {
  const root = await createTestTempDirectory("rea-raw-inventory-mcp-");
  const path = join(root, "blob.bin");
  const unit = Buffer.alloc(96);
  unit.set([0x1f, 0x8b, 0x08, 0x00]);
  await writeFile(
    path,
    Buffer.concat(Array.from({ length: UNITS }, () => unit)),
  );
  return path;
};

it("lists the tool with a strict schema and bounds an over-budget default result", async () => {
  const path = await writeBlob();
  const { client, session } = await connect("raw-inventory-contract");
  const { ajv, inputSchema, toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_raw_inventory",
  );
  expect(ajv.validate(inputSchema, { path })).toBe(true);
  expect(ajv.validate(inputSchema, { path, surprise: true })).toBe(false);
  for (const budget of ["max_probe_encoded_bytes", "max_probe_decoded_bytes"]) {
    expect(ajv.validate(inputSchema, { path, [budget]: 0 })).toBe(true);
    expect(ajv.validate(inputSchema, { path, [budget]: -1 })).toBe(false);
  }

  const response = await client.callTool(
    { name: "inspect_raw_inventory", arguments: { path } },
    { toolDefinition },
  );
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  const view = analysisViewResultSchema.parse(
    parseEvidence((response.structuredContent as { summary: unknown }).summary)
      .normalized_result,
  );
  if (view.kind !== "summary") throw new Error("Expected a bounded summary");
  expect(view.summary).toMatchObject({
    candidate_count: UNITS,
    probing: { status: expect.any(String) },
  });
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThan(32 * 1024);
  const retained = session.evidenceById(view.parent_evidence_id);
  const report = rawInventorySchema.parse(retained?.normalized_result);
  expect(report.candidates).toHaveLength(UNITS);
});

it("records only the settings the MCP caller sent", async () => {
  const path = await writeBlob();
  const { client } = await connect("raw-inventory-parameters");
  for (const input of [
    { path },
    { path, offset: 0, max_pe_header_distance: 65_536 },
  ]) {
    const reply = await client.callTool({
      name: "inspect_raw_inventory",
      arguments: { ...input, detail: "complete" },
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    expect(parseEvidence(reply.structuredContent).parameters).toEqual(input);
  }
});

it("pages both collections to the complete retained report", async () => {
  const path = await writeBlob();
  const { client } = await connect("raw-inventory-pages");
  const complete = await client.callTool({
    name: "inspect_raw_inventory",
    arguments: { path, detail: "complete" },
  });
  expect(complete.isError, JSON.stringify(complete.content)).not.toBe(true);
  const parent = parseEvidence(complete.structuredContent);
  const report = rawInventorySchema.parse(parent.normalized_result);

  for (const collection of ["candidates", "ranges"] as const) {
    const received: unknown[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const reply = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent.evidence_id,
          },
          view: { kind: "raw-inventory", collection, offset, limit: 500 },
        },
      });
      expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
      const page = analysisViewResultSchema.parse(
        parseEvidence(reply.structuredContent).normalized_result,
      );
      if (page.kind !== "raw-inventory") throw new Error("Expected a page");
      expect(page.coverage.total).toBe(report[collection].length);
      expect(page.raw_inventory.probing).toEqual(report.probing);
      received.push(...page.items);
      offset = page.coverage.next_offset;
    }
    expect(received).toEqual(report[collection]);
  }
});

it("refuses the raw-inventory view on Evidence from another tool", async () => {
  const path = await writeBlob();
  const { client } = await connect("raw-inventory-wrong-parent");
  const parent = await client.callTool({
    name: "inspect_byte_entropy",
    arguments: { path, detail: "complete" },
  });
  const reply = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: {
        kind: "retained-evidence",
        evidence_id: parseEvidence(parent.structuredContent).evidence_id,
      },
      view: { kind: "raw-inventory", collection: "ranges" },
    },
  });
  expect(parseMcpToolError(reply).error).toMatchObject({
    code: "invalid_request",
  });
});
