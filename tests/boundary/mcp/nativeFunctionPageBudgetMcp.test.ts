import { afterAll, expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { ghidraFunctionDossier } from "../../../src/domain/ghidraValues.fixture.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";

const validation = createMcpSchemaValidation();
afterAll(() => validation.clear());

const ART_SHA = "b".repeat(64);

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves native function facet rows across %s byte-bounded MCP pages",
  async (mode) => {
    const assembly =
      mode === "ordinary"
        ? Array.from(
            { length: 16 },
            (_, idx) =>
              `0x${(0x401000 + idx * 4).toString(16)}: MOV_${String(idx)} ${"X".repeat(90_000)}`,
          )
        : [
            "0x401000: NOP",
            `0x401004: BIG ${"x".repeat(1_150_000)}`,
            "0x401008: RET",
          ];
    const comments =
      mode === "ordinary"
        ? Array.from({ length: 16 }, (_, idx) => ({
            address: `0x${(0x401000 + idx * 4).toString(16)}`,
            kind: "comment" as const,
            text: `note_${String(idx)}_${"c".repeat(90_000)}`,
          }))
        : [
            { address: "0x401000", kind: "comment" as const, text: "head" },
            {
              address: "0x401004",
              kind: "comment" as const,
              text: `big_${"y".repeat(1_150_000)}`,
            },
            { address: "0x401008", kind: "inline" as const, text: "tail" },
          ];
    const dossier = {
      ...functionDossierSchema.parse(ghidraFunctionDossier()),
      assembly,
      comments,
    };
    const parent = createEvidence(
      { path: "/tmp/native-mcp.bin", format: "file", sha256: ART_SHA },
      { id: "native-fn-mcp-test", name: "Native Fn MCP", version: "1" },
      {
        predicateType: "rea.analysis",
        operation: "analyze_function",
        parameters: { procedure: dossier.procedure.address },
        result: dossier,
      },
    );
    const session = createTestBinarySession(() => {
      throw new Error("selected views must not rerun native analysis");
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

    for (const [facet, expected] of [
      ["assembly", assembly],
      ["comments", comments],
    ] as const) {
      const collected: unknown[] = [];
      const nextOffsets: Array<number | null> = [];
      const pageSizes: number[] = [];
      const pageBytes: number[] = [];
      let next: number | null = 0;
      while (next !== null) {
        const reply = await client.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source,
            view: { kind: "native", facet, offset: next, limit: 64 },
          },
        });
        expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
        const page = analysisViewResultSchema.parse(
          parseEvidence(reply.structuredContent).normalized_result,
        );
        if (page.kind !== "native" || page.view.facet !== facet) {
          throw new Error(`Expected native ${facet} page`);
        }
        if (!Array.isArray(page.item)) {
          throw new Error(`Expected array items on native ${facet} page`);
        }
        const items = page.item;
        const bytes = Buffer.byteLength(JSON.stringify(page), "utf8");
        if (mode === "ordinary") {
          expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
        }
        expect(page.coverage.total).toBe(expected.length);
        expect(items.length).toBeGreaterThan(0);
        collected.push(...items);
        pageSizes.push(items.length);
        pageBytes.push(bytes);
        next = page.coverage.next_offset;
        nextOffsets.push(next);
        expect(nextOffsets.length).toBeLessThanOrEqual(expected.length);
      }
      if (mode === "oversized-singleton") {
        expect(nextOffsets).toEqual([1, 2, null]);
        expect(pageSizes).toEqual([1, 1, 1]);
        expect(pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
        expect(pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
        expect(pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      } else {
        expect(nextOffsets).toEqual([11, null]);
        expect(pageSizes).toEqual([11, 5]);
      }
      expect(collected).toEqual(expected);
    }
  },
);
