import * as t from "@babel/types";
import {
  readExactJavaScriptLiteral,
  runtimeFunctionParameters,
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  resolveSemanticBindingState,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";
import type { SymbolicValue } from "./javascriptSymbolicValues.js";

interface TypeScriptEnum {
  readonly call: t.CallExpression;
  readonly object: t.ObjectExpression;
  readonly value: SymbolicValue;
}

export const typeScriptEnumInitializer = (
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
): TypeScriptEnum | undefined => {
  const [initializer, ...others] = binding.initializers;
  if (
    initializer === undefined ||
    others.length > 0 ||
    initializer.projection.length > 0 ||
    initializer.entryBody !== undefined
  )
    return undefined;
  const definitions = binding.definitions.map(({ kind }) => kind).join();
  if (definitions === "variable")
    return initializedEnum(initializer.node, binding, state);
  return definitions === "variable,assignment"
    ? assignedEnum(initializer.node, binding, state)
    : undefined;
};

const initializedEnum = (
  initializer: t.Node,
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
): TypeScriptEnum | undefined => {
  const call = unwrapJavaScriptExpression(initializer).node;
  if (
    !t.isCallExpression(call) ||
    call.arguments.length !== 1 ||
    state.conditionallySkippedExpressions.has(initializer)
  )
    return undefined;
  const argument = unwrapJavaScriptExpression(call.arguments[0]!).node;
  const fresh =
    t.isLogicalExpression(argument, { operator: "||" }) &&
    refersTo(argument.left, binding.bindingId, state)
      ? emptyObject(argument.right)
      : emptyObject(argument);
  return fresh === undefined ? undefined : enumObject(call, fresh, true, state);
};

const assignedEnum = (
  object: t.Node,
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
): TypeScriptEnum | undefined => {
  const isBinding = (node: t.Node) => refersTo(node, binding.bindingId, state);
  const assignment = state.parentsByNode.get(object);
  const fresh = emptyObject(object);
  if (
    fresh === undefined ||
    !t.isAssignmentExpression(assignment, { operator: "=" }) ||
    !isBinding(assignment.left)
  )
    return undefined;
  const logical = state.parentsByNode.get(assignment);
  const call = logical && state.parentsByNode.get(logical);
  return t.isLogicalExpression(logical, { operator: "||" }) &&
    logical.right === assignment &&
    isBinding(logical.left) &&
    t.isCallExpression(call) &&
    call.arguments.length === 1 &&
    runsInBindingBody(call, binding, state)
    ? enumObject(call, fresh, false, state)
    : undefined;
};

const runsInBindingBody = (
  call: t.CallExpression,
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  let node = state.parentsByNode.get(call);
  while (
    t.isSequenceExpression(node) ||
    t.isUnaryExpression(node, { operator: "!" }) ||
    t.isUnaryExpression(node, { operator: "void" })
  )
    node = state.parentsByNode.get(node);
  const body = t.isExpressionStatement(node)
    ? state.parentsByNode.get(node)
    : undefined;
  const owner = t.isBlockStatement(body) ? state.parentsByNode.get(body) : body;
  const scope =
    body !== undefined && (t.isProgram(owner) || t.isFunction(owner))
      ? (state.scopeByNode.get(owner) ?? state.scopeByNode.get(body))
      : undefined;
  return scope?.scopeId === binding.scopeId;
};

const enumObject = (
  call: t.CallExpression,
  object: t.ObjectExpression,
  returnsParameter: boolean,
  state: JavaScriptSemanticAnalysisState,
): TypeScriptEnum | undefined => {
  const callee = unwrapJavaScriptExpression(call.callee).node;
  if (!t.isFunctionExpression(callee) && !t.isArrowFunctionExpression(callee))
    return undefined;
  const [parameter, ...rest] = runtimeFunctionParameters(callee);
  const id =
    t.isIdentifier(parameter) && rest.length === 0
      ? resolveSemanticBindingState(state, parameter, parameter.name)?.bindingId
      : undefined;
  if (id === undefined || callee.async || callee.generator) return undefined;
  const values = new Map<string, SymbolicValue>();
  const assign = (node: t.Node, reverse: boolean): string | number | null => {
    if (!t.isAssignmentExpression(node, { operator: "=" })) return null;
    const target = unwrapJavaScriptExpression(node.left).node;
    const literal = readExactJavaScriptLiteral(node.right);
    const value = literal.found ? literal.value : null;
    if (
      !t.isMemberExpression(target) ||
      !refersTo(target.object, id, state) ||
      (typeof value !== "string" && typeof value !== "number")
    )
      return null;
    const property = unwrapJavaScriptExpression(target.property).node;
    const forward =
      target.computed && t.isAssignmentExpression(property)
        ? reverse && typeof value === "string" && assign(property, false)
        : undefined;
    const literalKey =
      !target.computed ||
      t.isStringLiteral(property) ||
      t.isNumericLiteral(property);
    const key =
      forward === undefined
        ? literalKey
          ? semanticStaticPropertyKey(target.property, target.computed)
          : null
        : typeof forward === "number"
          ? String(forward)
          : null;
    if (key === null || key === "__proto__") return null;
    values.set(key, { kind: "literal", value });
    return value;
  };
  const statements = t.isBlockStatement(callee.body) ? callee.body.body : [];
  const last = statements.at(-1);
  const result = t.isBlockStatement(callee.body)
    ? t.isReturnStatement(last)
      ? last.argument
      : undefined
    : callee.body;
  const results = result == null ? [] : operands(result);
  const returned = results.pop();
  const writes = statements.flatMap((statement): t.Node[] =>
    t.isExpressionStatement(statement)
      ? operands(statement.expression)
      : statement === last && result !== undefined
        ? results
        : [statement],
  );
  const complete =
    (returned === undefined
      ? !returnsParameter && result === undefined
      : refersTo(returned, id, state)) &&
    (t.isBlockStatement(callee.body) ? writes : results).every(
      (write) => assign(write, true) !== null,
    );
  return complete
    ? { call, object, value: { kind: "record", values } }
    : undefined;
};

const operands = (node: t.Node): t.Node[] => {
  const value = unwrapJavaScriptExpression(node).node;
  return t.isSequenceExpression(value) ? [...value.expressions] : [value];
};

const emptyObject = (node: t.Node): t.ObjectExpression | undefined => {
  const value = unwrapJavaScriptExpression(node).node;
  return t.isObjectExpression(value) && value.properties.length === 0
    ? value
    : undefined;
};

const refersTo = (
  node: t.Node,
  bindingId: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const value = unwrapJavaScriptExpression(node).node;
  return (
    t.isIdentifier(value) &&
    resolveSemanticBindingState(state, value, value.name)?.bindingId ===
      bindingId
  );
};
