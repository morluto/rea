import * as t from "@babel/types";

import { unwrapJavaScriptExpression } from "./javascriptAstValues.js";
import { isIntrinsicGlobalReference } from "./javascriptSemanticGlobalReference.js";
import { ambientPathMayHaveChanged } from "./javascriptSemanticEffectLog.js";
import type { JavaScriptSemanticAnalysisState } from "./javascriptSemanticState.js";

const typedArrayConstructors = [
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
];

export const isIntrinsicTypedArrayConstruction = (
  node: t.NewExpression,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  typedArrayConstructors.some(
    (name) =>
      isIntrinsicGlobalReference(node.callee, state, name, node) &&
      !ambientPathMayHaveChanged(state, ["global", name], "contents"),
  );

const hasNumberResult = (node: t.Node): boolean => {
  const pending = [node];
  while (pending.length > 0) {
    const expression = unwrapJavaScriptExpression(pending.pop()!).node;
    if (t.isNumericLiteral(expression)) return true;
    if (t.isUnaryExpression(expression)) {
      if (expression.operator === "+") return true;
      if (expression.operator === "-" || expression.operator === "~")
        pending.push(expression.argument);
    } else if (t.isBinaryExpression(expression)) {
      if (expression.operator === ">>>") return true;
      if (
        ["-", "*", "/", "%", "**", "<<", ">>", "&", "|", "^"].includes(
          expression.operator,
        )
      )
        pending.push(expression.left, expression.right);
    }
  }
  return false;
};

export const isTypedArrayNumericIndex = (
  key: t.Node,
  computed: boolean,
): boolean => {
  if (!computed) return false;
  const expression = unwrapJavaScriptExpression(key).node;
  if (t.isStringLiteral(expression))
    return (
      expression.value === "-0" ||
      String(Number(expression.value)) === expression.value
    );
  return hasNumberResult(expression);
};
