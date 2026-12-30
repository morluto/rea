import { nodeReconciliationFixture } from "../../../tests/fixtures/nodeRuntimeReconciliation.js";
import { javascriptRuntimeObservationSchema } from "../../domain/javascript/javascriptRuntimeObservation.js";
import { expect, it } from "vitest";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
  evidenceSubjectInput,
} from "../../domain/evidence.js";
import { JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { javascriptRuntimeReconciliationResultSchema } from "../../domain/javascript/javascriptRuntimeReconciliationSchemas.js";
import { electronPageInspectionSchema } from "../../domain/javascript/electronObservation.js";
import {
  electronRuntimeEvidence,
  SOURCE,
} from "../../../tests/fixtures/javascriptRuntimeReconciliation.js";
import { reconcileJavaScriptRuntimeEvidence } from "./JavaScriptRuntimeReconciliationService.js";

const reconcile = (observations: readonly Evidence[]) => {
  const result = reconcileJavaScriptRuntimeEvidence({
    static_layers: JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE.static_layers,
    runtime_observations: observations,
  });
  if (!result.ok) throw result.error;
  const evidence = parseEvidence(result.value.evidence);
  return {
    evidence,
    sources: result.value.sources,
    result: javascriptRuntimeReconciliationResultSchema.parse(
      evidence.normalized_result,
    ),
  };
};

it("stops resolving retained reconciliation sources when the caller cancels mid-request", () => {
  const sources = [
    JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE.static_layers[0]!.analysis,
    electronRuntimeEvidence("/synthetic", SOURCE),
  ];
  const controller = new AbortController();
  const reason = { request: "cancel runtime reconciliation" };
  const looked: string[] = [];
  const result = reconcileJavaScriptRuntimeEvidence(
    {
      static_layers: [
        {
          analysis: {
            kind: "retained-evidence",
            evidence_id: sources[0]!.evidence_id,
          },
        },
      ],
      runtime_observations: [
        { kind: "retained-evidence", evidence_id: sources[1]!.evidence_id },
      ],
    },
    (id) => {
      looked.push(id);
      controller.abort(reason);
      return sources.find(({ evidence_id }) => evidence_id === id);
    },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected cancellation");
  expect(result.error).toBeInstanceOf(AnalysisCancelledError);
  expect(result.error.cause).toBe(reason);
  expect(looked).toHaveLength(1);
});

it("keeps equal runtime payloads at distinct selected endpoints separate through service graph Evidence", () => {
  const first = electronRuntimeEvidence("/synthetic", SOURCE);
  const second = createEvidence(
    evidenceSubjectInput(first.subject),
    first.provider,
    {
      predicateType: first.predicate_type,
      operation: first.operation,
      parameters: {
        ...first.parameters,
        cdp_endpoint: "http://127.0.0.1:9444",
      },
      confidence: first.confidence,
      authority: first.authority,
      result: first.normalized_result,
    },
  );
  const observed = reconcile([first, second]);
  expect(observed.result.graph.coverage).toMatchObject({
    status: "complete",
    truncated: false,
    omitted_count: 0,
  });
  const runtime = observed.result.graph.nodes.filter(
    ({ identity }) => identity.strategy === "runtime-instance",
  );
  expect(runtime).toHaveLength(8);
  expect(new Set(runtime.map(({ node_id }) => node_id)).size).toBe(8);
  expect(
    new Set(
      runtime.map(({ identity }) =>
        identity.strategy === "runtime-instance" ? identity.capture_sha256 : "",
      ),
    ).size,
  ).toBe(1);
  for (const node of runtime) {
    if (node.identity.strategy !== "runtime-instance")
      throw new Error("Expected runtime instance");
    expect([first.evidence_id, second.evidence_id]).toContain(
      node.identity.capture_evidence_id,
    );
    for (const observation of node.observations)
      expect(observation.evidence.evidence_ids).toContain(
        node.identity.capture_evidence_id,
      );
  }
  expect(observed.evidence.parameters.runtime_evidence_ids).toEqual([
    first.evidence_id,
    second.evidence_id,
  ]);
  expect(observed.sources).toContainEqual(first);
  expect(observed.sources).toContainEqual(second);
});

it("preserves attach-limited frame and worker coverage through service graph Evidence", () => {
  const first = electronRuntimeEvidence("/synthetic", SOURCE);
  const inspection = electronPageInspectionSchema.parse(
    first.normalized_result,
  );
  const capture = createEvidence(
    evidenceSubjectInput(first.subject),
    first.provider,
    {
      predicateType: first.predicate_type,
      operation: first.operation,
      parameters: first.parameters,
      confidence: first.confidence,
      authority: first.authority,
      result: {
        ...inspection,
        completeness: {
          ...inspection.completeness,
          status: "attach_limited",
          conditions: ["attach_limited"],
          attach_limited_sections: ["frames", "workers"],
        },
      },
    },
  );
  const { result } = reconcile([capture]);
  const runtime = result.graph.nodes.filter(
    ({ identity }) => identity.strategy === "runtime-instance",
  );
  expect(runtime).toHaveLength(4);
  for (const node of runtime) {
    const partial = node.kind === "frame" || node.kind === "worker";
    const coverage = {
      status: partial ? "partial" : "complete",
      truncated: false,
      omitted_count: partial ? null : 0,
    };
    for (const observation of node.observations)
      expect(observation.evidence.coverage).toMatchObject(coverage);
    for (const edge of result.graph.edges)
      if (
        edge.target_node_id === node.node_id &&
        edge.evidence.authority === "passive-cdp-runtime"
      )
        expect(edge.evidence.coverage).toMatchObject(coverage);
  }
  expect(result.graph.coverage).toMatchObject({
    status: "partial",
    truncated: false,
    omitted_count: null,
  });
});

it("preserves unresolved Inspector target location reason through service Evidence", () => {
  const [base] = nodeReconciliationFixture(false).runtime_observations;
  if (!base) throw new Error("Expected a Node observation");
  const runtime = javascriptRuntimeObservationSchema.parse(
    base.normalized_result,
  );
  const evidence = createEvidence(
    evidenceSubjectInput(base.subject),
    base.provider,
    {
      predicateType: base.predicate_type,
      operation: base.operation,
      parameters: base.parameters,
      authority: base.authority,
      confidence: base.confidence,
      result: {
        ...runtime,
        target: {
          ...runtime.target,
          location: {
            kind: "unresolved",
            reported_url: "file:///operator-selected.js",
            reason: "location-authorization-not-attempted",
          },
        },
      },
    },
  );
  const projected = reconcile([evidence]);
  expect(
    projected.result.graph.nodes.find(
      ({ kind, identity }) =>
        kind === "target" && identity.strategy === "runtime-instance",
    )?.observations[0]?.properties,
  ).toMatchObject({
    reported_url: "file:///operator-selected.js",
    location_kind: "unresolved",
    location_reason: "location-authorization-not-attempted",
  });
});
