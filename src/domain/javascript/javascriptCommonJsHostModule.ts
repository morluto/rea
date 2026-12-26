import * as t from "@babel/types";

import {
  readExactJavaScriptLiteral,
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { commonJsWrapperBindingDeclaration } from "./javascriptSemanticMutationInitializers.js";
import { semanticConsumerMemo } from "./javascriptSemanticConsumer.js";
import {
  resolveSemanticBindingState,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";
import { traverseJavaScriptAst } from "./javascriptSemanticTraversal.js";

const HOST_NAMES: ReadonlySet<string> = new Set([
  "module",
  "require",
  "process",
  "arguments",
  "eval",
]);

const LOADER_KEYS = /mainModule|createRequire|getBuiltinModule/u;

const LOADER_MODULES: ReadonlySet<string> = new Set(["module", "node:module"]);

const reachability = semanticConsumerMemo<{ readonly reachable: boolean }>();

export const receiverMayBeHostModule = (
  receiver: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  startsAtLocalObjects(receiver, state) || hostModuleMayBeReached(state);

const startsAtLocalObjects = (
  receiver: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const pending = [receiver];
  const visited = new Set<string>();
  for (const next of pending) {
    const node = unwrapJavaScriptExpression(next).node;
    if (t.isThisExpression(node) || t.isCallExpression(node)) return false;
    if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node))
      pending.push(node.object);
    if (!t.isIdentifier(node)) continue;
    const binding = resolveSemanticBindingState(state, node, node.name);
    if (binding === undefined || visited.has(binding.bindingId)) continue;
    visited.add(binding.bindingId);
    if (binding.definitions.some(({ kind }) => kind === "parameter"))
      return false;
    for (const { node: source } of binding.initializers) pending.push(source);
  }
  return true;
};

const hostModuleMayBeReached = (
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (!state.memberMutationFactsComplete) return true;
  const known = reachability.get(state);
  if (known !== undefined) return known.reachable;
  let reachable = false;
  traverseJavaScriptAst(state.program, {
    skip: () => reachable,
    enter: (node, parent, readAncestors) => {
      reachable ||= exposesHostModule(node, parent, readAncestors, state);
    },
  });
  reachability.set(state, { reachable });
  return reachable;
};

const exposesHostModule = (
  node: t.Node,
  parent: t.Node | null,
  readAncestors: () => readonly t.Node[],
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (t.isStringLiteral(node)) return LOADER_KEYS.test(node.value);
  if (t.isTemplateElement(node))
    return LOADER_KEYS.test(node.value.cooked ?? node.value.raw);
  if (t.isJSXIdentifier(node)) return HOST_NAMES.has(node.name);
  if (t.isImportDeclaration(node) || t.isImportExpression(node))
    return !isOrdinarySpecifier(node.source);
  if (t.isCallExpression(node) && t.isImport(node.callee))
    return !isOrdinarySpecifier(node.arguments[0]);
  if (!t.isIdentifier(node))
    return (
      t.isTSImportEqualsDeclaration(node) || t.isTSExternalModuleReference(node)
    );
  if (LOADER_KEYS.test(node.name)) return true;
  if (!HOST_NAMES.has(node.name) || parent === null) return false;
  if (!t.isReferenced(node, parent, readAncestors().at(-2))) return false;
  if (node.name === "arguments")
    return !readAncestors().some(
      (ancestor) =>
        t.isFunction(ancestor) && !t.isArrowFunctionExpression(ancestor),
    );
  return namesHost(node, state) && !isContainedHostUse(node, parent);
};

const namesHost = (
  node: t.Identifier,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  resolveSemanticBindingState(state, node, node.name) === undefined ||
  commonJsWrapperBindingDeclaration(node, node.name, state) !== undefined;

const isContainedHostUse = (node: t.Identifier, parent: t.Node): boolean => {
  const member =
    (t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) &&
    parent.object === node
      ? parent
      : undefined;
  const key =
    member === undefined
      ? undefined
      : semanticStaticPropertyKey(member.property, member.computed);
  if (node.name === "process") return key !== null;
  if (t.isUnaryExpression(parent, { operator: "typeof" })) return true;
  if (node.name === "module") return key === "exports";
  return (
    node.name === "require" &&
    t.isCallExpression(parent) &&
    parent.callee === node &&
    isOrdinarySpecifier(parent.arguments[0])
  );
};

const isOrdinarySpecifier = (node: t.Node | undefined): boolean => {
  if (node === undefined) return false;
  const value = unwrapJavaScriptExpression(node).node;
  if (t.isBinaryExpression(value, { operator: "+" }))
    return isRelativePrefix(value.left);
  if (t.isTemplateLiteral(value) && value.expressions.length > 0)
    return /^\.{1,2}\//u.test(value.quasis[0]?.value.cooked ?? "");
  const literal = readExactJavaScriptLiteral(value);
  return (
    literal.found &&
    typeof literal.value === "string" &&
    !LOADER_MODULES.has(literal.value)
  );
};

const isRelativePrefix = (node: t.Node): boolean =>
  t.isBinaryExpression(node, { operator: "+" })
    ? isRelativePrefix(node.left)
    : t.isStringLiteral(node) && /^\.{1,2}\//u.test(node.value);
