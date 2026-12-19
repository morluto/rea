import { textBytes } from "../../support/mcp/toolResult.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { byteEntropySchema } from "../../../src/domain/native/byteEntropy.js";
import { byteEntropySummaryViewResultSchema } from "../../../src/domain/analysisView/summarySchemas/byteEntropySummarySchema.js";
import type { Client } from "@modelcontextprotocol/client";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { retainedEvidenceReferenceSchema } from "../../../src/domain/evidenceReference.js";
import { jsonObjectSchema } from "../../../src/domain/jsonValue.js";

import { BinaryLayoutService } from "../../../src/application/binaryDiagnostics/BinaryLayoutService.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { ok } from "../../../src/domain/result.js";
import {
  createServer,
  type CreateServerOptions,
} from "../../../src/server/createServer.js";
import { analysisViewLayoutFixture } from "../../fixtures/analysisView.js";
import { BINARY_LAYOUT_TEST_PROVIDER } from "../../fixtures/binaryDiagnostics/layout.js";
import { inspectionTestProvider } from "../../fixtures/binaryDiagnostics/inspectionProvider.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";

const contract = toolContract("analyze_javascript_application");

const connect = async (
  retainsEvidence: boolean,
  options: CreateServerOptions = {},
) => {
  const session = createTestBinarySession(() => {
    throw new Error("JavaScript analysis must not start a deep provider");
  });
  const server = createServer(
    retainsEvidence
      ? { kind: "session", session }
      : {
          kind: "fixed",
          analysis: {
            execute: () => {
              throw new Error("JavaScript analysis must not use a target");
            },
          },
        },
    options,
  );
  const resources: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    for (const resource of resources) await resource.close();
    await session.close();
  });
  const client = await connectFixtureClient(
    server,
    { name: "analysis-summary-detail", version: "1" },
    resources,
  );
  return client;
};

const application = async () => {
  const root = await createTestTempDirectory("rea-summary-detail-");
  await writeFile(
    join(root, "main.js"),
    'import { helper } from "./util.js";\nexport const greet = (name) => helper(name);\n',
  );
  await writeFile(
    join(root, "util.js"),
    "export const helper = (value) => value.toUpperCase();\n",
  );
  return { input_path: root, format: "directory" };
};

const readRetainedView = (
  client: Client,
  evidenceId: string | undefined,
  view: Record<string, unknown>,
) =>
  client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: evidenceId },
      view,
    },
  });

it("returns the summary of complete Evidence retained for later views", async () => {
  const client = await connect(true);
  const input = await application();
  const complete = await client.callTool({
    name: contract.name,
    arguments: { ...input, detail: "complete" },
  });
  expect(complete.isError).not.toBe(true);
  expect(complete.content).toHaveLength(1);
  const completeEvidence = contract.outputSchema.parse(
    complete.structuredContent,
  );
  expect(completeEvidence.operation).toBe("analyze_javascript_application");

  const summary = await client.callTool({
    name: contract.name,
    arguments: { ...input, detail: "summary" },
  });
  expect(summary.isError).not.toBe(true);
  const summaryEvidence = contract.outputSchema.parse(
    summary.structuredContent,
  );
  expect(summaryEvidence).toMatchObject({
    operation: "inspect_analysis_view",
    evidence_links: [completeEvidence.evidence_id],
    normalized_result: {
      kind: "summary",
      parent_evidence_id: completeEvidence.evidence_id,
      parent_operation: "analyze_javascript_application",
    },
  });
  expect(textBytes(summary.content)).toBeLessThan(textBytes(complete.content));

  const routes = contract.examples.find(({ input }) => "view" in input);
  if (routes === undefined) throw new Error("Missing route example");
  const selected = await client.callTool({
    name: contract.name,
    arguments: { ...routes.input, input_path: input.input_path },
  });
  expect(selected.structuredContent).toMatchObject({
    normalized_result: { kind: "javascript-routes" },
  });
  expect(selected.content).toHaveLength(1);

  const modules = await readRetainedView(client, completeEvidence.evidence_id, {
    kind: "page",
    collection: "modules",
    offset: 0,
    limit: 8,
  });
  expect(modules.isError).not.toBe(true);
  expect(modules.structuredContent).toMatchObject({
    normalized_result: {
      kind: "page",
      parent_evidence_id: completeEvidence.evidence_id,
      items: expect.arrayContaining([
        expect.objectContaining({ kind: "javascript-module", path: "main.js" }),
        expect.objectContaining({ kind: "javascript-module", path: "util.js" }),
      ]),
    },
  });
});

