import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";
import { analysisViewJavaScriptAnalysis } from "../../../tests/fixtures/analysisView.js";
import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { javascriptApplicationAnalysisResultSchema } from "../javascript/javascriptApplicationAnalysis.js";
import { createJavaScriptApplicationGraph } from "../javascript/javascriptApplicationGraph.js";
import { createJavaScriptSemanticGraph } from "../javascript/javascriptSemanticGraph.js";
import { functionDossierSchema } from "../native/functionDossier.js";
import { ghidraFunctionDossier } from "../ghidraValues.fixture.js";
const parentFact = (label: string): string =>
  `${label}: ${"parent fact ".repeat(120)}`.trim();

const javascriptParent = (): {
  parent: AnalysisViewParent;
  facts: readonly string[];
} => {
  const topFact = parentFact("top-level analysis limitation");
  const graphFact = parentFact("application graph limitation");
  const semanticFact = parentFact("semantic graph limitation");
  const base = analysisViewJavaScriptAnalysis();
  const graph = createJavaScriptApplicationGraph({
    schema: "JavaScriptApplicationGraph",
    root_node_ids: base.graph.root_node_ids,
    nodes: base.graph.nodes,
    edges: base.graph.edges,
    coverage: base.graph.coverage,
    limitations: [graphFact],
  });
  const { graph_id: _semanticGraphId, ...semantic } = base.semantic_graph;
  const semanticGraph = createJavaScriptSemanticGraph({
    ...semantic,
    application_graph_id: graph.graph_id,
    limitations: [semanticFact],
  });
  const analysis = javascriptApplicationAnalysisResultSchema.parse({
    ...base,
    limitations: [topFact],
    graph,
    semantic_graph: semanticGraph,
  });
  return {
    parent: {
      predicateType: JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE.predicate_type,
      evidenceId: JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE.evidence_id,
      operation: "analyze_javascript_application",
      normalizedResult: analysis,
      limitations: [topFact],
    },
    facts: [topFact, graphFact, semanticFact],
  };
};

const nativeParent = (): {
  parent: AnalysisViewParent;
  facts: readonly string[];
} => {
  const evidence = parentFact("retained provider limitation");
  const dossierLimitation = parentFact("function dossier limitation");
  const flowLimitation = parentFact("value-flow limitation");
  const base = functionDossierSchema.parse(ghidraFunctionDossier());
  const dossier = functionDossierSchema.parse({
    ...base,
    limitations: [dossierLimitation],
    native_value_flow: {
      ...base.native_value_flow,
      limitations: [flowLimitation],
    },
  });
  return {
    parent: {
      predicateType: "rea.analysis",
      evidenceId: "ev_" + "b".repeat(64),
      operation: "analyze_function",
      normalizedResult: dossier,
      limitations: [evidence],
      artifact: { path: "/fixtures/example.exe", sha256: "a".repeat(64) },
    },
    facts: [evidence, dossierLimitation, flowLimitation],
  };
};

const factGroupsView: Extract<
  AnalysisViewRequest,
  { kind: "javascript-fact-groups" }
> = {
  kind: "javascript-fact-groups",
  where: {},
  group_by: ["tag"],
  offset: 0,
  limit: 256,
};

it("projects a minimal javascript-fact-groups page without parent facts", () => {
  const { parent, facts } = javascriptParent();
  const page = projectAnalysisView(parent, factGroupsView);
  if (!page.ok) throw page.error;
  if (page.value.kind !== "javascript-fact-groups")
    throw new Error("Expected a javascript-fact-groups page");
  expect(page.value.parent_evidence_id).toBe(parent.evidenceId);
  expect(page.value.rows.length).toBeGreaterThan(0);
  const json = JSON.stringify(page.value);
  for (const fact of facts) {
    expect(json).not.toContain(fact);
    expect(page.value.limitations).not.toContain(fact);
    expect(page.value.unknowns).not.toContain(fact);
  }
  expect(Buffer.byteLength(json)).toBeLessThan(2048);
  expect(Buffer.byteLength(json)).toBeLessThan(
    facts.reduce((total, fact) => total + fact.length, 0),
  );
  expect(parent.limitations).toEqual([facts[0]]);
  expect(JSON.stringify(parent.normalizedResult)).toContain(facts[1]);
  expect(JSON.stringify(parent.normalizedResult)).toContain(facts[2]);
});

it("projects a minimal native assembly page without parent facts", () => {
  const { parent, facts } = nativeParent();
  const page = projectAnalysisView(parent, {
    kind: "native",
    facet: "assembly",
    offset: 0,
    limit: 1,
  });
  if (!page.ok) throw page.error;
  expect(page.value.parent_evidence_id).toBe(parent.evidenceId);
  const json = JSON.stringify(page.value);
  for (const fact of facts) {
    expect(json).not.toContain(fact);
    expect(page.value.limitations).not.toContain(fact);
    expect(page.value.unknowns).not.toContain(fact);
  }
  expect(Buffer.byteLength(json)).toBeLessThan(1024);
  expect(Buffer.byteLength(json)).toBeLessThan(
    facts.reduce((total, fact) => total + fact.length, 0),
  );
});

it("states parent facts once on the javascript summary view", () => {
  const { parent, facts } = javascriptParent();
  const summary = projectAnalysisView(parent, { kind: "summary" });
  if (!summary.ok) throw summary.error;
  expect(summary.value.kind).toBe("summary");
  expect(summary.value.parent_evidence_id).toBe(parent.evidenceId);
  const json = JSON.stringify(summary.value);
  for (const fact of facts) expect(json).toContain(fact);
  for (const fact of facts) expect(summary.value.limitations).toContain(fact);
});

it("states parent facts once on the native summary view", () => {
  const { parent, facts } = nativeParent();
  const summary = projectAnalysisView(parent, { kind: "summary" });
  if (!summary.ok) throw summary.error;
  expect(summary.value.kind).toBe("summary");
  expect(summary.value.parent_evidence_id).toBe(parent.evidenceId);
  const json = JSON.stringify(summary.value);
  for (const fact of facts) expect(json).toContain(fact);
  for (const fact of facts) expect(summary.value.limitations).toContain(fact);
});
