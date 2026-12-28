import { expect, it } from "vitest";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { nativeRawLoadImageFixture } from "../../fixtures/nativeLoadImage.js";
it("preserves relocation source indices across a filtered oversized MCP page", async () => {
  const report = nativeRawLoadImageFixture();
  const symbol = "x".repeat(1_200_000);
  report.observations.relocations = [symbol, "unselected", "last"].map(
    (symbol, index) => ({
      address: "ram:0x" + (0x400000 + 4 * index).toString(16),
      segment: null,
      offset: null,
      status: "APPLIED",
      type: 1,
      symbol,
      values: [index],
      original_bytes_hex: null,
      memory_bytes_hex: null,
    }),
  );

  const { session, client } = await connectRetainedFacts();
  const parent = createEvidence(
    {
      path: "/fixtures/image.bin",
      sha256: report.target_sha256,
      format: "file",
    },
    { id: "rea-workflow", name: "REA workflow", version: "1" },
    {
      operation: "inspect_native_load_image",
      parameters: {},
      result: report,
      confidence: "derived",
      limitations: [],
    },
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const read = async (offset: number) => {
    const evidence = parseEvidence(
      await callStructured(client, "inspect_analysis_view", {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: {
          kind: "native-load-image",
          collection: "relocations",
          indices: [2, 0, 2],
          fields: ["symbol"],
          offset,
          limit: 3,
        },
      }),
    );
    const page = analysisViewResultSchema.parse(evidence.normalized_result);
    expect(page).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      coverage: { total: 2, next_offset: offset === 0 ? 1 : null },
      items: {
        rows: [
          {
            source_index: offset * 2,
            record: { symbol: offset === 0 ? symbol : "last" },
          },
        ],
      },
    });
  };
  await read(0);
  await read(1);
});