const exampleSchema = z.strictObject({
  example: z.strictObject({
    name: z.literal("inspect_analysis_view"),
    arguments: z.strictObject({
      source: retainedEvidenceReferenceSchema,
      view: jsonObjectSchema,
    }),
  }),
});

it("keeps each fact example tied to its parent and source selection", async () => {
  const client = await connect(true);
  const input = await application();
  await writeFile(
    join(input.input_path, "package.json"),
    '{"name":"first","main":"main.js"}',
  );
  const analyze = async (source_paths: string[]) => {
    const reply = await client.callTool({
      name: contract.name,
      arguments: { ...input, detail: "summary", source_paths },
    });
    const receipt = parseEvidence(reply.structuredContent);
    const [text, hint] = reply.content;
    if (text?.type !== "text" || hint?.type !== "text")
      throw new Error("Missing summary or retained example");
    expect(JSON.parse(text.text)).toEqual(reply.structuredContent);
    const { example } = exampleSchema.parse(JSON.parse(hint.text));
    expect(receipt.normalized_result).toMatchObject({
      parent_evidence_id: example.arguments.source.evidence_id,
      summary: { source_selection: { requested_paths: source_paths } },
    });
    expect(example.arguments.source.evidence_id).not.toBe(receipt.evidence_id);
    return { example, receipt };
  };
  const { example, receipt } = await analyze(["package.json", "main.js"]);
  const partial = await analyze(["main.js"]);
  expect(partial.example.arguments.source).not.toEqual(
    example.arguments.source,
  );
  const facts = await client.callTool(example);
  expect(facts.structuredContent).toMatchObject({
    normalized_result: {
      kind: "javascript-facts",
      parent_evidence_id: example.arguments.source.evidence_id,
      rows: [{ properties: { name: "first", main: "main.js" } }],
    },
  });
  const empty = await client.callTool(partial.example);
  expect(empty.structuredContent).toMatchObject({
    normalized_result: {
      parent_evidence_id: partial.example.arguments.source.evidence_id,
      rows: [],
    },
  });
  const viaSummary = await readRetainedView(
    client,
    receipt.evidence_id,
    example.arguments.view,
  );
  expect(viaSummary.structuredContent).toEqual(facts.structuredContent);
  const status = await readRetainedView(
    client,
    example.arguments.source.evidence_id,
    {
      ...example.arguments.view,
      property_keys: ["parse_status", "main_status"],
    },
  );
  expect(status.structuredContent).toMatchObject({
    normalized_result: {
      rows: [
        { properties: { parse_status: "included", main_status: "declared" } },
      ],
    },
  });
  expect(status.structuredContent).not.toHaveProperty(
    "normalized_result.rows.0.properties.name",
  );
  const missing = await readRetainedView(
    client,
    `ev_${"0".repeat(64)}`,
    example.arguments.view,
  );
  expect(missing.isError).toBe(true);
});

