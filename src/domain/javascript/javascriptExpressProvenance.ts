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
import { javaScriptRuntimeContext } from "./javascriptSourceParser.js";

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

export class ExpressProvenanceVerifier {
  readonly #moduleTouchedAt = new WeakMap<t.Node, boolean>();
  readonly #safeModuleEscapes = new WeakMap<object, boolean>();
  readonly #safeInstanceEscapes = new WeakMap<
    JavaScriptSemanticMemberEffect,
    boolean
  >();

  constructor(private readonly state: JavaScriptSemanticAnalysisState) {}

  #isModuleTouchedAt(site: t.Node): boolean {
    const cached = this.#moduleTouchedAt.get(site);
    if (cached !== undefined) return cached;
    const touched = requiredModuleMayHaveChangedAt(
      this.state,
      "express",
      site,
      (effect) => this.#isSafeModuleEscape(effect),
    );
    this.#moduleTouchedAt.set(site, touched);
    return touched;
  }

  #isSafeModuleEscape(effect: {
    readonly node?: t.Node | undefined;
    readonly receiverEscape?: true | undefined;
  }): boolean {
    const cached = this.#safeModuleEscapes.get(effect);
    if (cached !== undefined) return cached;
    const safe =
      effect.receiverEscape === true &&
      effect.node !== undefined &&
      (t.isCallExpression(effect.node) ||
        t.isOptionalCallExpression(effect.node)) &&
      hasSingleModuleOrCandidateProvenance(
        evaluateSemanticExpressionProvenance(effect.node.callee, this.state),
        isExpressSafeModuleOrigin,
      );
    this.#safeModuleEscapes.set(effect, safe);
    return safe;
  }

  #isSafeInstanceEscape(
    effect: JavaScriptSemanticMemberEffect,
    allowedBindings: ReadonlySet<string>,
    checkedEscapes: WeakSet<JavaScriptSemanticMemberEffect>,
  ): boolean {
    const cached = this.#safeInstanceEscapes.get(effect);
    if (cached !== undefined) return cached;
    if (checkedEscapes.has(effect)) return false;
    checkedEscapes.add(effect);
    const safe = this.#checkSafeInstanceEscape(
      effect,
      allowedBindings,
      checkedEscapes,
    );
    this.#safeInstanceEscapes.set(effect, safe);
    return safe;
  }

  #checkSafeInstanceEscape(
    effect: JavaScriptSemanticMemberEffect,
    allowedBindings: ReadonlySet<string>,
    checkedEscapes: WeakSet<JavaScriptSemanticMemberEffect>,
  ): boolean {
    if (effect.receiverEscape !== true || effect.node === undefined)
      return false;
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
    const chain: JavaScriptSemanticBindingState[] = [];
    let matched = false;
    while (t.isIdentifier(receiver) && visited.size < MAX_ALIAS_HOPS) {
      const binding = resolveSemanticBindingState(
        this.state,
        receiver,
        receiver.name,
      );
      if (binding === undefined || visited.has(binding.bindingId)) return false;
      visited.add(binding.bindingId);
      chain.push(binding);
      if (allowedBindings.has(binding.bindingId)) {
        matched = true;
        break;
      }
      const initializer = semanticStableInitializer(binding, this.state);
      if (initializer === undefined || initializer.projection.length !== 0)
        return false;
      receiver = unwrapJavaScriptExpression(initializer.node).node;
    }
    if (!matched) return false;
    for (const binding of chain) {
      const changed = bindingMethodOrPrototypeMayHaveChangedAt(
        binding,
        method,
        effect.node,
        this.state,
        (nestedEscape) =>
          nestedEscape.path.length === 0 &&
          this.#isSafeInstanceEscape(
            nestedEscape,
            allowedBindings,
            checkedEscapes,
          ),
      );
      if (changed) return false;
    }
    return true;
  }

  #isSafeAppUseMount(
    escape: JavaScriptSemanticMemberEffect,
    checkedBindings: Set<string>,
    checkedEscapes: WeakSet<JavaScriptSemanticMemberEffect>,
  ): boolean {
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
    return this.#isProvenReceiverCall(
      escape.node,
      "use",
      checkedBindings,
      checkedEscapes,
    );
  }

  #isProvenReceiverCall(
    call: t.CallExpression | t.OptionalCallExpression,
    method: string,
    checkedBindings: Set<string>,
    checkedEscapes: WeakSet<JavaScriptSemanticMemberEffect>,
  ): boolean {
    const callee = unwrapJavaScriptExpression(call.callee).node;
    if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
      return false;
    if (!this.state.memberMutationFactsComplete) return false;

    const chain: JavaScriptSemanticBindingState[] = [];
    const seen = new Set<string>();
    let current = unwrapJavaScriptExpression(callee.object).node;
    const unknownRuntime =
      javaScriptRuntimeContext(this.state.program) === "unknown";

    while (t.isIdentifier(current)) {
      if (seen.size >= MAX_ALIAS_HOPS) return false;
      const binding = resolveSemanticBindingState(
        this.state,
        current,
        current.name,
      );
      if (binding === undefined || seen.has(binding.bindingId)) return false;
      seen.add(binding.bindingId);
      if (
        unknownRuntime &&
        binding.declarationKinds.has("var") &&
        this.state.scopesById.get(binding.scopeId)?.kind === "program"
      )
        return false;
      if (
        !semanticBindingAtRead(binding, current, this.state)
          .hasDefiniteInitializer
      )
        return false;
      const initializer = semanticStableInitializer(binding, this.state);
      if (initializer === undefined || initializer.projection.length !== 0)
        return false;
      chain.push(binding);
      current = unwrapJavaScriptExpression(initializer.node).node;
    }

    if (!t.isCallExpression(current) && !t.isOptionalCallExpression(current))
      return false;
    if (!isExpressFactoryCall(current, this.state)) return false;
    if (this.#isModuleTouchedAt(call) || this.#isModuleTouchedAt(current))
      return false;

    for (const binding of chain) {
      const changed = bindingMethodOrPrototypeMayHaveChangedAt(
        binding,
        method,
        call,
        this.state,
        (escape) =>
          (escape.path.length === 0 &&
            this.#isSafeInstanceEscape(escape, seen, checkedEscapes)) ||
          (escape.path.length === 0 &&
            escape.receiverEscape !== true &&
            !checkedBindings.has(binding.bindingId) &&
            this.#isSafeAppUseMount(
              escape,
              new Set([...checkedBindings, binding.bindingId]),
              checkedEscapes,
            )),
      );
      if (changed) return false;
    }
    return true;
  }

  isProvenVerbCall(
    call: t.CallExpression | t.OptionalCallExpression,
    method: string,
  ): boolean {
    if (!EXPRESS_HTTP_METHODS.has(method) || call.arguments.length < 2)
      return false;
    return this.#isProvenReceiverCall(call, method, new Set(), new WeakSet());
  }
}

export const isProvenExpressVerbCall = (
  call: t.CallExpression | t.OptionalCallExpression,
  method: string,
  index: JavaScriptBindingIndex,
): boolean =>
  new ExpressProvenanceVerifier(index.bindings).isProvenVerbCall(call, method);
