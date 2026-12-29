import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, vi } from "vitest";
import { z } from "zod";

import { interfaceBuilderAnalysisSchema } from "../../../src/domain/apple/interfaceBuilderGraph.js";
import * as records from "../../../src/domain/apple/interfaceBuilderKeyedArchive.js";
import { DirectoryArtifactReader } from "../../../src/resources/index.js";
import { phaseGate, settledCause } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { writeInterfaceBuilderBundle } from "../../fixtures/interfaceBuilderBundle.js";
import { evidenceOf } from "../../fixtures/mcpEvidenceEnvelope.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { openArtifactTarget } from "../../support/mcp/artifactSession.js";

const summarySchema = z.object({
  kind: z.literal("summary"),
  parent_evidence_id: z.string(),
  summary: z.object({
    documents: z.array(z.unknown()),
    available_counts: z.object({
      nodes: z.number(),
      edges: z.number(),
      coverage: z.number(),
    }),
  }),
});
const pageSchema = z.object({
  kind: z.literal("interface-builder"),
  items: z.array(z.unknown()),
  coverage: z.object({ next_offset: z.number().nullable() }),
});

const fixtureApp = async (): Promise<string> => {
  const app = join(
    await createTestTempDirectory("rea-ib-summary-mcp-"),
    "Fixture.app",
  );
  const resources = await writeInterfaceBuilderBundle(
    app,
    "Fixture",
    "<plist><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>",
  );
  const nib = await readFile(
    join(process.cwd(), "tests/fixtures/interface-builder/UIKitOutlet.xml"),
  );
  await writeFile(join(resources, "Main.nib"), nib);
  await writeFile(join(resources, "Second.nib"), nib);
  return app;
};

mcpTest(
  "stops reading Interface Builder hierarchy entries when the MCP caller cancels",
  async ({ mcp, onTestFinished }) => {
    const app = join(
      await createTestTempDirectory("rea-ib-hierarchy-cancel-"),
      "Fixture.app",
    );
    const resources = await writeInterfaceBuilderBundle(
      app,
      "Fixture",
      "<plist><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>",
    );
    const ids = Array.from(
      { length: 768 },
      (_, index) => `fixture-view-${index}`,
    );
    const rows = ids
      .map((id) => `<dict><key>objectID</key><string>${id}</string></dict>`)
      .join("");
    await writeFile(
      join(resources, "Main.nib"),
      `<plist><dict><key>com.apple.ibtool.document.hierarchy</key><array>${rows}</array></dict></plist>`,
    );
    const client = await openArtifactTarget(mcp, onTestFinished, app);
    const request = {
      name: "decode_interface_builder",
      arguments: { detail: "summary" },
    };
    const controller = new AbortController();
    const reason = new Error("cancel Interface Builder hierarchy");
    const targets = new Set(ids);
    const visited = new Set<string>();
    const firstString = records.firstString;
    const scan = vi
      .spyOn(records, "firstString")
      .mockImplementation((...args) => {
        const value = firstString(...args);
        if (value !== null && targets.has(value)) {
          if (visited.size === 0) setImmediate(() => controller.abort(reason));
          visited.add(value);
        }
        return value;
      });
    const closeGate = phaseGate();
    const originalClose = DirectoryArtifactReader.prototype.close;
    let held = false;
    const close = vi
      .spyOn(DirectoryArtifactReader.prototype, "close")
      .mockImplementation(async function (this: DirectoryArtifactReader) {
        if (visited.size > 0 && !held) {
          held = true;
          await closeGate.hold();
        }
        await originalClose.call(this);
      });
    const observed = observeToolCall(request.name, { kind: "none" });
    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    const server = new Promise<never>(() => undefined);
    try {
      await closeGate.reached(server, "Interface Builder reader close");
      await observed.cancelled(server, "Interface Builder cancellation");
      expect(await pending).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      expect.soft(visited.size).toBeLessThan(ids.length);
      closeGate.release();
      await observed.settled(server, "Interface Builder handler settled");
      expect(observed.replies).toEqual([]);
    } finally {
      controller.abort();
      closeGate.release();
      close.mockRestore();
      scan.mockRestore();
      observed.restore();
    }
    await expect(client.ping()).resolves.toEqual({});
    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    const report = evidenceOf(summarySchema).parse(
      retry.structuredContent,
    ).normalized_result;
    expect(report.summary.available_counts).toMatchObject({
      nodes: ids.length + 1,
      edges: ids.length,
    });
  },
);

