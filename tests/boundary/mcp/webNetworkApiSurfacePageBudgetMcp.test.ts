import { afterAll, expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { analysisViewCaptureFixture } from "../../fixtures/analysisView.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";

const validation = createMcpSchemaValidation();
afterAll(() => validation.clear());

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves api-surface groups across %s byte-bounded MCP pages",
  async (mode) => {
    const template = analysisViewCaptureFixture().records[0]!;
    const urls =
      mode === "ordinary"
        ? Array.from(
            { length: 16 },
            (_, idx) =>
              `https://s${String(idx).padStart(2, "0")}.api.test/${"x".repeat(90_000)}`,
          )
        : [
            "https://s0.api.test/head",
            `https://s1.api.test/${"y".repeat(1_150_000)}`,
            "https://s2.api.test/tail",
          ];
    const capture = analysisViewCaptureFixture();
    capture.records = urls.map((url, ordinal) => ({
      ...template,
      ordinal,
      limitations: [],
      reported: {
        request: { method: "GET", url },
        response: { status: 200, content: { mimeType: "application/json" } },
      },
    }));
    capture.total_records = capture.records.length;

    const parent = createEvidence(
      {
        path: capture.artifact.path,
        format: "file",
        sha256: capture.artifact.sha256 ?? "0".repeat(64),
      },
      { id: "api-surface-mcp-test", name: "API Surface MCP", version: "1" },
      {
        predicateType: "rea.analysis",
        operation: "inspect_web_network_capture",
        parameters: {
          path: capture.artifact.path,
          sensitive_value_count: 0,
        },
        result: capture,
      },
    );
    const session = createTestBinarySession(() => {
      throw new Error("selected views must not rerun capture inspection");
    });
    const { client } = await createApplicationMcpHarness({
      session,
      schemaValidator: validation,
    });
    expect(session.recordEvidence(parent).ok).toBe(true);
    const source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    };

    const origins: string[] = [];
    const nextOffsets: Array<number | null> = [];
    const pageSizes: number[] = [];
    const pageBytes: number[] = [];
    let next: number | null = 0;
    while (next !== null) {
      const reply = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source,
          view: { kind: "api-surface", offset: next, limit: 50 },
        },
      });
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      const page = analysisViewResultSchema.parse(
        parseEvidence(reply.structuredContent).normalized_result,
      );
      if (page.kind !== "api-surface") {
        throw new Error(`Expected api-surface page, received ${page.kind}`);
      }
      const bytes = Buffer.byteLength(JSON.stringify(page));
      if (mode === "ordinary") {
        expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      }
      expect(page.coverage.total).toBe(urls.length);
      expect(page.groups.length).toBeGreaterThan(0);
      origins.push(...page.groups.map((group) => group.origin));
      pageSizes.push(page.groups.length);
      pageBytes.push(bytes);
      next = page.coverage.next_offset;
      nextOffsets.push(next);
      expect(nextOffsets.length).toBeLessThanOrEqual(urls.length);
    }

    if (mode === "oversized-singleton") {
      expect(nextOffsets).toEqual([1, 2, null]);
      expect(pageSizes).toEqual([1, 1, 1]);
      expect(pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      expect(pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
      expect(pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      expect(origins).toEqual([
        "https://s0.api.test",
        "https://s1.api.test",
        "https://s2.api.test",
      ]);
    } else {
      expect(nextOffsets).toEqual([11, null]);
      expect(pageSizes).toEqual([11, 5]);
      expect(origins).toEqual(
        Array.from(
          { length: 16 },
          (_, idx) => `https://s${String(idx).padStart(2, "0")}.api.test`,
        ),
      );
    }
  },
);
