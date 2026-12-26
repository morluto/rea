import { expect, it, onTestFinished, vi } from "vitest";
import type { SourceToBundleComparisonResult } from "../../../src/domain/javascript/sourceToBundleComparisonSchemas.js";
import * as viewRows from "../../../src/domain/analysisView/selectViewRows.js";
import { readSourceToBundleReport } from "../../../src/domain/analysisView/sourceToBundleReport.js";
import type { AnalysisViewParent } from "../../../src/domain/analysisView/analysisViewParent.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { freezeOwnedJsonTreeSnapshot } from "../../../src/domain/immutableJson.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const digest = (index: number) => index.toString(16).padStart(64, "0");

const comparisonReport = (
  mappingCount: number,
  candidatesPerMapping = 1,
): SourceToBundleComparisonResult => {
  const sha256 = "a".repeat(64);
  const items: SourceToBundleComparisonResult["items"] = Array.from(
    { length: mappingCount },
    (_, index) => {
      const source_path = `src/module-${index}.js`;
      const candidates: SourceToBundleComparisonResult["items"][number]["candidates"] =
        Array.from({ length: candidatesPerMapping }, (_, candidate) => ({
          current_node_id: `jag_node_${digest(index * candidatesPerMapping + candidate)}`,
          current_node_kind: "javascript-module",
          score: 50,
          confidence: "high",
          signals: [
            {
              kind: "source-map-original-path",
              weight: 50,
              source_value: source_path,
              current_values: [`dist/module-${index}.js`],
            },
          ],
        }));
      return {
        mapping_id: `stbc_item_${digest(index)}`,
        source_path,
        source_sha256: sha256,
        source_language: "javascript",
        status: "modified",
        confidence: "high",
        current_node_ids: candidates.map(
          ({ current_node_id }) => current_node_id,
        ),
        candidates,
        limitations: [],
      };
    },
  );
  return {
    comparison_id: `stbc_${sha256}`,
    reference: { root_sha256: sha256, inventory_state: "complete" },
    application: {
      evidence_id: `ev_${sha256}`,
      graph_id: `jag_${sha256}`,
      root_artifact_sha256: sha256,
    },
    scoring: {
      algorithm: "rea-source-to-bundle-signals",
      minimum_candidate_score: 20,
      weights: [],
    },
    summary: {
      unchanged: 0,
      modified: mappingCount,
      removed: 0,
      split: 0,
      merged: 0,
      duplicated: 0,
      unknown: 0,
    },
    items,
    unmapped_current_node_ids: [],
    coverage: {
      status: "complete-within-inputs",
      reference_inventory_state: "complete",
      application_graph_status: "complete",
      retained_source_files: mappingCount,
      retained_application_nodes: mappingCount * candidatesPerMapping,
      candidate_evaluations: mappingCount * candidatesPerMapping,
    },
    evidence_links: [`ev_${sha256}`],
    limitations: [],
  };
};

const comparisonEvidence = (report: SourceToBundleComparisonResult) =>
  createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    {
      id: "source-comparison-fixture",
      name: "Source comparison fixture",
      version: "1",
    },
    {
      operation: "compare_source_to_bundle",
      predicateType: "rea.source-to-bundle-comparison",
      parameters: {},
      result: report,
    },
  );

