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

const complete = <Value>(steps: Iterator<void, Value>): Value => {
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
};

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
  it("lets later reads of its sealed result skip a second interpretation", async () => {
    const result = ownedResult();
    const evidence =
      await createOwnedJavaScriptApplicationEvidenceCooperatively(
        analyzeJavaScriptApplicationInputSchema.parse({
          input_path: result.input_path,
        }),
        result,
      );
    expect(evidence.normalized_result).toBe(result);
    expect(
      complete(
        parseOwnedJavaScriptApplicationAnalysisSteps(
          evidence.normalized_result,
        ),
      ),
    ).toBe(result);
  });
});
