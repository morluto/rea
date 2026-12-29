import * as t from "@babel/types";

import {
  runtimeFunctionParameters,
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { semanticDirectEvalRecorded } from "./javascriptSemanticEffectRecord.js";
import { traverseJavaScriptAst } from "./javascriptSemanticTraversal.js";
import { javaScriptStrictnessAt } from "./javascriptSourceParser.js";
import type {
  JavaScriptSemanticAnalysisState,
  JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";
import { semanticConsumerMemo } from "./javascriptSemanticConsumer.js";

interface DirectInvocation {
  readonly call: t.CallExpression;
  readonly bound: readonly (t.Identifier | null | undefined)[];
}

const directInvocations =
  semanticConsumerMemo<WeakMap<t.Function, DirectInvocation | null>>();

interface ArgumentsReaders {
  readonly functions: WeakSet<t.Node>;
  readonly functionProperties: boolean;
}

const argumentsReaders = semanticConsumerMemo<ArgumentsReaders>();

const argumentsMayBeRead = (
  callee: t.Function,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  let readers = argumentsReaders.get(state);
  if (readers === undefined) {
    const functions = new WeakSet<t.Node>();
    let functionProperties = false;
    traverseJavaScriptAst(state.program, {
      enter: (node) => {
        if (
          (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) &&
          FUNCTION_ARGUMENT_PROPERTIES.has(
            semanticStaticPropertyKey(node.property, node.computed) ?? "",
          )
        )
          functionProperties = true;
        if (!t.isIdentifier(node, { name: "arguments" })) return;
        for (
          let current = state.parentsByNode.get(node);
          current !== undefined && !functions.has(current);
          current = state.parentsByNode.get(current)
        )
          if (t.isFunction(current)) functions.add(current);
      },
    });
    readers = { functions, functionProperties };
    argumentsReaders.set(state, readers);
  }
  return (
    readers.functions.has(callee) ||
    (readers.functionProperties &&
      javaScriptStrictnessAt(callee, state.parentsByNode) !== "strict")
  );
};

const FUNCTION_ARGUMENT_PROPERTIES: ReadonlySet<string> = new Set([
  "arguments",
  "caller",
]);

const directCall = (
  callee: t.Node,
  parents: WeakMap<t.Node, t.Node>,
): t.CallExpression | undefined => {
  if (!t.isFunctionExpression(callee) && !t.isArrowFunctionExpression(callee))
    return undefined;
  let call = parents.get(callee);
  while (call !== undefined && unwrapJavaScriptExpression(call).node === callee)
    call = parents.get(call);
  return t.isCallExpression(call) &&
    unwrapJavaScriptExpression(call.callee).node === callee
    ? call
    : undefined;
};

const computeDirectInvocation = (
  callee: t.Function,
  state: JavaScriptSemanticAnalysisState,
): DirectInvocation | undefined => {
  const call = directCall(callee, state.parentsByNode);
  if (call === undefined) return undefined;
  if (call.arguments.length === 0) return { call, bound: [] };
  const parameters = runtimeFunctionParameters(callee);
  const rest = parameters.findIndex((parameter) => t.isRestElement(parameter));
  if (
    parameters.some(
      (parameter, index) => !t.isIdentifier(parameter) && index !== rest,
    ) ||
    semanticDirectEvalRecorded(state) ||
    argumentsMayBeRead(callee, state)
  )
    return undefined;
  const spread = call.arguments.findIndex((argument) =>
    t.isSpreadElement(argument),
  );
  const lastPosition = new Map<string, number>();
  parameters.forEach((parameter, index) => {
    if (t.isIdentifier(parameter)) lastPosition.set(parameter.name, index);
  });
  const bound = call.arguments.map((_, index) => {
    if ((spread >= 0 && index >= spread) || (rest >= 0 && index >= rest))
      return undefined;
    const parameter = parameters[index];
    if (!t.isIdentifier(parameter)) return null;
    return lastPosition.get(parameter.name) === index ? parameter : null;
  });
  return { call, bound };
};

const directInvocation = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
): DirectInvocation | undefined => {
  if (!t.isFunction(callee)) return undefined;
  let byCallee = directInvocations.get(state);
  if (byCallee === undefined) {
    byCallee = new WeakMap();
    directInvocations.set(state, byCallee);
  }
  let cached = byCallee.get(callee);
  if (cached === undefined) {
    cached = computeDirectInvocation(callee, state) ?? null;
    byCallee.set(callee, cached);
  }
  return cached ?? undefined;
};

export const semanticArgumentStaysInSource = (
  call: t.Node,
  index: number,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (!t.isCallExpression(call)) return false;
  const invocation = directInvocation(
    unwrapJavaScriptExpression(call.callee).node,
    state,
  );
  return invocation?.call === call && invocation.bound[index] !== undefined;
};

const parameterArguments = new WeakMap<
  JavaScriptSemanticBindingState,
  t.Expression | null
>();

export const semanticDirectInvocationArgument = (
  reference: t.Node,
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
): t.Expression | undefined => {
  const cached = parameterArguments.get(binding);
  if (cached !== undefined) return cached ?? undefined;
  let argument: t.Expression | undefined;
  if (state.scopesById.get(binding.scopeId)?.kind === "function")
    for (
      let current = state.parentsByNode.get(reference);
      current !== undefined;
      current = state.parentsByNode.get(current)
    ) {
      if (
        !t.isFunction(current) ||
        state.scopeByNode.get(current)?.scopeId !== binding.scopeId
      )
        continue;
      const invocation = directInvocation(current, state);
      const index =
        invocation?.bound.findIndex(
          (parameter) => parameter?.name === binding.name,
        ) ?? -1;
      const selected = invocation?.call.arguments[index];
      if (index >= 0 && t.isExpression(selected)) argument = selected;
      break;
    }
  parameterArguments.set(binding, argument ?? null);
  return argument;
};
