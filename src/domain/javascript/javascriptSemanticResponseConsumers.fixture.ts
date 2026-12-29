import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

export const responseConsumers = (
  result: ReturnType<typeof analyzeJavaScriptSemantics>,
) =>
  result.requestOperations.filter(({ kind }) => kind === "response-consumer");

export const responseReaderFacts = (source: string) =>
  responseConsumers(analyzeJavaScriptSemantics(source)).map(
    ({ method, endpoint, resolution }) => ({ method, endpoint, resolution }),
  );
