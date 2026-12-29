import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../../src/contracts/artifactComparisonExample.js";
import {
  artifactComparisonResultSchema,
  type ArtifactComparisonResult,
} from "../../../src/domain/artifactComparison.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const comparison = (count: number): ArtifactComparisonResult => ({
  status: "changed",
  left_manifest_id: `agm_${"a".repeat(64)}`,
  right_manifest_id: `agm_${"b".repeat(64)}`,
  summary: {
    added: count,
    removed: 0,
    changed: 0,
    unchanged: 0,
    unknown: 0,
    contradiction: 0,
  },
  changes: Array.from({ length: count }, (_, index) => ({
    classification: "added",
    logical_path: `fixtures/item-${index}.txt`,
    dimensions: ["availability"],
    left_occurrence_id: null,
    right_occurrence_id: null,
    left_artifact_id: null,
    right_artifact_id: null,
    evidence_links: [
      ARTIFACT_COMPARISON_EXAMPLE.left.evidence_id,
      ARTIFACT_COMPARISON_EXAMPLE.right.evidence_id,
    ],
  })),
  limitations: [],
});

const parentEvidence = (result: ArtifactComparisonResult) =>
  createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    {
      id: "artifact-comparison-fixture",
      name: "Artifact comparison fixture",
      version: "1",
    },
    {
      operation: "compare_artifacts",
      predicateType: "rea.artifact-comparison",
      parameters: {},
      result,
    },
  );

it("interrupts validation of an explicit comparison summary", async () => {
  const root = await createTestTempDirectory("rea-comparison-summary-");
  const left = join(root, "left");
  const right = join(root, "right");
  const count = 260;
  await mkdir(left);
  await mkdir(right);
  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      writeFile(join(right, `item-${index}.txt`), "fixture"),
    ),
  );

  const { client, session } = await createApplicationMcpHarness();
  const request = {
    name: "compare_artifacts",
    arguments: {
      left: { kind: "path", path: left },
      right: { kind: "path", path: right },
      detail: "summary",
    },
  };
  const controller = new AbortController();
  const reason = new Error("cancel explicit comparison summary");
  const queued = phaseArrival();
  const row = artifactComparisonResultSchema.shape.changes.element;
  const parse = row.safeParse.bind(row);
  const parseRow = vi
    .spyOn(row, "safeParse")
    .mockImplementationOnce((value) => {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
      return parse(value);
    });
  const observed = observeToolCall(request.name, { kind: "none" });
  onTestFinished(() => {
    controller.abort();
    parseRow.mockRestore();
    observed.restore();
  });

  const pending = client.callTool(request, { signal: controller.signal }).then(
    () => "fulfilled",
    (error: unknown) => error,
  );
  await queued.reached(
    pending,
    "queue cancellation during comparison summary validation",
  );
  expect(await pending).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  await observed.settled(
    new Promise<never>(() => undefined),
    "cancelled comparison summary validation",
  );
  const parsedBeforeCancellation = parseRow.mock.calls.length;
  expect.soft(observed.replies).toEqual([]);

  const recorded = session.recordsForAnalysis();
  expect(recorded.map(({ operation }) => operation)).not.toContain(
    "inspect_analysis_view",
  );
  const parent = recorded.find(
    ({ operation }) => operation === "compare_artifacts",
  );
  if (parent === undefined) throw new Error("Missing retained comparison");
  parseRow.mockRestore();
  observed.restore();
  const report = artifactComparisonResultSchema.parse(parent.normalized_result);
  expect(report.summary.added).toBe(count);
  expect.soft(parsedBeforeCancellation).toBeLessThan(report.changes.length);

  await expect(client.ping()).resolves.toEqual({});
  const summary = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  });
  expect(summary.isError, JSON.stringify(summary)).not.toBe(true);
  expect(
    parseEvidence(summary.structuredContent).normalized_result,
  ).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    kind: "summary",
    summary: {
      retained_changes: report.changes.length,
      counts: { added: count },
    },
  });
});

