import { analyzeJavaScriptApplication } from "../../dist/application/javascript/JavaScriptApplicationService.js";
import { javascriptSourceAnalysis } from "../../dist/composition/javascriptSourceAnalysis.js";
import { withVerifierArtifactScope } from "./verifier-artifact-scope.mjs";

export const analyzeJavaScriptApplicationWithOwnedScope = (input) =>
  withVerifierArtifactScope(async (scope) => {
    const result = await analyzeJavaScriptApplication(input, scope, {
      sourceAnalysis: javascriptSourceAnalysis,
    });
    if (!result.ok) throw result.error;
    return result.value;
  });
