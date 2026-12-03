import { expect, it } from "vitest";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";
import {
  omitParentFactsFromPage,
  parentFactStrings,
} from "./analysisViewParentFacts.js";
import { analysisViewJavaScriptAnalysis } from "../../../tests/fixtures/analysisView.js";
import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import { javascriptApplicationAnalysisResultSchema } from "../javascript/javascriptApplicationAnalysis.js";
import { createJavaScriptApplicationGraph } from "../javascript/javascriptApplicationGraph.js";
import { createJavaScriptSemanticGraph } from "../javascript/javascriptSemanticGraph.js";
import { functionDossierSchema } from "../native/functionDossier.js";
import { ghidraFunctionDossier } from "../ghidraValues.fixture.js";
import type { UnsignedAnalysisView } from "./analysisViewResult.js";

/**
 * One long parent fact, at the scale of the measured Electron case in
 * #14113 (kilobyte-sized limitation strings repeated on every page).
 */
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
  // Graph identifiers are digests of graph content, so the creators must
  // re-derive them after the limitations change; a plain spread is stale.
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
      // The JavaScript provider states exactly the top-level limitations on
      // the parent Evidence; graph and semantic limitations live only in its
      // normalized result.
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

it("collects parent limitations from the Evidence and its normalized result", () => {
  const { parent, facts } = javascriptParent();
  const collected = parentFactStrings(parent);
  for (const fact of facts) expect(collected.has(fact)).toBe(true);
  expect(
    collected.has(
      "Semantic relations are unavailable in this minimal example.",
    ),
  ).toBe(false);
});

it("keeps view-specific entries while dropping parent-stated facts", () => {
  const { parent } = javascriptParent();
  const view = {
    limitations: [
      "Parent contains an ordinal subset; the manifest covers only retained records.",
      ...parent.limitations,
    ],
    unknowns: [
      "page truncated; later rows remain unknown",
      ...parent.limitations,
    ],
  } as unknown as UnsignedAnalysisView;
  const stripped = omitParentFactsFromPage(parent, view);
  expect(stripped.limitations).toEqual([
    "Parent contains an ordinal subset; the manifest covers only retained records.",
  ]);
  expect(stripped.unknowns).toEqual([
    "page truncated; later rows remain unknown",
  ]);
});

it("returns the same view when the parent states no facts", () => {
  const view = {
    limitations: ["view-only limitation"],
    unknowns: [],
  } as unknown as UnsignedAnalysisView;
  const parent: AnalysisViewParent = {
    evidenceId: "ev_" + "c".repeat(64),
    operation: "analyze_function",
    predicateType: "rea.analysis",
    normalizedResult: {},
    limitations: [],
  };
  expect(omitParentFactsFromPage(parent, view)).toBe(view);
});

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
  // The page is smaller than the parent facts it no longer repeats, and
  // small in absolute terms: 1,070 bytes against 9,897 before the change.
  expect(json.length).toBeLessThan(2048);
  expect(json.length).toBeLessThan(
    facts.reduce((total, fact) => total + fact.length, 0),
  );
  // Everything removed stays exactly reachable on the retained parent.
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
  // 678 bytes against 5,152 before the change.
  expect(json.length).toBeLessThan(1024);
  expect(json.length).toBeLessThan(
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
