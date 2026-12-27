import type {
  JavaScriptSourceAnalysisLimits,
  JavaScriptSourceAnalysisPort,
} from "../../domain/javascript/javascriptSourceAnalysis.js";
import type { ArtifactResourceScope } from "../../resources/index.js";

export type JavaScriptSourceAnalysisFactory = (
  limits: JavaScriptSourceAnalysisLimits,
  sourceCount: number,
  acquisition: { readonly scope: ArtifactResourceScope },
) => Promise<JavaScriptSourceAnalysisPort>;
