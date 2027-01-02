import * as t from "@babel/types";

import {
  semanticStaticPropertyName,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  bindingMethodOrPrototypeMayHaveChangedAt,
  requiredModuleMayHaveChangedAt,
} from "./javascriptSemanticEffectLog.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";
import {
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
  type JavaScriptSemanticMemberEffect,
} from "./javascriptSemanticState.js";
import { evaluateSemanticExpressionProvenance } from "./javascriptSemanticValues.js";

type JavaScriptModuleOrigin = ReturnType<
  typeof evaluateSemanticExpressionProvenance
>["origins"][number];

export const EXPRESS_HTTP_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "all",
]);

const EXPRESS_SAFE_INSTANCE_METHODS = new Set([
  ...EXPRESS_HTTP_METHODS,
  "use",
  "route",
  "set",
  "enable",
  "disable",
  "engine",
  "param",
  "listen",
]);

const EXPRESS_SAFE_MODULE_METHODS = new Set([
  "Router",
  "json",
  "urlencoded",
  "static",
  "raw",
  "text",
]);

const MAX_ALIAS_HOPS = 16;

const isExpressFactoryOrigin = ({
  specifier,
  importedPath,
  resolutionMode,
}: JavaScriptModuleOrigin): boolean => {
  if (specifier !== "express") return false;
  if (resolutionMode === "require") {
    return (
      importedPath.length === 0 ||
      (importedPath.length === 1 && importedPath[0] === "Router")
    );
  }
  return (
    (importedPath.length === 1 &&
      (importedPath[0] === "default" || importedPath[0] === "Router")) ||
    (importedPath.length === 2 &&
      (importedPath[0] === "default" || importedPath[0] === "*") &&
      importedPath[1] === "Router")
  );
};

const isExpressSafeModuleOrigin = (origin: JavaScriptModuleOrigin): boolean => {
  if (isExpressFactoryOrigin(origin)) return true;
  if (origin.specifier !== "express") return false;
  const { importedPath, resolutionMode } = origin;
  if (resolutionMode === "require") {
    return (
      importedPath.length === 1 &&
      EXPRESS_SAFE_MODULE_METHODS.has(importedPath[0]!)
    );
  }
  return (
    (importedPath.length === 1 &&
      EXPRESS_SAFE_MODULE_METHODS.has(importedPath[0]!)) ||
    (importedPath.length === 2 &&
      (importedPath[0] === "default" || importedPath[0] === "*") &&
      EXPRESS_SAFE_MODULE_METHODS.has(importedPath[1]!))
  );
};

const hasSingleModuleOrCandidateProvenance = (
  provenance: ReturnType<typeof evaluateSemanticExpressionProvenance>,
  matches: (origin: JavaScriptModuleOrigin) => boolean,
): boolean => {
  if (provenance.origins.length === 0) return false;
  if (provenance.status === "module") return provenance.origins.every(matches);
  return (
    provenance.status === "ambiguous" &&
    provenance.reason === "CommonJS loader authority is unknown." &&
    provenance.origins.length === 1 &&
    provenance.origins[0]?.loaderAuthority === "candidate" &&
    matches(provenance.origins[0])
  );
};

