import { completeSteps as complete } from "../../../tests/support/completeSteps.js";
import { describe, expect, it } from "vitest";

import { JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE } from "../../contracts/javascript/javascriptRuntimeReconciliationExample.js";
import {
  analyzeJavaScriptApplicationInputSchema,
  javascriptApplicationAnalysisResultSchema,
  parseOwnedJavaScriptApplicationAnalysisSteps,
} from "../../domain/javascript/javascriptApplicationAnalysis.js";
import { createImmutableJavaScriptApplicationGraphSteps } from "../../domain/javascript/javascriptApplicationGraph.js";
import { sealTransferredJavaScriptSemanticGraphSteps } from "../../domain/javascript/javascriptSemanticGraph.js";
import { createOwnedJavaScriptApplicationEvidenceCooperatively } from "./JavaScriptApplicationEvidence.js";
import { parseApplicationGraphEvidence } from "./JavaScriptApplicationEvidenceGraph.js";

const ownedResult = () => {
  const example = javascriptApplicationAnalysisResultSchema.parse(
    JAVASCRIPT_APPLICATION_EVIDENCE_EXAMPLE.normalized_result,
  );
  const { graph_id: _applicationId, ...application } = example.graph;
  const { graph_id: _semanticId, ...semantic } = example.semantic_graph;
  return complete(
    parseOwnedJavaScriptApplicationAnalysisSteps({
      ...example,
      graph: complete(
        createImmutableJavaScriptApplicationGraphSteps(application),
      ),
      semantic_graph: complete(
        sealTransferredJavaScriptSemanticGraphSteps(semantic),
      ),
    }),
  );
};

describe("owned JavaScript application Evidence", () => {
  it("lets later reads of its sealed Evidence reuse the owned graph", async () => {
    const result = ownedResult();
    const evidence =
      await createOwnedJavaScriptApplicationEvidenceCooperatively(
        analyzeJavaScriptApplicationInputSchema.parse({
          input_path: result.input_path,
        }),
        result,
      );
    expect(evidence.normalized_result).toBe(result);
    const parsed = parseApplicationGraphEvidence(evidence);
    expect(parsed).toMatchObject({ ok: true, value: { evidence } });
    expect(parsed.ok && parsed.value.graph).toBe(result.graph);
  });
});
