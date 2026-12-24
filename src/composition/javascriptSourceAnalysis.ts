import { createJavaScriptSourceAnalysis } from "../javascript/analysis/JavaScriptSourceAnalysis.js";
import type { JavaScriptSourceAnalysisFactory } from "../ports/javascript/JavaScriptSourceAnalysisFactory.js";

export const javascriptSourceAnalysis: JavaScriptSourceAnalysisFactory =
  createJavaScriptSourceAnalysis;