export const isExpressFactoryCall = (
  node: t.CallExpression | t.OptionalCallExpression,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  hasSingleModuleOrCandidateProvenance(
    evaluateSemanticExpressionProvenance(node.callee, state),
    isExpressFactoryOrigin,
  );

const isSafeExpressModuleEscape = (
  effect: {
    readonly node?: t.Node | undefined;
    readonly receiverEscape?: true | undefined;
  },
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (effect.receiverEscape !== true || effect.node === undefined) return false;
  if (
    !t.isCallExpression(effect.node) &&
    !t.isOptionalCallExpression(effect.node)
  )
    return false;
  return hasSingleModuleOrCandidateProvenance(
    evaluateSemanticExpressionProvenance(effect.node.callee, state),
    isExpressSafeModuleOrigin,
  );
};

const isSafeExpressInstanceEscape = (
  effect: JavaScriptSemanticMemberEffect,
  allowedBindings: ReadonlySet<string>,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (effect.receiverEscape !== true || effect.node === undefined) return false;
  if (
    !t.isCallExpression(effect.node) &&
    !t.isOptionalCallExpression(effect.node)
  )
    return false;
  const callee = unwrapJavaScriptExpression(effect.node.callee).node;
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return false;
  const method = semanticStaticPropertyName(callee.property, callee.computed);
  if (method === undefined || !EXPRESS_SAFE_INSTANCE_METHODS.has(method))
    return false;
  let receiver = unwrapJavaScriptExpression(callee.object).node;
  const visited = new Set<string>();
  while (t.isIdentifier(receiver) && visited.size < MAX_ALIAS_HOPS) {
    const binding = resolveSemanticBindingState(state, receiver, receiver.name);
    if (binding === undefined || visited.has(binding.bindingId)) return false;
    if (allowedBindings.has(binding.bindingId)) return true;
    visited.add(binding.bindingId);
    const initializer = semanticStableInitializer(binding, state);
    if (initializer === undefined || initializer.projection.length !== 0)
      return false;
    receiver = unwrapJavaScriptExpression(initializer.node).node;
  }
  return false;
};

const isSafeExpressAppUseMount = (
  escape: JavaScriptSemanticMemberEffect,
  state: JavaScriptSemanticAnalysisState,
  checkedBindings: Set<string>,
): boolean => {
  if (escape.node === undefined) return false;
  if (
    !t.isCallExpression(escape.node) &&
    !t.isOptionalCallExpression(escape.node)
  )
    return false;
  const callee = unwrapJavaScriptExpression(escape.node.callee).node;
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return false;
  if (semanticStaticPropertyName(callee.property, callee.computed) !== "use")
    return false;
  return isProvenExpressReceiverCall(
    escape.node,
    "use",
    state,
    checkedBindings,
  );
};

const isProvenExpressReceiverCall = (
  call: t.CallExpression | t.OptionalCallExpression,
  method: string,
  state: JavaScriptSemanticAnalysisState,
  checkedBindings: Set<string>,
): boolean => {
  const callee = unwrapJavaScriptExpression(call.callee).node;
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return false;
  if (!state.memberMutationFactsComplete) return false;

  const chain: JavaScriptSemanticBindingState[] = [];
  const seen = new Set<string>();
  let current = unwrapJavaScriptExpression(callee.object).node;

  while (t.isIdentifier(current)) {
    if (seen.size >= MAX_ALIAS_HOPS) return false;
    const binding = resolveSemanticBindingState(state, current, current.name);
    if (binding === undefined || seen.has(binding.bindingId)) return false;
    seen.add(binding.bindingId);
    if (!semanticBindingAtRead(binding, current, state).hasDefiniteInitializer)
      return false;
    const initializer = semanticStableInitializer(binding, state);
    if (initializer === undefined || initializer.projection.length !== 0)
      return false;
    chain.push(binding);
    current = unwrapJavaScriptExpression(initializer.node).node;
  }

  if (!t.isCallExpression(current) && !t.isOptionalCallExpression(current))
    return false;
  if (!isExpressFactoryCall(current, state)) return false;
  const safeModuleEscape = (effect: {
    readonly node?: t.Node | undefined;
    readonly receiverEscape?: true | undefined;
  }) => isSafeExpressModuleEscape(effect, state);
  if (
    requiredModuleMayHaveChangedAt(state, "express", call, safeModuleEscape) ||
    requiredModuleMayHaveChangedAt(state, "express", current, safeModuleEscape)
  ) {
    return false;
  }

  for (const binding of chain) {
    const changed = bindingMethodOrPrototypeMayHaveChangedAt(
      binding,
      method,
      call,
      state,
      (escape) =>
        (escape.path.length === 0 &&
          isSafeExpressInstanceEscape(escape, seen, state)) ||
        (escape.path.length === 0 &&
          escape.receiverEscape !== true &&
          !checkedBindings.has(binding.bindingId) &&
          isSafeExpressAppUseMount(
            escape,
            state,
            new Set([...checkedBindings, binding.bindingId]),
          )),
    );
    if (changed) return false;
  }
  return true;
};

export const isProvenExpressVerbCall = (
  call: t.CallExpression | t.OptionalCallExpression,
  method: string,
  index: JavaScriptBindingIndex,
): boolean => {
  if (!EXPRESS_HTTP_METHODS.has(method) || call.arguments.length < 2)
    return false;
  return isProvenExpressReceiverCall(call, method, index.bindings, new Set());
};