it("offers the example only once the reader is loaded on this connection", async () => {
  const client = await connect(true, {
    environment: { REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold" },
  });
  const input = await application();
  const load = async (name: string) => {
    const loaded = await client.callTool({
      name: "discover_tools",
      arguments: { names: [name] },
    });
    expect(loaded.isError).not.toBe(true);
  };
  const summarize = () =>
    client.callTool({
      name: contract.name,
      arguments: { ...input, detail: "summary" },
    });
  await load(contract.name);
  const before = await summarize();
  expect(before.isError).not.toBe(true);
  expect(before.content).toHaveLength(1);
  await load("inspect_analysis_view");
  const after = await summarize();
  expect(after.structuredContent).toEqual(before.structuredContent);
  const hint = after.content[1];
  if (hint?.type !== "text") throw new Error("Missing retained example");
  const { example } = exampleSchema.parse(JSON.parse(hint.text));
  const read = await client.callTool(example);
  expect(read.isError).not.toBe(true);
});

it("omits the retained example when the reader is excluded", async () => {
  const client = await connect(true, {
    environment: { REA_MCP_TOOL_FAMILIES: "electron" },
  });
  const reply = await client.callTool({
    name: contract.name,
    arguments: { ...(await application()), detail: "summary" },
  });
  expect(reply.isError).not.toBe(true);
  expect(reply.content).toHaveLength(1);
});

it("refuses summary detail when the server cannot retain the complete Evidence", async () => {
  const client = await connect(false);
  const failure = parseMcpToolError(
    await client.callTool({
      name: contract.name,
      arguments: { ...(await application()), detail: "summary" },
    }),
  );
  expect(failure.error).toMatchObject({
    code: "capability_unavailable",
    message: expect.stringContaining("detail complete"),
  });
});

it("returns the summary of retained binary layout Evidence", async () => {
  const layout = analysisViewLayoutFixture();
  const client = await connect(true, {
    binaryLayout: new BinaryLayoutService(
      inspectionTestProvider(BINARY_LAYOUT_TEST_PROVIDER, () =>
        Promise.resolve(ok(layout)),
      ),
    ),
  });
  const layoutContract = toolContract("inspect_binary_layout");
  const summary = await client.callTool({
    name: layoutContract.name,
    arguments: { path: layout.artifact.path, detail: "summary" },
  });
  expect(summary.isError).not.toBe(true);
  const evidence = layoutContract.outputSchema.parse(summary.structuredContent);
  expect(evidence).toMatchObject({
    operation: "inspect_analysis_view",
    normalized_result: {
      kind: "summary",
      parent_operation: "inspect_binary_layout",
    },
  });
  const [parentId] = evidence.evidence_links;
  const sections = await readRetainedView(client, parentId, {
    kind: "page",
    collection: "sections",
    offset: 0,
    limit: 8,
  });
  expect(sections.isError).not.toBe(true);
  expect(sections.structuredContent).toMatchObject({
    normalized_result: {
      kind: "page",
      parent_evidence_id: parentId,
      items: [
        expect.objectContaining({
          index: 0,
          name: expect.objectContaining({ display: ".text" }),
        }),
        expect.objectContaining({
          index: 1,
          name: expect.objectContaining({ display: ".text" }),
        }),
        expect.objectContaining({
          index: 2,
          name: expect.objectContaining({ display: ".data" }),
        }),
      ],
    },
  });
});

cliTest(
  "retains complete entropy Evidence, summarizes runs and matches CLI JSON",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-entropy-summary-");
    const path = join(root, "bytes");
    await writeFile(path, Buffer.alloc(65536));
    const client = await connect(true);
    const input = { path, block_size: 256, offset: 7, length: 32769 };
    const complete = await client.callTool({
      name: "inspect_byte_entropy",
      arguments: input,
    });
    expect(complete.isError).not.toBe(true);
    const evidence = parseEvidence(complete.structuredContent);
    const cliResult = await cli.run({
      arguments: [
        "inspect-byte-entropy",
        path,
        "--block-size",
        "256",
        "--offset",
        "7",
        "--length",
        "32769",
        "--json",
      ],
      environment: process.env,
    });
    expect(cliResult.exitCode).toBe(0);
    expect(cliResult.signal).toBeNull();
    const cliEvidence = parseEvidence(cliResult.json);
    expect(cliEvidence.normalized_result).toEqual(evidence.normalized_result);
    expect(cliEvidence.evidence_id).toBe(evidence.evidence_id);
    const summary = await client.callTool({
      name: "inspect_byte_entropy",
      arguments: { ...input, detail: "summary" },
    });
    expect(summary.isError).not.toBe(true);
    const view = byteEntropySummaryViewResultSchema.parse(
      parseEvidence(summary.structuredContent).normalized_result,
    );
    expect(view).toMatchObject({
      parent_evidence_id: evidence.evidence_id,
      summary: {
        file_entropy: 0,
        block_count: 129,
        run_count: 1,
        runs: [{ offset: 7, length: 32769, classification: "low" }],
        top_runs: [{ offset: 7, length: 32769, classification: "low" }],
      },
    });
    const retained = await readRetainedView(client, view.parent_evidence_id, {
      kind: "summary",
    });
    expect(retained.isError).not.toBe(true);
    expect(parseEvidence(retained.structuredContent).normalized_result).toEqual(
      view,
    );
    expect(textBytes(summary.content)).toBeLessThan(
      textBytes(complete.content),
    );
    const blocks = await readRetainedView(client, view.parent_evidence_id, {
      kind: "byte-entropy",
      collection: "blocks",
      offset: 127,
      limit: 4,
    });
    expect(blocks.isError).not.toBe(true);
    const completeReport = byteEntropySchema.parse(evidence.normalized_result);
    expect(
      parseEvidence(blocks.structuredContent).normalized_result,
    ).toMatchObject({
      kind: "byte-entropy",
      parent_evidence_id: evidence.evidence_id,
      entropy: { block_count: 129, run_count: 1 },
      items: completeReport.blocks.slice(127),
      coverage: { examined: 2, total: 129, next_offset: null },
    });
    expect(
      (
        await readRetainedView(client, view.parent_evidence_id, {
          kind: "page",
          collection: "sections",
          offset: 0,
          limit: 1,
        })
      ).isError,
    ).toBe(true);
    const fixed = await connect(false);
    expect(
      (
        await fixed.callTool({
          name: "inspect_byte_entropy",
          arguments: { path, detail: "summary" },
        })
      ).isError,
    ).toBe(true);
  },
);