it("interrupts validation inside a dense retained mapping and checks it again on retry", () => {
  const count = 520;
  const report = comparisonReport(1, count);
  const mapping = report.items[0]!;
  const normalizedResult = freezeOwnedJsonTreeSnapshot({
    ...report,
    items: [
      {
        ...mapping,
        current_node_ids: [],
        candidates: mapping.candidates.map((candidate, index) =>
          index === count - 1 ? { ...candidate, score: "invalid" } : candidate,
        ),
      },
    ],
  });
  const parent = {
    evidenceId: `ev_${digest(0)}`,
    operation: "compare_source_to_bundle",
    predicateType: "rea.source-to-bundle-comparison",
    normalizedResult,
    sealedResult: true,
    limitations: [],
  };
  const interrupted = readSourceToBundleReport(parent);
  for (let step = 0; step < 4; step++)
    expect(interrupted.next().done).toBe(false);
  interrupted.return(undefined as never);

  const read = (source: AnalysisViewParent) => {
    const validation = readSourceToBundleReport(source);
    let step = validation.next();
    while (!step.done) step = validation.next();
    return step.value;
  };
  expect(read(parent)).toMatchObject({
    ok: false,
    error: {
      issues: [
        {
          path: [
            "source",
            "normalized_result",
            "items",
            0,
            "candidates",
            count - 1,
            "score",
          ],
        },
      ],
    },
  });
  const valid = freezeOwnedJsonTreeSnapshot(report);
  const validParent = { ...parent, normalizedResult: valid };
  const first = read(validParent);
  expect(first.ok && first.value).toBe(valid);
  expect(readSourceToBundleReport(validParent).next()).toEqual({
    done: true,
    value: first,
  });
});

it.each(["mappings", "candidates"] as const)(
  "interrupts the retained source-to-bundle %s scan",
  async (collection) => {
    const { client, session } = await createApplicationMcpHarness();
    const count = 520;
    const report = comparisonReport(count);
    const parent = comparisonEvidence(report);
    expect(session.recordEvidence(parent).ok).toBe(true);
    const source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    };
    const view = { kind: "source-to-bundle", collection, limit: 1 };
    const request = {
      name: "inspect_analysis_view",
      arguments: { source, view: { ...view, statuses: ["modified"] } },
    };
    const warm = await client.callTool({
      name: request.name,
      arguments: { source, view },
    });
    expect(warm.isError, JSON.stringify(warm)).not.toBe(true);
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const originalIds = recordIds();
    const original = session.evidenceForAnalysis(parent.evidence_id);
    expect(original).toBeDefined();

    const controller = new AbortController();
    const reason = new Error("cancel retained comparison scan");
    const queued = phaseArrival();
    const dispatched = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const matchFields = viewRows.matchingViewFields;
    let visited = 0;
    const matching = vi
      .spyOn(viewRows, "matchingViewFields")
      .mockImplementationOnce((filters) => {
        const matches = matchFields(filters);
        if (matches === undefined) throw new Error("Expected a filtered page");
        return (row) => {
          visited++;
          if (visited === 1) {
            setImmediate(() => {
              controller.abort(reason);
              dispatched.arrive();
            });
            queued.arrive();
          }
          return matches(row);
        };
      });
    onTestFinished(() => {
      controller.abort();
      matching.mockRestore();
      observed.restore();
    });
    const pending = client
      .callTool(request, { signal: controller.signal })
      .then(
        () => "fulfilled",
        (error: unknown) => error,
      );
    await queued.reached(pending, "queue retained comparison cancellation");
    const waiting = new Promise<never>(() => undefined);
    await dispatched.reached(
      waiting,
      "dispatch retained comparison cancellation",
    );
    const outcome = await pending;
    await observed.settled(waiting, "cancelled retained comparison scan");
    expect.soft(visited).toBeGreaterThan(0);
    expect.soft(visited).toBeLessThan(count);
    expect.soft(outcome).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    expect.soft(observed.replies).toEqual([]);
    expect.soft(recordIds()).toEqual(originalIds);
    expect(session.evidenceForAnalysis(parent.evidence_id)).toBe(original);
    matching.mockRestore();
    observed.restore();

    await expect(client.ping()).resolves.toEqual({});
    for (const offset of [0, 1]) {
      const reply = await client.callTool({
        name: request.name,
        arguments: {
          source,
          view: { ...request.arguments.view, offset },
        },
      });
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      expect(
        parseEvidence(reply.structuredContent).normalized_result,
      ).toMatchObject({
        parent_evidence_id: parent.evidence_id,
        items: [
          {
            mapping_id: report.items[offset]?.mapping_id,
            source_index: offset,
            ...(collection === "candidates" ? { candidate_index: 0 } : {}),
          },
        ],
        coverage: { total: count, next_offset: offset + 1 },
      });
    }
  },
);