mcpTest(
  "retains omitted-archive coverage and source truncation on Interface Builder pages",
  async ({ mcp, onTestFinished }) => {
    const app = await fixtureApp();
    await symlink(
      "unexamined",
      join(app, "Contents", "Resources", "Linked.nib"),
    );
    const client = await openArtifactTarget(mcp, onTestFinished, app);
    const decoded = await client.callTool({
      name: "decode_interface_builder",
      arguments: { detail: "summary" },
    });
    expect(decoded.isError, JSON.stringify(decoded.content)).not.toBe(true);
    const summary = evidenceOf(summarySchema).parse(
      decoded.structuredContent,
    ).normalized_result;
    const paged = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: summary.parent_evidence_id,
        },
        view: { kind: "interface-builder", collection: "coverage" },
      },
    });
    expect(paged.isError, JSON.stringify(paged.content)).not.toBe(true);
    const page = evidenceOf(
      pageSchema.extend({ source_truncated: z.boolean() }),
    ).parse(paged.structuredContent).normalized_result;
    expect(page.source_truncated).toBe(true);
    expect(page.items).toContainEqual(
      expect.objectContaining({
        facet: "archive_decode",
        status: "partial",
        reason: "archive_symlink_not_followed",
        examined: 2,
        omitted: 1,
      }),
    );
  },
);

mcpTest(
  "retains complete Interface Builder Evidence and pages one document's rows",
  async ({ mcp, onTestFinished }) => {
    const app = await fixtureApp();
    const client = await openArtifactTarget(mcp, onTestFinished, app);

    const summarized = await client.callTool({
      name: "decode_interface_builder",
      arguments: { detail: "summary" },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const summary = evidenceOf(summarySchema).parse(
      summarized.structuredContent,
    ).normalized_result;
    const source = {
      kind: "retained-evidence",
      evidence_id: summary.parent_evidence_id,
    };
    const readAll = async (view: {
      collection: "edges" | "nodes";
      document?: string;
    }) => {
      const rows: unknown[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const paged = await client.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source,
            view: { kind: "interface-builder", ...view, offset, limit: 2 },
          },
        });
        expect(paged.isError, JSON.stringify(paged.content)).not.toBe(true);
        const page = evidenceOf(pageSchema).parse(
          paged.structuredContent,
        ).normalized_result;
        rows.push(...page.items);
        expect(rows.length).toBeLessThanOrEqual(
          summary.summary.available_counts[view.collection],
        );
        const nextOffset: number | null = page.coverage.next_offset;
        if (nextOffset !== null) {
          expect(page.items).toHaveLength(2);
          expect(nextOffset).toBe(offset + 2);
        }
        offset = nextOffset;
      }
      return rows;
    };
    const main = "Contents/Resources/Main.nib";
    const edges = await readAll({ collection: "edges" });
    const mainNodes = await readAll({ collection: "nodes", document: main });

    const complete = await client.callTool({
      name: "decode_interface_builder",
      arguments: {},
    });
    expect(complete.isError, JSON.stringify(complete.content)).not.toBe(true);
    const full = evidenceOf(interfaceBuilderAnalysisSchema).parse(
      complete.structuredContent,
    );
    expect(full.parameters).not.toHaveProperty("detail");
    const report = full.normalized_result;
    expect(report.documents).toHaveLength(2);
    expect(summary.parent_evidence_id).toBe(full.evidence_id);
    expect(summary.summary.documents).toEqual(report.documents);
    expect(summary.summary.available_counts).toEqual({
      nodes: report.graph.nodes.length,
      edges: report.graph.edges.length,
      coverage: report.graph.coverage.length,
    });
    expect(edges).toEqual(report.graph.edges);
    const expectedMainNodes = report.graph.nodes.filter(({ evidence }) =>
      evidence.some(({ artifact_path }) => artifact_path === main),
    );
    expect(expectedMainNodes.length).toBeGreaterThan(0);
    expect(expectedMainNodes.length).toBeLessThan(report.graph.nodes.length);
    expect(mainNodes).toEqual(expectedMainNodes);

    const unknownDocument = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source,
        view: {
          kind: "interface-builder",
          collection: "nodes",
          document: "Contents/Resources/Missing.nib",
        },
      },
    });
    expect(parseMcpToolError(unknownDocument)).toMatchObject({
      error: { code: "invalid_request" },
    });
  },
);
