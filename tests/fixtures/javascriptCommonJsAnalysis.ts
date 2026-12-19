import { analyzeParsedJavaScriptSemantics } from "../../src/domain/javascript/javascriptSemanticAnalysis.js";
import { analyzeParsedJavaScriptStaticSource } from "./javascriptStaticAnalysis.js";
import { parseJavaScriptSource } from "../../src/domain/javascript/javascriptSourceParser.js";

const parseCommonJsFixture = (source: string) => {
  const parsed = parseJavaScriptSource(source, "fixture.cts");
  if (parsed === null) throw new Error("CommonJS fixture could not be parsed");
  return parsed;
};

export const analyzeCommonJsStaticFixture = (source: string) =>
  analyzeParsedJavaScriptStaticSource(source, parseCommonJsFixture(source));

export const analyzeCommonJsSemanticFixture = (source: string) =>
  analyzeParsedJavaScriptSemantics(parseCommonJsFixture(source));
