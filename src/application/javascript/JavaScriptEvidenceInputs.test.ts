import {
  fileIdentity,
  fileSubjectDisplay,
  fileSubjectTarget,
} from "../../../tests/fixtures/evidenceSubject.js";
import { expect, it, vi } from "vitest";

import type { Result } from "../../domain/result.js";
import type { EvidenceWorkflowExecution } from "../investigation/EvidenceWorkflowExecution.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import { createJavaScriptApplicationGraph } from "../../domain/javascript/javascriptApplicationGraph.js";
import { createJavaScriptSemanticGraph } from "../../domain/javascript/javascriptSemanticGraph.js";
import { javascriptApplicationAnalysisResultSchema } from "../../domain/javascript/javascriptApplicationAnalysis.js";
import {
  JAVASCRIPT_APPLICATION_VERSION_COMPARISON_EXAMPLE,
  JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
} from "../../contracts/javascript/javascriptApplicationWorkflowExamples.js";
import { JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import {
  compareApplicationVersionsEvidence,
  traceApplicationFeatureEvidence,
} from "./JavaScriptApplicationWorkflowService.js";
import { reconcileJavaScriptRuntimeEvidence } from "./JavaScriptRuntimeReconciliationService.js";
import { traceJavaScriptSemanticsEvidence } from "./JavaScriptSemanticTraceService.js";
import { inspectAnalysisView } from "../analysisView/AnalysisViewService.js";

const unobservedProperty = {
  seed: { kind: "property", name: "unobserved" },
  direction: "ownership",
} as const;

const lookupFor = (sources: readonly Evidence[]) => {
  const records = new Map(
    sources.map((record) => [record.evidence_id, record]),
  );
  return (id: string) => records.get(id);
};

const expectEquivalent = <T extends EvidenceWorkflowExecution>(
  inline: Result<T, unknown>,
  retained: Result<T, unknown>,
) => {
  if (!inline.ok) throw inline.error;
  if (!retained.ok) throw retained.error;
  expect(retained.value.evidence.evidence_id).toBe(
    inline.value.evidence.evidence_id,
  );
  return { resolved: retained.value, original: inline.value };
};

const reference = ({ evidence_id }: Evidence) => ({
  kind: "retained-evidence" as const,
  evidence_id,
});

it("keeps a static trace subject unknown when legacy graph root evidence is omitted", () => {
  const original = JAVASCRIPT_FEATURE_TRACE_EXAMPLE.application;
  const result = javascriptApplicationAnalysisResultSchema.parse(
    original.normalized_result,
  );
  const { graph_id: _graphId, ...graphInput } = result.graph;
  const graph = createJavaScriptApplicationGraph({
    ...graphInput,
    nodes: graphInput.nodes.filter(({ kind }) => kind !== "artifact"),
    root_node_ids: graphInput.nodes
      .filter(({ kind }) => kind === "javascript-asset")
      .map(({ node_id }) => node_id),
    edges: [],
  });
  const { graph_id: _semanticId, ...semanticInput } = result.semantic_graph;
  const semanticGraph = createJavaScriptSemanticGraph({
    ...semanticInput,
    application_graph_id: graph.graph_id,
  });
  const legacy = createEvidence(
    fileSubjectTarget(original.subject),
    original.provider,
    {
      operation: original.operation,
      predicateType: original.predicate_type,
      parameters: original.parameters,
      result: { ...result, graph, semantic_graph: semanticGraph },
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  const trace = traceApplicationFeatureEvidence({
    ...JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
    application: legacy,
  });
  if (!trace.ok) throw trace.error;
  expect(trace.value.evidence.subject.identity.kind).toBe("unknown");
});

const nativeObservation = (address: string) =>
  createEvidence(
    { path: "/example/addon.node", sha256: "e".repeat(64), format: "elf" },
    { id: "fixture", name: "Native fixture", version: "1" },
    { operation: "procedure_info", parameters: { address }, result: {} },
  );

const native = nativeObservation("0x1000");

it("preserves the verified application subject in both trace workflows", async () => {
  const original = JAVASCRIPT_FEATURE_TRACE_EXAMPLE.application;
  const application = createEvidence(
    {
      path: fileSubjectDisplay(original.subject).local_path,
      sha256: fileIdentity(original.subject).sha256,
      format: fileIdentity(original.subject).format,
      architecture: "x86_64",
      name: "caller-selected-name",
    },
    original.provider,
    {
      operation: original.operation,
      predicateType: original.predicate_type,
      parameters: original.parameters,
      result: original.normalized_result,
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  const feature = traceApplicationFeatureEvidence({
    ...JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
    application,
  });
  const semantic = traceJavaScriptSemanticsEvidence({
    application,
    query: unobservedProperty,
  });
  if (!feature.ok) throw feature.error;
  if (!semantic.ok) throw semantic.error;
  expect(feature.value.evidence.subject).toEqual(application.subject);
  expect(semantic.value.evidence.subject).toEqual(application.subject);
  const view = await inspectAnalysisView({
    source: { kind: "inline", evidence: feature.value.evidence },
    view: { kind: "summary" },
  });
  if (!view.ok) throw view.error;
  expect(view.value.subject).toEqual(application.subject);
});

it("does not attribute a multi-source reconciliation graph to its envelope subject", () => {
  const original =
    JAVASCRIPT_APPLICATION_VERSION_COMPARISON_EXAMPLE.input.right;
  const reconciliation = createEvidence(
    { path: "/other/artifact", sha256: "f".repeat(64), format: "file" },
    original.provider,
    {
      operation: original.operation,
      predicateType: original.predicate_type,
      parameters: original.parameters,
      result: original.normalized_result,
      confidence: "inferred",
      authority: "analyst-inference",
      evidenceLinks: original.evidence_links,
    },
  );
  const result = traceApplicationFeatureEvidence({
    ...JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
    application: reconciliation,
  });
  if (!result.ok) throw result.error;
  expect(result.value.evidence.subject.identity.kind).toBe("unknown");
});

it("resolves feature native arrays without changing source identity or unknowns", () => {
  const input = {
    ...JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
    native_observations: [native],
  };
  const inline = traceApplicationFeatureEvidence(input);
  const lookup = vi.fn(lookupFor([input.application, native]));
  const retained = traceApplicationFeatureEvidence(
    {
      ...input,
      application: reference(input.application),
      native_observations: [reference(native)],
    },
    lookup,
  );
  const { resolved, original } = expectEquivalent(inline, retained);
  expect(resolved.result).toEqual(original.result);
  expect(resolved.sources.map(({ evidence_id }) => evidence_id)).toEqual([
    input.application.evidence_id,
    native.evidence_id,
  ]);
  expect(lookup).toHaveBeenCalledTimes(2);
});

it("preserves native Evidence on each side while resolving a shared ID once", () => {
  const { left, right } =
    JAVASCRIPT_APPLICATION_VERSION_COMPARISON_EXAMPLE.input;
  const leftNative = nativeObservation("0x1100");
  const rightNative = nativeObservation("0x1200");
  const inline = compareApplicationVersionsEvidence({
    left,
    right,
    left_native_observations: [leftNative, native],
    right_native_observations: [rightNative, native],
  });
  const records = [left, right, leftNative, rightNative, native];
  const lookup = vi.fn(lookupFor(records));
  const retained = compareApplicationVersionsEvidence(
    {
      left: reference(left),
      right: reference(right),
      left_native_observations: [reference(leftNative), reference(native)],
      right_native_observations: [reference(rightNative), reference(native)],
    },
    lookup,
  );
  const { resolved, original } = expectEquivalent(inline, retained);
  expect(resolved.result).toEqual(original.result);
  expect(resolved.evidence.parameters).toMatchObject({
    left_evidence_id: left.evidence_id,
    right_evidence_id: right.evidence_id,
    left_native_evidence_ids: [leftNative.evidence_id, native.evidence_id],
    right_native_evidence_ids: [rightNative.evidence_id, native.evidence_id],
  });
  const ids = records.map(({ evidence_id }) => evidence_id).sort();
  expect(lookup.mock.calls.flat().sort()).toEqual(ids);
  expect(
    new Set(resolved.sources.map(({ evidence_id }) => evidence_id)),
  ).toEqual(new Set(ids));
});

it("resolves nested static layers and runtime arrays before source-owned reconciliation", () => {
  const input = JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE;
  const records = [
    ...input.static_layers.map(({ analysis }) => analysis),
    ...input.runtime_observations,
  ];
  const inline = reconcileJavaScriptRuntimeEvidence(input);
  const retained = reconcileJavaScriptRuntimeEvidence(
    {
      ...input,
      static_layers: input.static_layers.map((layer) => ({
        ...layer,
        analysis: reference(layer.analysis),
      })),
      runtime_observations: input.runtime_observations.map(reference),
    },
    lookupFor(records),
  );
  const { resolved } = expectEquivalent(inline, retained);
  expect(resolved.sources.map(({ evidence_id }) => evidence_id).sort()).toEqual(
    records.map(({ evidence_id }) => evidence_id).sort(),
  );
});

it("preserves semantic-trace unknown coverage through retained sources", () => {
  const application = JAVASCRIPT_FEATURE_TRACE_EXAMPLE.application;
  const input = {
    application,
    query: unobservedProperty,
  };
  const inline = traceJavaScriptSemanticsEvidence(input);
  const retained = traceJavaScriptSemanticsEvidence(
    { ...input, application: reference(application) },
    lookupFor([application]),
  );
  const { resolved, original } = expectEquivalent(inline, retained);
  expect(resolved.result).toEqual(original.result);
  expect(resolved.sources).toEqual([application]);
});

it("reports missing nested references before reconciliation without guessing a source", () => {
  const layer = JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE.static_layers[0];
  if (layer === undefined) throw new Error("Expected an application layer");
  const result = reconcileJavaScriptRuntimeEvidence({
    ...JAVASCRIPT_RUNTIME_RECONCILIATION_EXAMPLE,
    static_layers: [{ ...layer, analysis: reference(layer.analysis) }],
  });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "EvidenceIntegrityError",
      reason: "missing",
      evidenceId: layer.analysis.evidence_id,
      diagnostics: { input_path: ["static_layers", 0, "analysis"] },
    },
  });
});

it("honors cancellation before reading any retained graph", () => {
  const controller = new AbortController();
  const reason = { request: "cancel before source resolution" };
  controller.abort(reason);
  const application = JAVASCRIPT_FEATURE_TRACE_EXAMPLE.application;
  const lookup = vi.fn(() => application);
  const result = traceApplicationFeatureEvidence(
    {
      ...JAVASCRIPT_FEATURE_TRACE_EXAMPLE,
      application: reference(application),
    },
    lookup,
    { signal: controller.signal },
  );
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError", cause: reason },
  });
  expect(lookup).not.toHaveBeenCalled();
});
