import { expect, it } from "vitest";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import {
  inspectDesktopApplicationInputSchema,
  type DesktopApplication,
  type DesktopFile,
} from "../../../src/domain/desktopApplication.js";

it("continues filtered desktop files after a large retained diagnostic through MCP", async () => {
  const rootPath = "/fixtures/app";
  const sha256 = "a".repeat(64);
  const file = (index: number, issues: string[], prefix = ""): DesktopFile => {
    const path = `${prefix}file-${index}.dll`;
    return {
      file_id: `dsf_${index.toString(16).padStart(64, "0")}`,
      path,
      local_path: `${rootPath}/${path}`,
      kind: "file",
      bytes: 1,
      identity: null,
      read_status: "examined",
      ranges: [],
      facts: [],
      issues,
    };
  };

  const files = [
    file(0, []),
    file(1, ["x".repeat(ANALYSIS_VIEW_PAGE_BYTES)]),
    file(2, ["last"]),
  ];
  const { max_entries, max_probe_bytes } =
    inspectDesktopApplicationInputSchema.parse({ path: rootPath });
  const report: DesktopApplication = {
    root: {
      path: rootPath,
      canonical_path: rootPath,
      namespace_id: `dsr_${sha256}`,
      identity: { device: "1", inode: "2" },
      snapshot_sha256: sha256,
      identity_scope: "examined-metadata-and-read-ranges",
    },
    files,
    omissions: [],
    candidates: [],
    components: [],
    next_probes: [],
    deferred_probes: [],
    coverage: {
      status: "complete-within-scan",
      entries_examined: files.length,
      files_probed: files.length,
      bytes_read: files.length,
      symlinks_not_followed: 0,
      special_entries_omitted: 0,
      limits: { max_entries, max_probe_bytes },
    },
    limitations: [],
  };

  const { session, client } = await connectRetainedFacts();
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "rea-workflow", name: "REA workflow", version: "1" },
    {
      operation: "inspect_desktop_application",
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
