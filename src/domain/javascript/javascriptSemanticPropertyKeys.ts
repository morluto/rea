import * as t from "@babel/types";
import {
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { isUnmodifiedGlobalReference } from "./javascriptSemanticGlobalReference.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";
import {
  resolveSemanticBindingState,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";

/** Read a literal key or a definite local constant that holds one. */
export const semanticPropertyKeyAtRead = (
  property: t.Node,
  computed: boolean,
  state: JavaScriptSemanticAnalysisState,
): string | null => {
  const direct = semanticStaticPropertyKey(property, computed);
  if (direct !== null || !computed) return direct;
  const seen = new Set<string>();
  let source = unwrapJavaScriptExpression(property).node;
  while (t.isIdentifier(source)) {
    const binding = resolveSemanticBindingState(state, source, source.name);
    if (
      binding === undefined ||
      !binding.declarationKinds.has("const") ||
      binding.declarationKinds.size !== 1 ||
      binding.mutable ||
      seen.has(binding.bindingId)
    )
      return null;
    const read = semanticBindingAtRead(binding, source, state);
    const [initializer] = read.binding.initializers;
    if (
      !read.hasDefiniteInitializer ||
      read.binding.initializers.length !== 1 ||
      read.binding.referenceInitializers.length !== 0 ||
      initializer?.projection.length !== 0 ||
      initializer.iterationSources !== undefined
    )
      return null;
    seen.add(binding.bindingId);
    source = unwrapJavaScriptExpression(initializer.node).node;
  }
  return semanticStaticPropertyKey(source, true);
};

// These intrinsic properties hold symbols, so ToPropertyKey cannot produce a
// string slot. Visible replacement of Symbol/the selected property voids proof.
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

/** A proved symbol key cannot shadow a selected string property. */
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
