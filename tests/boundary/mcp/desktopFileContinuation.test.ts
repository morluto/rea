import { expect, it, onTestFinished, vi } from "vitest";
import { connectRetainedFacts } from "../../fixtures/applicationMcpHarness.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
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

it("stops counting retained desktop diagnostics when an MCP summary is cancelled", async () => {
  const files = Array.from({ length: 520 }, (_, index) =>
    desktopFile(index, ["fixture diagnostic"], "cancel-summary/"),
  );
  const { session, client } = await connectRetainedFacts();
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "rea-workflow", name: "REA workflow", version: "1" },
    {
      operation: "inspect_desktop_application",
      parameters: {},
      result: desktopFilesReport(files),
      confidence: "derived",
    },
  );
  expect(session.recordEvidence(parent).ok).toBe(true);
  const args = {
    source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
    view: { kind: "summary" },
  };
  const request = { name: "inspect_analysis_view", arguments: args };
  const controller = new AbortController();
  const reason = new Error("cancel desktop diagnostic count");
  const queued = phaseArrival();
  const observed = observeToolCall(request.name, { kind: "none" });
  const paths = new Map(files.map(({ file_id, path }) => [file_id, path]));
  const set = Map.prototype.set;
  let visited = 0;
  const fileVisit = vi.spyOn(Map.prototype, "set").mockImplementation(function (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ) {
    if (
      typeof key === "string" &&
      typeof value === "string" &&
      paths.get(key) === value &&
      ++visited === 1
    ) {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    }
    return set.call(this, key, value);
  });
  onTestFinished(() => {
    controller.abort();
    fileVisit.mockRestore();
    observed.restore();
  });

  const pending = client.callTool(request, { signal: controller.signal }).then(
    () => "fulfilled",
    (error: unknown) => error,
  );
  await queued.reached(pending, "cancel during the desktop summary file scan");
  expect(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled(
    new Promise<never>(() => undefined),
    "desktop summary cancellation",
  );
  fileVisit.mockRestore();
  observed.restore();
  expect.soft(visited).toBeLessThan(files.length);
  expect.soft(observed.replies).toEqual([]);
  expect(
    session.recordsForAnalysis().map(({ evidence_id }) => evidence_id),
  ).toEqual([parent.evidence_id]);
  await expect(client.ping()).resolves.toEqual({});

  const summary = parseEvidence(
    await callStructured(client, request.name, args),
  );
  expect(summary.normalized_result).toMatchObject({
    kind: "summary",
    parent_evidence_id: parent.evidence_id,
    summary: {
      available_counts: { files: files.length },
      probe_issues: {
        file_count: files.length,
        issue_count: files.length,
        preview_truncated: true,
        preview: files.slice(0, 2).map((file) => ({
          file_id: file.file_id,
          path_preview: file.path,
          first_issue_preview: "fixture diagnostic",
          issue_count: 1,
        })),
      },
    },
  });
});