it.each([
  { kind: "summary" },
  { kind: "artifact-comparison", limit: 1 },
] as const)(
  "interrupts validation of a cold retained $kind view",
  async (view) => {
    const session = createTestBinarySession(() => {
      throw new Error("Retained comparison views must not launch a provider");
    });
    const count = 520;
    const parent = parentEvidence(comparison(count));
    expect(session.recordEvidence(parent).ok).toBe(true);
    const lookup = session.evidenceForAnalysis.bind(session);
    const original = lookup(parent.evidence_id);
    expect(original).toBeDefined();
    const rows = artifactComparisonResultSchema.shape.changes.element;
    const fullParse = vi.spyOn(artifactComparisonResultSchema, "safeParse");
    const parseRow = vi.spyOn(rows, "safeParse");
    const controller = new AbortController();
    const reason = new Error("cancel retained artifact comparison validation");
    const queued = phaseArrival();
    const dispatched = phaseArrival();
    let scheduled = false;
    const resolved = vi
      .spyOn(session, "evidenceForAnalysis")
      .mockImplementation((id) => {
        const found = lookup(id);
        if (id === parent.evidence_id && !scheduled) {
          scheduled = true;
          setImmediate(() => {
            controller.abort(reason);
            dispatched.arrive();
          });
          queued.arrive();
        }
        return found;
      });
    const { client } = await createApplicationMcpHarness({ session });
    const source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    };
    const request = {
      name: "inspect_analysis_view",
      arguments: { source, view },
    };
    const observed = observeToolCall(request.name, { kind: "none" });
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const originalIds = recordIds();

    onTestFinished(() => {
      controller.abort();
      resolved.mockRestore();
      fullParse.mockRestore();
      parseRow.mockRestore();
      observed.restore();
    });
    const pending = client
      .callTool(request, { signal: controller.signal })
      .then(
        () => "fulfilled",
        (error: unknown) => error,
      );
    await queued.reached(
      pending,
      "queue cancellation during retained comparison lookup",
    );
    const waiting = new Promise<never>(() => undefined);
    await dispatched.reached(
      waiting,
      "dispatch retained comparison cancellation",
    );
    const outcome = await pending;
    await observed.settled(waiting, "cancelled retained comparison validation");
    expect.soft(fullParse.mock.calls.length).toBe(0);
    expect.soft(parseRow.mock.calls.length).toBeLessThan(count);
    expect.soft(outcome).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    expect.soft(observed.replies).toEqual([]);
    expect.soft(recordIds()).toEqual(originalIds);
    expect(lookup(parent.evidence_id)).toBe(original);
    resolved.mockRestore();
    fullParse.mockRestore();
    parseRow.mockRestore();
    observed.restore();

    await expect(client.ping()).resolves.toEqual({});
    const reply = await client.callTool(request);
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    expect(
      parseEvidence(reply.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      ...(view.kind === "summary"
        ? {
            kind: "summary",
            summary: { retained_changes: count, counts: { added: count } },
          }
        : {
            kind: "artifact-comparison",
            items: [{ logical_path: "fixtures/item-0.txt" }],
            coverage: { total: count, next_offset: 1 },
          }),
    });
  },
);

it.each([
  {
    failure: "an unchanged comparison with changes",
    report: (): ArtifactComparisonResult => ({
      ...comparison(2),
      status: "unchanged",
    }),
    path: ["status"],
  },
  {
    failure: "an invalid row outside the requested page",
    report: (): ArtifactComparisonResult => {
      const report = comparison(2);
      report.changes[1]!.logical_path = "";
      return report;
    },
    path: ["changes", 1, "logical_path"],
  },
])("rejects $failure before returning a page", async ({ report, path }) => {
  const { client, session } = await createApplicationMcpHarness();
  const parent = parentEvidence(report());
  expect(session.recordEvidence(parent).ok).toBe(true);
  const reply = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "artifact-comparison", limit: 1 },
    },
  });
  expect(parseMcpToolError(reply).error.details).toMatchObject({
    issues: [{ path: ["source", "normalized_result", ...path] }],
  });
});
