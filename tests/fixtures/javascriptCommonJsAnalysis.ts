import { analyzeParsedJavaScriptSemantics } from "../../src/domain/javascript/javascriptSemanticAnalysis.js";
import type { JavaScriptSemanticPrecisionInput } from "../../src/domain/javascript/javascriptSemanticPrecision.js";
import { analyzeParsedJavaScriptStaticSource } from "./javascriptStaticAnalysis.js";
import { parseJavaScriptSource } from "../../src/domain/javascript/javascriptSourceParser.js";

const parseCommonJsFixture = (source: string) => {
  const parsed = parseJavaScriptSource(source, "fixture.cts");
  if (parsed === null) throw new Error("CommonJS fixture could not be parsed");
  return parsed;
};

export const analyzeCommonJsStaticFixture = (
  source: string,
  precision?: JavaScriptSemanticPrecisionInput,
) =>
  analyzeParsedJavaScriptStaticSource(
    source,
    parseCommonJsFixture(source),
    precision,
  );

export const analyzeCommonJsSemanticFixture = (source: string) =>
  analyzeParsedJavaScriptSemantics(parseCommonJsFixture(source));
