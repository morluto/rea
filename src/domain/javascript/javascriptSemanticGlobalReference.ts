import * as t from "@babel/types";
import { unwrapPureJavaScriptSequenceExpression } from "./javascriptAstValues.js";
import { electronMemberPath } from "./javascriptElectronMemberWrites.js";
import { isUnshadowedGlobal } from "./javascriptSemanticMutationInitializers.js";
import type { JavaScriptSemanticAnalysisState } from "./javascriptSemanticState.js";
import { isImportMetaProperty } from "./javascriptStaticAnalysisHelpers.js";
import {
  ambientPathMayHaveChanged,
  ambientPathMayObserveAt,
  opaqueCodeMayChangeGlobalRead,
} from "./javascriptSemanticEffectLog.js";

export const GLOBAL_OBJECT_NAMES = ["globalThis", "global", "window", "self"];

export const globalObjectName = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): string | undefined =>
  GLOBAL_OBJECT_NAMES.find((name) => isUnshadowedGlobal(node, state, name));

export const globalReferenceNamespace = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
  path: readonly [string, ...string[]],
): string | null | undefined => {
  const { root, members } = electronMemberPath(callee);
  const matches = (expected: readonly string[]) =>
    members.length === expected.length &&
    members.every((key, index) => key === expected[index]);
  if (isUnshadowedGlobal(root, state, path[0]) && matches(path.slice(1)))
    return null;
  const namespace = globalObjectName(root, state);
  return namespace !== undefined && matches(path) ? namespace : undefined;
};

export const isUnmodifiedGlobalReference = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
  name: string | readonly [string, ...string[]],
): boolean => {
  const path: readonly [string, ...string[]] =
    typeof name === "string" ? [name] : name;
  if (ambientPathMayHaveChanged(state, ["global", ...path])) return false;
  const namespace = globalReferenceNamespace(callee, state, path);
  return (
    namespace !== undefined &&
    (namespace === null ||
      !ambientPathMayHaveChanged(state, ["global", namespace]))
  );
};

export const isIntrinsicGlobalReference = (
  reference: t.Node,
  state: JavaScriptSemanticAnalysisState,
  name: string | readonly [string, ...string[]],
  observedAt: t.Node = reference,
): boolean =>
  isUnmodifiedGlobalReference(reference, state, name) &&
  !opaqueCodeMayChangeGlobalRead(
    reference,
    state,
    typeof name === "string" ? name : name[0],
    observedAt,
  );

export const isUnmodifiedImportMetaProperty = (
  node: t.Node | undefined,
  state: JavaScriptSemanticAnalysisState,
  property: "url" | "dirname" | "filename" | "resolve",
): boolean => {
  if (!node || !isImportMetaProperty(node, property)) return false;
  const path = ["import-meta", property];
  return property === "resolve"
    ? !ambientPathMayObserveAt(state, node, path, "contents")
    : !ambientPathMayHaveChanged(state, path);
};

export const isUnmodifiedImportMetaUrl = (
  node: t.Node | undefined,
  state: JavaScriptSemanticAnalysisState,
): boolean => isUnmodifiedImportMetaProperty(node, state, "url");

export const unwrapPureSemanticSequenceExpression = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): t.Node =>
  unwrapPureJavaScriptSequenceExpression(node, (identifier) =>
    isIntrinsicGlobalReference(identifier, state, "undefined"),
  );
