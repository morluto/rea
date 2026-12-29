import * as t from "@babel/types";

import {
  semanticStaticPropertyKey,
  stringValue,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { electronMemberPath } from "./javascriptElectronMemberWrites.js";
import {
  boundedExpression,
  electronStaticValue,
} from "./electronStaticAnalysisValues.js";
import { ambientPathMayHaveChanged } from "./javascriptSemanticEffectLog.js";
import {
  GLOBAL_OBJECT_NAMES,
  unwrapPureSemanticSequenceExpression,
} from "./javascriptSemanticGlobalReference.js";
import { semanticBindingHasPriorValueWrite } from "./javascriptSemanticMutationInitializers.js";
import {
  identifierBindingId,
  semanticBindingLookupAt,
  semanticStableInitializer,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";
import {
  evaluateSemanticExpression,
  evaluateSemanticExpressionProvenance,
} from "./javascriptSemanticValues.js";
import { addLocatedFinding } from "./javascriptStaticAnalysisFindings.js";
import { argumentNode, range } from "./javascriptStaticAnalysisHelpers.js";
import type { JavaScriptFindingContext } from "./javascriptStaticAnalysisState.js";

type BridgeCallNode = t.CallExpression | t.OptionalCallExpression;

interface CordovaReference {
  readonly path: string;
  readonly candidate: boolean;
}

const CORDOVA_MARKER = /\bcordova\b/u;
const CORDOVA_MODULES: ReadonlyMap<string, readonly string[]> = new Map([
  ["cordova", ["cordova"]],
  ["cordova/exec", ["cordova", "exec"]],
]);

export const mayCallNativeBridge = (source: string): boolean =>
  CORDOVA_MARKER.test(source);

export const mayBeNativeBridgeCall = (node: BridgeCallNode): boolean => {
  const callee = unwrapJavaScriptExpression(node.callee).node;
  return t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)
    ? ["exec", "define"].includes(
        semanticStaticPropertyKey(callee.property, callee.computed) ?? "",
      )
    : true;
};

export function* finishNativeBridgeCallsSteps(
  context: JavaScriptFindingContext,
  index: JavaScriptBindingIndex,
): Generator<void> {
  const { accumulator } = context;
  const pending = accumulator.pendingNativeBridge.splice(0);
  const scan = new CordovaScan(
    index.bindings,
    accumulator.references.some(
      ({ value }) =>
        value.specifier !== null && CORDOVA_MODULES.has(value.specifier),
    ),
  );
  for (const [position, node] of pending.entries()) {
    if (position % 128 === 127) yield;
    scan.indexFactory(node);
  }
  const calls: [BridgeCallNode, CordovaReference][] = [];
  for (const [position, node] of pending.entries()) {
    if (position % 128 === 127) yield;
    const callee = scan.resolve(node.callee);
    if (callee?.path === "cordova.exec") calls.push([node, callee]);
  }
  if (calls.length === 0) return;
  yield* index.indexMemberMutationFactsSteps();
  for (const [node, { candidate }] of calls) {
    yield;
    addNativeBridgeCall(context, index, node, candidate);
  }
}

const addNativeBridgeCall = (
  context: JavaScriptFindingContext,
  index: JavaScriptBindingIndex,
  node: BridgeCallNode,
  uncertainLoader: boolean,
): void => {
  const service = argumentText(context.source, node, 2, index);
  const action = argumentText(context.source, node, 3, index);
  const { root } = electronMemberPath(node.callee);
  const candidate =
    uncertainLoader ||
    (index.bindingForReferenceAt(root) !== undefined &&
      index.mayObserve(node, node.callee));
  if (service.value === null || action.value === null)
    context.accumulator.unknownFindings += 1;
  addLocatedFinding(context, {
    collection: context.accumulator.nativeBridgeCalls,
    key: "native-bridge\0cordova",
    node,
    value: {
      bridge: "cordova",
      service: service.value,
      service_expression: service.expression,
      action: action.value,
      action_expression: action.expression,
      ...(service.derived || action.derived
        ? { value_basis: "static-value" as const }
        : {}),
      ...(candidate ? { interpretation: "candidate" as const } : {}),
      module_key: null,
      location: range(node),
    },
  });
};

const argumentText = (
  source: string,
  call: BridgeCallNode,
  position: number,
  { bindings }: JavaScriptBindingIndex,
) => {
  const spread = call.arguments
    .slice(0, position + 1)
    .find((argument) => t.isSpreadElement(argument));
  const node = spread ?? argumentNode(call.arguments[position]);
  const literal = electronStaticValue(source, node);
  if (typeof literal.value === "string")
    return { value: literal.value, expression: null, derived: false };
  const evaluated =
    node === undefined || node === spread
      ? undefined
      : evaluateSemanticExpression(node, bindings);
  return evaluated?.status === "literal" && typeof evaluated.value === "string"
    ? { value: evaluated.value, expression: null, derived: true }
    : {
        value: null,
        expression: boundedExpression(source, node),
        derived: false,
      };
};

class CordovaScan {
  readonly #factoryRequires = new Map<string, boolean>();
  readonly #modules = new Map<string, CordovaReference | undefined>();

  constructor(
    readonly state: JavaScriptSemanticAnalysisState,
    readonly loadsCordova: boolean,
  ) {}

  indexFactory(node: BridgeCallNode): void {
    const factory = argumentNode(node.arguments[1]);
    if (!t.isFunction(factory)) return;
    const [loader] = factory.params;
    if (!t.isIdentifier(loader)) return;
    const callee = this.resolve(node.callee);
    if (callee?.path !== "cordova.define") return;
    const bindingId = identifierBindingId(this.state, loader);
    if (bindingId !== undefined)
      this.#factoryRequires.set(bindingId, callee.candidate);
  }

  resolve(expression: t.Node): CordovaReference | undefined {
    const visited = new Set<string>();
    let members: readonly string[] = [];
    let node = expression;
    for (;;) {
      const path = electronMemberPath(
        unwrapPureSemanticSequenceExpression(node, this.state),
      );
      if (!path.members.every((member): member is string => member !== null))
        return undefined;
      members = [...path.members, ...members];
      if (members.length > 2) return undefined;
      const { root } = path;
      if (t.isCallExpression(root) || t.isOptionalCallExpression(root))
        return extend(this.#loadedModule(root), members);
      if (!t.isIdentifier(root)) return undefined;
      const lookup = semanticBindingLookupAt(this.state, root, root.name);
      if (lookup.kind === "ambient")
        return this.#globalReference(root.name, members);
      if (lookup.kind !== "binding") return undefined;
      const { binding } = lookup;
      if (visited.has(binding.bindingId)) return undefined;
      visited.add(binding.bindingId);
      const module = this.#boundModule(root, binding.bindingId);
      if (module !== undefined) return extend(module, members);
      const initializer = this.#declaredValue(binding);
      if (initializer === undefined) return undefined;
      node = initializer;
    }
  }

  #globalReference(
    root: string,
    members: readonly string[],
  ): CordovaReference | undefined {
    const namespaced = GLOBAL_OBJECT_NAMES.includes(root);
    const path = namespaced ? members : [root, ...members];
    return path[0] === "cordova"
      ? {
          path: path.join("."),
          candidate:
            ambientPathMayHaveChanged(this.state, ["global", ...path]) ||
            (namespaced &&
              ambientPathMayHaveChanged(this.state, ["global", root])),
        }
      : undefined;
  }

  #boundModule(
    root: t.Identifier,
    bindingId: string,
  ): CordovaReference | undefined {
    if (!this.#modules.has(bindingId))
      this.#modules.set(bindingId, this.#moduleOrigin(root));
    return this.#modules.get(bindingId);
  }

  #moduleOrigin(node: t.Node): CordovaReference | undefined {
    if (!this.loadsCordova) return undefined;
    const { status, origins } = evaluateSemanticExpressionProvenance(
      node,
      this.state,
    );
    const [origin] = origins;
    if (origin === undefined || origins.length !== 1) return undefined;
    const { specifier, importedPath, resolutionMode } = origin;
    const interop =
      resolutionMode !== "require" &&
      ["*", "default"].includes(importedPath[0] ?? "");
    return moduleReference(
      specifier,
      interop ? importedPath.slice(1) : importedPath,
      status !== "module",
    );
  }

  #loadedModule(call: BridgeCallNode): CordovaReference | undefined {
    const specifier = stringValue(call.arguments[0]);
    if (specifier === undefined || !CORDOVA_MODULES.has(specifier))
      return undefined;
    const callee = unwrapJavaScriptExpression(call.callee).node;
    const loader = t.isIdentifier(callee)
      ? semanticBindingLookupAt(this.state, callee, callee.name)
      : undefined;
    if (loader?.kind === "binding") {
      const candidate = this.#factoryRequires.get(loader.binding.bindingId);
      if (candidate !== undefined)
        return moduleReference(
          specifier,
          [],
          candidate ||
            semanticBindingHasPriorValueWrite(call, loader.binding, this.state),
        );
    }
    const loaded = this.#moduleOrigin(call);
    if (loaded !== undefined || t.isIdentifier(callee)) return loaded;
    const target = this.resolve(callee);
    return target?.path === "cordova.require"
      ? moduleReference(specifier, [], target.candidate)
      : undefined;
  }

  #declaredValue(binding: JavaScriptSemanticBindingState): t.Node | undefined {
    const initializer = semanticStableInitializer(binding, this.state)?.node;
    if (initializer === undefined) return undefined;
    const declarator = this.state.parentsByNode.get(initializer);
    return t.isVariableDeclarator(declarator) && t.isIdentifier(declarator.id)
      ? initializer
      : undefined;
  }
}

const extend = (
  reference: CordovaReference | undefined,
  members: readonly string[],
): CordovaReference | undefined =>
  reference === undefined
    ? undefined
    : { ...reference, path: [reference.path, ...members].join(".") };

const moduleReference = (
  specifier: string,
  members: readonly string[],
  candidate: boolean,
): CordovaReference | undefined => {
  const base = CORDOVA_MODULES.get(specifier);
  return base === undefined
    ? undefined
    : { path: [...base, ...members].join("."), candidate };
};
