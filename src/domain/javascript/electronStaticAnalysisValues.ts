import * as t from "@babel/types";

import { uniqueSorted } from "../canonicalOrdering.js";
import type { ElectronStaticValue } from "./electronStaticAnalysisTypes.js";
import {
  readExactJavaScriptLiteral,
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { electronMemberPath } from "./javascriptElectronMemberWrites.js";
import { sourceSlice } from "./javascriptStaticAnalysisHelpers.js";
import type { JavaScriptFindingContext } from "./javascriptStaticAnalysisState.js";

export const electronCalleePath = (
  callee: t.Node,
  context: JavaScriptFindingContext,
): readonly string[] | undefined => {
  const { root, members } = electronMemberPath(callee);
  if (!members.every((member): member is string => member !== null))
    return undefined;
  const exported =
    context.electronBindings?.get(root.start ?? -1) ??
    context.electronCandidateBindings?.get(root.start ?? -1);
  return exported === undefined ? undefined : [...exported, ...members];
};

export const electronCandidateAuthority = (
  callee: t.Node,
  context: JavaScriptFindingContext,
): { readonly loader_authority?: "candidate" } => {
  const { root } = electronMemberPath(callee);
  const offset = root.start ?? -1;
  return context.electronBindings?.has(offset) !== true &&
    context.electronCandidateBindings?.has(offset) === true
    ? { loader_authority: "candidate" }
    : {};
};

export const electronStaticValue = (
  source: string,
  node: t.Node | null | undefined,
  readLiteral = readExactJavaScriptLiteral,
): ElectronStaticValue => {
  const literal =
    node === null || node === undefined ? undefined : readLiteral(node);
  return literal?.found === true
    ? { status: "literal", value: literal.value, expression: null }
    : {
        status: "dynamic",
        value: null,
        expression: boundedExpression(source, node),
      };
};

export const boundedExpression = (
  source: string,
  node: t.Node | null | undefined,
): string => {
  if (node === null || node === undefined) return "[missing-expression]";
  const expression = sourceSlice(source, node).trim();
  return expression === "" ? `[${node.type}]` : expression;
};

type PresentHandlerKind =
  | "inline-function"
  | "identifier"
  | "member-expression"
  | "dynamic-expression";

export function handlerKind(node: t.Node): PresentHandlerKind;
export function handlerKind(node: null | undefined): "missing";
export function handlerKind(
  node: t.Node | null | undefined,
): PresentHandlerKind | "missing" {
  if (node === null || node === undefined) return "missing";
  if (
    t.isArrowFunctionExpression(node) ||
    t.isFunctionExpression(node) ||
    t.isFunctionDeclaration(node)
  )
    return "inline-function";
  if (t.isIdentifier(node)) return "identifier";
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node))
    return "member-expression";
  return "dynamic-expression";
}

export const contextBridgeMemberPathDepth = 8;

export const collectContextBridgeMembers = (
  node: t.Node | null | undefined,
): {
  readonly status: "object-literal" | "dynamic" | "missing";
  readonly members: readonly string[];
  readonly unknown: number;
} => {
  if (node === null || node === undefined)
    return {
      status: "missing",
      members: [],
      unknown: 0,
    };
  if (!t.isObjectExpression(node))
    return {
      status: "dynamic",
      members: [],
      unknown: 1,
    };
  const state: { members: string[]; unknown: number } = {
    members: [],
    unknown: 0,
  };
  collectMembersAt(node, [], state);
  return {
    status: "object-literal",
    members: uniqueSorted(state.members),
    unknown: state.unknown,
  };
};

const collectMembersAt = (
  object: t.ObjectExpression,
  prefix: readonly string[],
  state: { members: string[]; unknown: number },
): void => {
  if (prefix.length >= contextBridgeMemberPathDepth) {
    state.unknown += 1;
    return;
  }
  for (const property of object.properties) {
    if (t.isSpreadElement(property)) {
      state.unknown += 1;
      continue;
    }
    const name = semanticStaticPropertyKey(property.key, property.computed);
    if (name === null) {
      state.unknown += 1;
      continue;
    }
    if (
      t.isObjectProperty(property) &&
      !property.computed &&
      !property.shorthand &&
      name === "__proto__"
    )
      continue;
    const segments = [...prefix, name];
    const path = segments.join(".");
    state.members.push(path);
    if (t.isObjectProperty(property) && t.isObjectExpression(property.value))
      collectMembersAt(property.value, segments, state);
  }
};

export const readExactElectronLiteral = (
  node: t.Node,
): ReturnType<typeof readExactJavaScriptLiteral> => {
  let operand = unwrapJavaScriptExpression(node).node;
  let negations = 0;
  while (t.isUnaryExpression(operand, { operator: "!" })) {
    negations += 1;
    operand = unwrapJavaScriptExpression(operand.argument).node;
  }
  const literal = readExactJavaScriptLiteral(operand);
  if (negations === 0 || !literal.found) return literal;
  return {
    found: true,
    value: negations % 2 === 0 ? Boolean(literal.value) : !literal.value,
  };
};
