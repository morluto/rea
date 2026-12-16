import * as t from "@babel/types";
import {
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { isUnmodifiedGlobalReference } from "./javascriptSemanticGlobalReference.js";
import type { JavaScriptSemanticAnalysisState } from "./javascriptSemanticState.js";

const wellKnownSymbols = new Set([
  "asyncIterator",
  "hasInstance",
  "isConcatSpreadable",
  "iterator",
  "match",
  "matchAll",
  "replace",
  "search",
  "species",
  "split",
  "toPrimitive",
  "toStringTag",
  "unscopables",
  "dispose",
  "asyncDispose",
]);

export const semanticKnownSymbolKey = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const key = unwrapJavaScriptExpression(node).node;
  if (!t.isMemberExpression(key)) return false;
  const name = semanticStaticPropertyKey(key.property, key.computed);
  return (
    name !== null &&
    wellKnownSymbols.has(name) &&
    isUnmodifiedGlobalReference(key, state, ["Symbol", name])
  );
};
