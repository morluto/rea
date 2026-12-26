import { expect, it } from "vitest";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import {
  desktopFile,
  desktopFilesReport,
} from "../../fixtures/desktopFilesReport.js";

it("continues filtered desktop files after a large retained diagnostic through MCP", async () => {
  const files = [
    desktopFile(0, []),
    desktopFile(1, ["x".repeat(ANALYSIS_VIEW_PAGE_BYTES)]),
    desktopFile(2, ["last"]),
  ];
  const { session, client } = await connectRetainedFacts();
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "rea-workflow", name: "REA workflow", version: "1" },
    {
      operation: "inspect_desktop_application",
      parameters: {},
      result: desktopFilesReport(files),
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
          kind: "desktop-application",
          collection: "files",
          has_issues: true,
          offset,
          limit: 3,
        },
      }),
    );
    const page = analysisViewResultSchema.parse(evidence.normalized_result);
    expect(page).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      coverage: { total: 2, next_offset: offset === 0 ? 1 : null },
      items: [
        {
          file_id: files[offset + 1]!.file_id,
          issues: files[offset + 1]!.issues,
        },
      ],
    });
  };
  await read(0);
  await read(1);
});
