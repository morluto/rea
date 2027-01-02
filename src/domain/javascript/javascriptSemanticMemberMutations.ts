import { appendAll } from "../appendAll.js";
import { appendToMapList } from "../appendToMapList.js";
import { builtinResourceReleases } from "./javascriptBuiltinResourceMethods.js";
import { isExpressFactoryCall } from "./javascriptExpressProvenance.js";
import * as t from "@babel/types";
import { semanticKnownSymbolKey } from "./javascriptSemanticPropertyKeys.js";
import {
  createAmbientPathResolver,
  createGlobalPathReader,
  retainSemanticAmbientEffect,
} from "./javascriptSemanticAmbientWrites.js";
import { isUnmodifiedGlobalReference } from "./javascriptSemanticGlobalReference.js";
import {
  isSemanticModuleConversion,
  semanticConvertedModuleReferences,
} from "./javascriptModuleInterop.js";
import { isIntrinsicKeyedCollectionEntryCall } from "./javascriptSemanticIntrinsicInstances.js";
import { JavaScriptSemanticWorkMeter } from "./javascriptSemanticWorkAllowance.js";
import {
  isIntrinsicTypedArrayConstruction,
  isTypedArrayNumericIndex,
} from "./javascriptSemanticTypedArrays.js";

import {
  semanticGlobalBuiltinEffectOrigin,
  semanticEffectMayReachOriginalGlobalBuiltin,
  semanticMutableBuiltinOrigin,
  semanticRequireExportsIdentity,
  semanticRequireOrigin,
  semanticRequireOriginCandidate,
  semanticAcquiredModuleOrigin,
  hasModuleAcquisitionSyntax,
  semanticRequireLoaderAt,
  hasSemanticCreateRequireFactoryOrigin,
} from "./javascriptSemanticRequireOrigin.js";

import {
  resolveSemanticBindingState,
  semanticBindingLookupAt,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticBindingState,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticMemberEffect,
} from "./javascriptSemanticState.js";
import {
  clearSemanticValueCaches,
  evaluateSemanticBinding,
  evaluateSemanticExpression,
  evaluateSemanticExpressionProvenance,
  semanticSelectedBranchNodesAt,
} from "./javascriptSemanticValues.js";
import {
  bindingHasMemberWrites,
  bindingProjectedContentsMayChangeAt,
  semanticAmbientArrayIterationUnknown,
  semanticArrayPrototypeIterationMayChange,
  semanticBindingStoresAtOrBelow,
  semanticEscapedStorePaths,
  semanticStoredSourcesReaching,
} from "./javascriptSemanticEffectLog.js";
import { semanticContainer } from "./javascriptSemanticSlots.js";
import { typeScriptEnumInitializer } from "./javascriptTypeScriptEnums.js";
import {
  hasFreshProjectedReceiver,
  semanticProjectedSourceFactsAtRead,
  semanticCapturedSelectionsAfterPropertyRead,
  semanticShiftCapturedSelections,
  semanticNormalizeCapturedSelections,
  type SemanticCapturedSelection,
} from "./javascriptSemanticProjectedSources.js";

import {
  semanticArrayPropertyReferences,
  semanticClassCandidates,
  semanticClassPropertyReferences,
  semanticClassAccessorReferences,
  semanticObjectPropertyReferences,
  semanticObjectAccessorReferences,
  semanticNativePrototypeChain,
} from "./javascriptSemanticObjectReferences.js";
import type { JavaScriptSemanticObjectReference } from "./javascriptSemanticObjectReference.js";
import {
  semanticIterationSources,
  semanticPropertyReadSources,
  type SemanticPropertyReadSource,
} from "./javascriptSemanticIterationSources.js";
import type {
  IterationSourceValue,
  SemanticIterationSource,
} from "./javascriptSemanticIterationFacts.js";
import { semanticGetterReceiverReferences } from "./javascriptSemanticGetterResults.js";
import { semanticCallableResultExpressions } from "./javascriptSemanticCallableResults.js";
import {
  createSemanticReturnedReferences,
  type SemanticReturnedReference,
} from "./javascriptSemanticReturnedReferences.js";
import {
  semanticMutationInitializers,
  semanticBindingAtRead,
  semanticCaptureOrderingIdentity,
  semanticArrayPatternCloseScope,
  semanticArrayPatternAcquisitionEffect,
  semanticScopeExitEffect,
} from "./javascriptSemanticMutationInitializers.js";
import {
  javaScriptDefinitionKeyCoercions,
  javaScriptDefinitionTimeExpressions,
  javaScriptExecutions,
  type JavaScriptExecution,
} from "./javascriptSemanticExecutionPoints.js";
import {
  semanticArrayPatternCloseSelection,
  semanticKnownArrayIteration,
  semanticReferenceSourcesInactive,
  semanticSelectedReferenceSlot,
} from "./javascriptSemanticReferenceSources.js";
import { semanticCopiedReferencePath } from "./javascriptSemanticCopiedReferencePaths.js";
import {
  semanticArgumentStaysInSource,
  semanticDirectInvocationArgument,
} from "./javascriptSemanticDirectInvocations.js";
import {
  semanticArrayIndex,
  joinSemanticPropertyPaths,
  SemanticPropertyPathCoverage,
  semanticPropertyPathKeyMatches,
  type JavaScriptSemanticPropertyPath,
} from "./javascriptSemanticPropertyPaths.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import {
  traverseJavaScriptValueAstSteps,
  childNodes,
} from "./javascriptSemanticTraversal.js";
import {
  primitiveOwnKeys,
  semanticStaticPropertyKey,
  semanticMemberChain,
  semanticWriteTargets,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";

type PropertyPath = JavaScriptSemanticPropertyPath;
interface MutationSelectionContext {
  readonly awaitDepths?: readonly number[] | undefined;
  readonly memberReadAt?: t.Node | undefined;
  readonly capturedSelections?:
    | readonly SemanticCapturedSelection[]
    | undefined;
}

type ValueEffect = "write" | "escape";
type MemberOperation = ValueEffect | "delete" | "receiver-escape";

const propertyWriteOperation = (site: t.Node): "write" | "delete" =>
  t.isUnaryExpression(site, { operator: "delete" }) ? "delete" : "write";

const collapsedAwaitDepths = (
  selection: MutationSelectionContext | undefined,
  depth: number,
): readonly number[] | undefined =>
  selection?.awaitDepths?.includes(depth) ? [0] : undefined;

const localPropertyMethods = (
  root: t.Node,
  path: PropertyPath,
  accessor: "get" | "set" | "invoke",
  state: JavaScriptSemanticAnalysisState,
  keyMayExist: (
    key: PropertyPath[number] | undefined,
    kind: "get" | "set",
  ) => boolean,
  lookup: "prototype" | "own" = "prototype",
): readonly t.Function[] | undefined => {
  if (accessor !== "invoke" && !keyMayExist(path.at(-1), accessor)) return [];
  const methods = new Set<t.Function>();
  const pending: (MutationSelectionContext & {
    node: t.Node;
    path: PropertyPath;
  })[] = [{ node: root, path, memberReadAt: root }];
  const examined = new WeakMap<t.Node, Set<string>>();
  const nativeReaders = new Map<
    string,
    ReturnType<typeof createGlobalPathReader>
  >();
  const nativeRead = (
    prototype: "Object" | "Array",
    key: string,
    at: t.Node,
  ) => {
    const identity = JSON.stringify([prototype, key]);
    let read = nativeReaders.get(identity);
    if (read === undefined) {
      read = createGlobalPathReader(state, [prototype, "prototype", key]);
      nativeReaders.set(identity, read);
    }
    return read(at);
  };
  let selections = 0;
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const current = pending[cursor]!;
    const node = unwrapJavaScriptExpression(current.node).node;
    const key = JSON.stringify([
      current.path,
      current.capturedSelections?.map(({ at, depth, ownEnumerable }) => [
        at.start,
        at.end,
        depth,
        ownEnumerable,
      ]),
    ]);
    const paths = examined.get(node) ?? new Set<string>();
    if (paths.has(key)) continue;
    paths.add(key);
    examined.set(node, paths);
    if (++selections > state.precision.alias_selections) {
      state.observations.valueResourceLimits.add("alias-selections");
      return undefined;
    }
    if (
      t.isFunction(node) &&
      (accessor === "invoke" ||
        t.isObjectMethod(node) ||
        t.isClassMethod(node)) &&
      current.path.length === 0
    ) {
      methods.add(node);
      continue;
    }
    if (t.isIdentifier(node)) {
      const binding = resolveSemanticBindingState(state, node, node.name);
      if (binding === undefined) {
        if (accessor === "invoke") return undefined;
        continue;
      }
      if (
        accessor === "invoke" &&
        !semanticBindingAtRead(binding, node, state).hasDefiniteInitializer
      )
        return undefined;
      const selected = semanticProjectedSourceFactsAtRead(
        binding,
        node,
        current.path,
        state,
        true,
        current.memberReadAt,
        current.capturedSelections,
        false,
        // A spread copy escapes the copied values. That must not make the
        // source's own accessors unknown, or the next read escapes the
        // receiver itself.
        accessor === "invoke",
      );
      if (selected === undefined) return undefined;
      for (const source of selected.sources)
        pending.push({
          node: source.node,
          path: source.path,
          memberReadAt: current.memberReadAt,
          capturedSelections: semanticNormalizeCapturedSelections([
            ...(semanticShiftCapturedSelections(
              current.capturedSelections,
              source.path.length - current.path.length,
            ) ?? []),
            ...(source.capturedSelections ?? []),
          ]),
        });
    } else if (
      t.isMemberExpression(node) ||
      t.isOptionalMemberExpression(node)
    ) {
      pending.push({
        node: node.object,
        path: [
          semanticStaticPropertyKey(node.property, node.computed),
          ...current.path,
        ],
        memberReadAt: current.memberReadAt,
        capturedSelections: semanticShiftCapturedSelections(
          current.capturedSelections,
          1,
        ),
      });
    } else if (
      current.path.length > 0 &&
      (t.isObjectExpression(node) || t.isArrayExpression(node))
    ) {
      const [selected, ...remaining] = current.path;
      if (
        accessor === "invoke" &&
        lookup === "prototype" &&
        !current.capturedSelections?.some(
          (capture) => capture.depth === 1 && capture.ownEnumerable,
        )
      ) {
        for (const prototype of semanticNativePrototypeChain(
          node,
          selected!,
          state,
        )) {
          if (selected === null || typeof selected === "object")
            return undefined;
          const at = current.memberReadAt ?? root;
          const member = nativeRead(prototype, String(selected), at);
          if (member.status === "unknown" || member.status === "unrelated")
            return undefined;
          if (member.status === "replacement") {
            pending.push({
              node: member.value,
              path: remaining,
              memberReadAt: at,
              capturedSelections: semanticShiftCapturedSelections(
                current.capturedSelections,
                -1,
              ),
            });
            break;
          }
          const link = nativeRead(prototype, "__proto__", at);
          if (link.status === "unknown" || link.status === "unrelated")
            return undefined;
          if (link.status === "replacement") {
            pending.push({ ...current, node: link.value });
            break;
          }
        }
      }
      const references = t.isArrayExpression(node)
        ? semanticArrayPropertyReferences(node, [selected!], state)
        : remaining.length === 0 && accessor !== "invoke"
          ? semanticObjectAccessorReferences(
              node,
              selected!,
              state,
              accessor,
              lookup,
            )
          : semanticObjectPropertyReferences(node, [selected!], state);
      for (const source of references) {
        if (
          source.inherited &&
          current.capturedSelections?.some(
            (capture) => capture.depth === 1 && capture.ownEnumerable,
          )
        )
          continue;
        pending.push({
          node: source.node,
          path: [...source.path, ...remaining],
          memberReadAt: current.memberReadAt,
          capturedSelections: semanticCapturedSelectionsAfterPropertyRead(
            current.capturedSelections,
            source,
          ),
        });
      }
    } else if (
      (t.isClass(node) || t.isNewExpression(node)) &&
      current.path.length > 0
    ) {
      const [selected, ...remaining] = current.path;
      const owners = t.isClass(node)
        ? [node]
        : semanticClassCandidates(node.callee, state);
      for (const owner of owners) {
        const selection = {
          owner,
          kind: t.isClass(node) ? ("static" as const) : ("instance" as const),
        };
        const references =
          remaining.length > 0
            ? semanticClassPropertyReferences(selection, [selected!], state)
            : accessor === "invoke"
              ? semanticClassPropertyReferences(selection, [selected!], state)
              : lookup === "own"
                ? []
                : semanticClassAccessorReferences(
                    selection,
                    selected!,
                    state,
                    accessor,
                  );
        for (const source of references)
          pending.push({
            node: source.node,
            path: [...source.path, ...remaining],
            memberReadAt: current.memberReadAt,
            capturedSelections: semanticCapturedSelectionsAfterPropertyRead(
              current.capturedSelections,
              source,
            ),
          });
      }
    } else {
      const references = branchReferenceValues(node, current.path);
      if (accessor === "invoke" && references.length === 0) {
        const value = evaluateSemanticExpression(
          node,
          state,
          current.memberReadAt,
        );
        if (!["literal", "union", "object", "array"].includes(value.status))
          return undefined;
      }
      for (const source of references) pending.push({ ...current, ...source });
    }
  }
  return [...methods];
};

type AccessorEffectOperand =
  | { readonly kind: "escape"; readonly node: t.Node }
  | {
      readonly kind: "store";
      readonly node: t.Node;
      readonly path: PropertyPath;
      readonly target: t.MemberExpression;
      readonly guards: SemanticIterationSource;
    }
  | {
      readonly kind: "write" | "delete";
      readonly node: t.Node;
      readonly key: PropertyPath[number];
    }
  | {
      readonly kind: "read";
      readonly node: t.Node;
      readonly path: PropertyPath;
      readonly lookup: "prototype" | "own";
      readonly invoke?: true;
      readonly guards?: SemanticPropertyReadSource;
    }
  | {
      readonly kind: "invoke";
      readonly node: t.Node;
      readonly invocation?: t.CallExpression | t.OptionalCallExpression;
    };

const accessorOperands = new WeakMap<
  t.Function,
  readonly AccessorEffectOperand[]
>();

const accessorEffectOperands = (
  method: t.Function,
): readonly AccessorEffectOperand[] => {
  const cached = accessorOperands.get(method);
  if (cached !== undefined) return cached;
  const operands: AccessorEffectOperand[] = [];
  const escape = (nodes: readonly t.Node[]): void => {
    for (const node of nodes) operands.push({ kind: "escape", node });
  };
  const writeOnly = new WeakSet<t.Node>();
  const apply = (execution: JavaScriptExecution): void => {
    const { node } = execution;
    switch (execution.kind) {
      case "property-write":
        for (const target of semanticWriteTargets(execution.target)) {
          if (!execution.readsFirst) writeOnly.add(target);
          if (!t.isIdentifier(target))
            operands.push({
              kind: propertyWriteOperation(node),
              node: target.object,
              key: semanticStaticPropertyKey(target.property, target.computed),
            });
        }
        return;
      case "property-read":
        if (
          (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) &&
          !writeOnly.has(node)
        )
          operands.push({
            kind: "read",
            node: node.object,
            path: [semanticStaticPropertyKey(node.property, node.computed)],
            lookup: "prototype",
          });
        return;
      case "call":
      case "construction":
      case "tagged-template":
        if (t.isTaggedTemplateExpression(node))
          operands.push({ kind: "invoke", node: node.tag });
        else if (
          t.isCallExpression(node) ||
          t.isOptionalCallExpression(node) ||
          t.isNewExpression(node)
        )
          operands.push({
            kind: "invoke",
            node: node.callee,
            ...(t.isNewExpression(node) ? {} : { invocation: node }),
          });
        escape(execution.operands);
        return;
      case "destructuring":
      case "property-copy":
      case "thenable":
      case "module-evaluation":
      case "enumeration":
        return;
      case "class-definition":
      case "coercion":
      case "disposal":
      case "iteration":
      case "suspension":
      case "decorator":
      case "dynamic-import":
      case "dynamic-scope":
      case "jsx-element":
      case "unsupported-syntax":
        escape(execution.operands);
        return;
      default:
        execution satisfies never;
    }
  };
  const pending: { node: t.Node; parent: t.Node | null }[] = [
    { node: method.body, parent: method },
  ];
  while (pending.length > 0) {
    const { node, parent } = pending.pop()!;
    if (t.isFunction(node) || t.isClass(node)) {
      if (t.isClass(node))
        for (const execution of javaScriptExecutions(node, parent))
          apply(execution);
      escape(javaScriptDefinitionKeyCoercions(node));
      for (const child of javaScriptDefinitionTimeExpressions(node).reverse())
        pending.push({ node: child, parent: node });
      continue;
    }
    for (const execution of javaScriptExecutions(node, parent))
      apply(execution);
    for (const source of semanticIterationSources(node, parent))
      if (source.kind === "reference-store" && source.target !== undefined)
        operands.push({
          kind: "store",
          node: source.node,
          path: source.projection,
          target: source.target,
          guards: source,
        });
    for (const source of semanticPropertyReadSources(node, parent))
      operands.push({
        kind: "read",
        node: source.node,
        path: source.projection,
        lookup: source.lookup,
        ...(source.invoke ? { invoke: true } : {}),
        guards: source,
      });
    for (const child of childNodes(node).reverse())
      pending.push({ node: child, parent: node });
  }
  accessorOperands.set(method, operands);
  return operands;
};

export function* collectSemanticMemberMutationsSteps(
  program: t.Program,
  state: JavaScriptSemanticAnalysisState,
  mayObserve: JavaScriptBindingIndex["mayObserve"],
): Generator<void, ReadonlyMap<t.VariableDeclarator, t.AssignmentPattern>> {
  const firstArrayDefaults = new Map<
    t.VariableDeclarator,
    t.AssignmentPattern
  >();
  const deferredMapReceivers = new Set<
    t.CallExpression | t.OptionalCallExpression
  >();
  const work = new JavaScriptSemanticWorkMeter(state.memberMutationAllowance);
  // The binding pass already retained callable nodes. Ordinary data-only code
  // must not pay an alias walk for every member read or assignment.
  const accessorKeys = {
    get: new Set<string | null>(),
    set: new Set<string | null>(),
  };
  for (const node of state.callableNodesById.values())
    if (
      (t.isObjectMethod(node) || t.isClassMethod(node)) &&
      (node.kind === "get" || node.kind === "set")
    )
      accessorKeys[node.kind].add(
        semanticStaticPropertyKey(node.key, node.computed),
      );
  const accessorKeyMayExist = (
    key: PropertyPath[number] | undefined,
    kind: "get" | "set",
  ): boolean => {
    const keys = accessorKeys[kind];
    return (
      keys.has(null) ||
      (key === null || typeof key === "object"
        ? keys.size > 0
        : keys.has(String(key)))
    );
  };
  const returnedReferences = createSemanticReturnedReferences(state);
  const hasModuleAcquisitions = hasModuleAcquisitionSyntax(state);
  const directModuleReturns = createSemanticReturnedReferences(
    state,
    "direct-call",
  );
  const awaitedModuleReturns = createSemanticReturnedReferences(
    state,
    "awaited-call",
  );
  const isInvocation = (node: t.Node) =>
    t.isCallExpression(node) ||
    t.isOptionalCallExpression(node) ||
    t.isNewExpression(node);
  const moduleReturnReferences = (
    expression: t.Node,
    awaited: boolean,
  ): readonly SemanticReturnedReference[] => {
    if (!hasModuleAcquisitions || !isInvocation(expression)) return [];
    return (awaited ? awaitedModuleReturns : directModuleReturns)(
      expression.callee,
      t.isNewExpression(expression) ? undefined : expression,
    ).references;
  };
  const referenceStoreEscapes = (target: t.MemberExpression): boolean =>
    state.escapingReferenceStores.has(target) ||
    (localPropertyMethods(
      target.object,
      [semanticStaticPropertyKey(target.property, target.computed)],
      "set",
      state,
      accessorKeyMayExist,
    )?.length ?? 1) > 0;
  const markPropertyReadEffects = (
    site: t.Node,
    root: t.Node,
    path: PropertyPath,
    lookup: "prototype" | "own" = "prototype",
    invoke = false,
  ): void => {
    if (!invoke && !accessorKeyMayExist(path.at(-1), "get")) return;
    const pending = [{ node: root, path, lookup, invoke }];
    const examined = new Set<string>();
    const effects: {
      kind: MemberOperation;
      node: t.Node;
      path: PropertyPath;
    }[] = [];
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const {
        node: selectedRoot,
        path: selected,
        lookup: selectedLookup,
        invoke: selectedInvoke,
      } = pending[cursor]!;
      const identity = JSON.stringify([
        selectedRoot.start,
        selectedRoot.end,
        selected,
        selectedLookup,
        selectedInvoke,
      ]);
      if (examined.has(identity)) continue;
      examined.add(identity);
      if (examined.size > state.precision.alias_selections) {
        state.observations.valueResourceLimits.add("alias-selections");
        effects.length = 0;
        effects.push({ kind: "escape", node: root, path: [] });
        break;
      }
      const receiver = selected.slice(0, -1);
      if (
        selectedInvoke &&
        (localPropertyMethods(
          selectedRoot,
          selected,
          "invoke",
          state,
          accessorKeyMayExist,
          selectedLookup,
        )?.length ?? 1) > 0
      )
        effects.push({ kind: "escape", node: selectedRoot, path: receiver });
      const methods = localPropertyMethods(
        selectedRoot,
        selected,
        "get",
        state,
        accessorKeyMayExist,
        selectedLookup,
      );
      if (methods === undefined) {
        effects.push({ kind: "escape", node: selectedRoot, path: receiver });
        continue;
      }
      for (const method of methods) {
        if (!t.isObjectMethod(method) && !t.isClassMethod(method)) continue;
        const callables: t.Function[] = [method];
        const visitedCallables = new Set<t.Function>();
        for (let index = 0; index < callables.length; index++) {
          const callable = callables[index]!;
          if (visitedCallables.has(callable)) continue;
          visitedCallables.add(callable);
          for (const operand of accessorEffectOperands(callable)) {
            if (operand.kind === "invoke") {
              for (const target of returnedReferences(
                operand.node,
                operand.invocation,
              ).callables)
                if (!target.generator) callables.push(target);
              continue;
            }
            if (
              (operand.kind === "store" || operand.kind === "read") &&
              operand.guards !== undefined &&
              semanticReferenceSourcesInactive(operand.guards, state)
            )
              continue;
            if (
              operand.kind === "store" &&
              !referenceStoreEscapes(operand.target)
            )
              continue;
            if (
              operand.kind === "read" &&
              !operand.invoke &&
              !accessorKeyMayExist(operand.path.at(-1), "get")
            )
              continue;
            for (const reference of semanticGetterReceiverReferences(
              method,
              operand.node,
              state,
            )) {
              const receiverReference = reference.node === method;
              const targetRoot = receiverReference
                ? selectedRoot
                : reference.node;
              const target = [
                ...(receiverReference
                  ? [...receiver, ...reference.path]
                  : reference.path),
                ...(operand.kind === "store" ? operand.path : []),
              ];
              if (
                operand.kind === "escape" ||
                operand.kind === "store" ||
                reference.escapes ||
                t.isSuper(operand.node)
              )
                effects.push({
                  kind: "escape",
                  node: targetRoot,
                  path: target,
                });
              else if (operand.kind === "read")
                pending.push({
                  node: targetRoot,
                  path: [...target, ...operand.path],
                  lookup: operand.lookup,
                  invoke: operand.invoke === true,
                });
              else
                effects.push({
                  kind: operand.kind,
                  node: targetRoot,
                  path: [...target, operand.key],
                });
            }
          }
        }
      }
    }
    if (effects.length > 0) state.projectedPropertyReadSites.add(site);
    for (const effect of effects)
      markValue(effect.node, effect.path, new Set(), effect.kind, site);
  };
  const parents = state.parentsByNode;
  const observablePaths = observableMutationPaths(
    state,
    moduleReturnReferences,
  );
  const recordedRequiredEffects = new Set<string>();
  let recordedEffectCount = 0;
  const recordRequiredEffect = (
    specifier: string,
    path: PropertyPath,
    effect: ValueEffect,
    node: t.Node | undefined,
    loaderAuthority?: "candidate",
    receiverEscape?: true,
  ): void => {
    const identity = semanticRequireExportsIdentity(specifier, path, {
      contents: effect === "escape",
    });
    let effectPath = identity.path;
    if (
      effect === "escape" &&
      identity.specifier === "process" &&
      effectPath.length === 2 &&
      (effectPath[0] === "env" || effectPath[0] === "argv")
    ) {
      const selected = effectPath[1];
      if (
        (typeof selected === "string" || typeof selected === "number") &&
        (effectPath[0] === "env"
          ? !Object.hasOwn(Object.prototype, selected)
          : selected === "length" || semanticArrayIndex(selected) !== null)
      )
        return;
      effectPath = [effectPath[0], null];
    }
    const key = JSON.stringify([
      "required",
      identity.specifier,
      effect,
      loaderAuthority,
      receiverEscape,
      effectPath,
      node?.start,
      node?.end,
    ]);
    if (recordedRequiredEffects.has(key)) return;
    recordedRequiredEffects.add(key);
    recordedEffectCount += 1;
    appendToMapList(state.requiredModuleEffects, identity.specifier, {
      path: effectPath,
      node,
      kind: effect,
      ...(loaderAuthority === undefined ? {} : { loaderAuthority }),
      ...(receiverEscape === undefined ? {} : { receiverEscape }),
    });
  };
  const objectIdentities = new WeakMap<object, number>();
  let objectIdentityCount = 0;
  const objectIdentity = (value: object | undefined): number | undefined => {
    if (value === undefined) return undefined;
    let identity = objectIdentities.get(value);
    if (identity === undefined) {
      identity = objectIdentityCount++;
      objectIdentities.set(value, identity);
    }
    return identity;
  };
  const recordedBindingEffects = new WeakMap<
    JavaScriptSemanticMemberEffect[],
    Set<string>
  >();
  const recordBindingEffect = (
    records: JavaScriptSemanticMemberEffect[],
    effect: JavaScriptSemanticMemberEffect,
  ): boolean => {
    const fields: {
      readonly [Field in keyof JavaScriptSemanticMemberEffect]-?: unknown;
    } = {
      path: effect.path,
      node: objectIdentity(effect.node),
      assignedSources: effect.assignedSources?.map((source) =>
        objectIdentity(source),
      ),
      receiverInitializers: effect.receiverInitializers?.map((initializer) =>
        objectIdentity(initializer),
      ),
      receiverIdentity: effect.receiverIdentity,
      receiverAt: objectIdentity(effect.receiverAt),
      receiverEscape: effect.receiverEscape,
    };
    const key = JSON.stringify(fields);
    let recorded = recordedBindingEffects.get(records);
    if (recorded === undefined) {
      recorded = new Set();
      recordedBindingEffects.set(records, recorded);
    }
    if (recorded.has(key)) return false;
    recorded.add(key);
    records.push(effect);
    return true;
  };
  for (const { path, node } of state.ambientWriteEffects)
    if (
      path[0] === "global" &&
      (path[1] === "process" || path[1] === "console") &&
      path.length > 2 &&
      node !== undefined &&
      semanticEffectMayReachOriginalGlobalBuiltin(node, state, path[1])
    )
      recordRequiredEffect("node:" + path[1], path.slice(2), "write", node);
  const selections = new Map<string, readonly string[]>();
  const coveringPaths = new Map<string, SemanticPropertyPathCoverage>();
  state.arrayIterationUnknown = semanticAmbientArrayIterationUnknown(state);
  const resolvedBindings = new WeakMap<
    t.Node,
    JavaScriptSemanticBindingState | null
  >();
  const resolveBinding = (
    node: t.Node,
    name: string,
  ): JavaScriptSemanticBindingState | undefined => {
    const cached = resolvedBindings.get(node);
    if (cached !== undefined) return cached ?? undefined;
    const resolved = resolveSemanticBindingState(state, node, name);
    resolvedBindings.set(node, resolved ?? null);
    return resolved;
  };
  const nodeIdentities = new WeakMap<t.Node, number>();
  let nextNodeIdentity = 0;
  const nodeIdentity = (node: t.Node | undefined): number | null => {
    if (node === undefined) return null;
    const prior = nodeIdentities.get(node);
    if (prior !== undefined) return prior;
    const identity = nextNodeIdentity++;
    nodeIdentities.set(node, identity);
    return identity;
  };
  const captureIdentity = ({ at, ownEnumerable }: SemanticCapturedSelection) =>
    ownEnumerable ? at : semanticCaptureOrderingIdentity(at, parents);
  const capturedSelectionKey = (
    captures: readonly SemanticCapturedSelection[] | undefined,
  ) =>
    captures?.map((capture) => [
      nodeIdentity(captureIdentity(capture)),
      capture.depth,
      capture.ownEnumerable === true,
    ]);
  const captureKeys = new WeakMap<
    JavaScriptSemanticBindingState,
    Map<string, string>
  >();
  const captureKeyOf = (
    binding: JavaScriptSemanticBindingState,
    originAt: t.Node | undefined,
    ownerInitializer: t.Node | undefined,
  ): string => {
    let byPosition = captureKeys.get(binding);
    if (byPosition === undefined) {
      byPosition = new Map();
      captureKeys.set(binding, byPosition);
    }
    const positionKey = `${originAt?.start ?? "u"}:${originAt?.end ?? "u"}:${
      ownerInitializer?.start ?? "u"
    }:${ownerInitializer?.end ?? "u"}`;
    const cached = byPosition.get(positionKey);
    if (cached !== undefined) return cached;
    const created = JSON.stringify([
      binding.bindingId,
      originAt?.start,
      originAt?.end,
      ownerInitializer?.start,
      ownerInitializer?.end,
    ]);
    byPosition.set(positionKey, created);
    return created;
  };
  const lifetimeKey = (captureKey: string, path: PropertyPath): string =>
    `${captureKey.slice(0, -1)},${JSON.stringify(path)}]`;
  const pendingReferences: (MutationSelectionContext & {
    readonly initializer: JavaScriptSemanticBindingState["referenceInitializers"][number];
    readonly path: PropertyPath;
    readonly bindings: ReadonlySet<string>;
    readonly operation: MemberOperation;
    readonly mutation?: t.Node;
    readonly originAt: t.Node | undefined;
    readonly widenedGetterResult?: true;
    readonly definiteReceiver: boolean;
    readonly assignedSources?: readonly SemanticIterationSource[];
  })[] = [];
  const iterableReferences: IterableReference[] = [];
  const iterableReferenceKeys = new WeakMap<t.Node, Set<string>>();
  const deferIterable = (reference: IterableReference): void => {
    const keys = iterableReferenceKeys.get(reference.node) ?? new Set<string>();
    const key = JSON.stringify([
      reference.projection,
      reference.path,
      reference.fallbackPath,
      reference.operation,
      reference.mutation?.start,
      reference.mutation?.end,
      reference.originAt?.start,
      reference.originAt?.end,
      reference.memberReadAt?.start,
      reference.memberReadAt?.end,
      capturedSelectionKey(reference.capturedSelections),
      reference.awaitDepths ?? [],
      reference.iterationOnly,
      reference.arrayPattern?.start,
      reference.widenedGetterResult === true,
      reference.definiteReceiver === true,
      reference.assignedSources?.[0]?.target?.start,
      reference.requiredSources?.map((source) => [
        source.node.start,
        source.node.end,
        source.projection,
        source.iterationSources?.map((iterable) => [
          iterable.node.start,
          iterable.node.end,
          iterable.projection,
        ]),
      ]),
      reference.fallbackSources?.map((source) => [
        source.node.start,
        source.node.end,
        source.projection,
        source.iterationSources?.map((iterable) => [
          iterable.node.start,
          iterable.node.end,
          iterable.projection,
        ]),
      ]),
      [...reference.bindings].sort(compareUnicodeCodePoints),
    ]);
    if (keys.has(key)) return;
    keys.add(key);
    iterableReferenceKeys.set(reference.node, keys);
    iterableReferences.push(reference);
  };
  const ambientPaths = createAmbientPathResolver(state, true);
  const propertyDefinitions = new WeakSet<t.Node>();
  const queryStateBudget =
    state.precision.alias_selections * QUERY_STATES_PER_ALIAS_SELECTION;
  let queryActive = false;
  let queryStates = 0;
  let queryCollapsed = false;
  const collapsedStates = new Set<string>();
  const collapsedCoverage = new Map<string, SemanticPropertyPathCoverage>();
  const collapsedQueries = new Map<string, CollapsedQuery>();
  const queryBindings = new Set<string>();
  const denseBindings = new Set<string>();
  const walkValue = (
    node: t.Node,
    path: PropertyPath,
    bindings: ReadonlySet<string>,
    operation: MemberOperation = "write",
    mutation?: t.Node,
    originAt: t.Node | undefined = mutation,
    ownerInitializer?: t.Node,
    widenedGetterResult = false,
    assignedSources?: readonly SemanticIterationSource[],
    definiteReceiver = true,
    selection?: MutationSelectionContext,
  ): void => {
    const receiverEscape = operation === "receiver-escape" ? true : undefined;
    const effect: ValueEffect =
      operation === "escape" || receiverEscape ? "escape" : "write";
    const recordModuleEffect = (
      specifier: string,
      path: PropertyPath,
      loaderAuthority?: "candidate",
    ): void =>
      recordRequiredEffect(
        specifier,
        path,
        effect,
        mutation,
        loaderAuthority,
        receiverEscape,
      );
    type JoinedProjection = {
      readonly path: PropertyPath;
      readonly definiteReceiver: boolean;
      scheduled: boolean;
    };
    type PendingValue = ReferencedValue &
      MutationSelectionContext & {
        readonly bindings: ReadonlySet<string>;
        readonly originAt: t.Node | undefined;
        readonly definiteReceiver: boolean;
        readonly exactKey?: string;
        readonly joined?: {
          readonly key: string;
          readonly value: JoinedProjection;
        };
      };
    const patternClose = semanticArrayPatternCloseScope(mutation);
    const pending: PendingValue[] = [];
    const schedule = (value: PendingValue): void => {
      work.charge();
      if (!queryCollapsed && ++queryStates > queryStateBudget)
        throw QUERY_STATE_BUDGET_EXCEEDED;
      pending.push(value);
    };
    const joinedProjections = new Map<string, JoinedProjection>();
    const exactProjections = new Map<string, Set<string>>();
    let additionalAlternatives = 0;
    let projectionsWidened = false;
    const enqueue = (candidate: PendingValue): void => {
      const expression = unwrapJavaScriptExpression(candidate.node).node;
      const binding = t.isIdentifier(expression)
        ? resolveBinding(expression, expression.name)
        : undefined;
      const call = hasModuleAcquisitions && isInvocation(expression);
      const projected =
        queryCollapsed && call && candidate.path.length > 0
          ? {
              ...candidate,
              path: [],
              awaitDepths: collapsedAwaitDepths(
                candidate,
                candidate.path.length,
              ),
            }
          : candidate;
      const value = projected.capturedSelections?.length
        ? {
            ...projected,
            capturedSelections: semanticNormalizeCapturedSelections(
              projected.capturedSelections,
              projected.path.length,
            ),
          }
        : projected;
      if (queryCollapsed) {
        const identity = JSON.stringify([
          nodeIdentity(expression),
          value.path,
          nodeIdentity(value.originAt),
          nodeIdentity(value.ownerInitializer),
          widenedGetterResult,
          value.widenedGetterResult === true,
          value.awaitDepths ?? [],
          capturedSelectionKey(value.capturedSelections),
        ]);
        if (collapsedStates.has(identity)) return;
        collapsedStates.add(identity);
        schedule({ ...value, memberReadAt: undefined });
        return;
      }
      if (binding === undefined && !call) {
        schedule(value);
        return;
      }
      const observablePath =
        binding === undefined
          ? value.path
          : observablePaths.normalize(binding.bindingId, value.path, effect);
      const unobservedPrefix =
        observablePath === null
          ? value.path
          : observablePath !== value.path
            ? observablePath.slice(0, -1)
            : undefined;
      const context = JSON.stringify([
        binding?.bindingId ?? nodeIdentity(expression),
        nodeIdentity(value.originAt),
        nodeIdentity(value.ownerInitializer),
        nodeIdentity(value.memberReadAt),
        value.definiteReceiver,
        value.path.length,
        value.widenedGetterResult === true,
        unobservedPrefix,
        value.awaitDepths ?? [],
      ]);
      const captures = capturedSelectionKey(value.capturedSelections);
      const key = JSON.stringify([context, captures]);
      if (!projectionsWidened) {
        const exact = exactProjections.get(context) ?? new Set<string>();
        const selection = JSON.stringify([captures, value.path]);
        if (exact.has(selection)) return;
        if (
          exact.size > 0 &&
          ++additionalAlternatives > state.precision.alias_selections
        ) {
          projectionsWidened = true;
          state.observations.valueResourceLimits.add("alias-selections");
          exactProjections.clear();
        } else {
          exact.add(selection);
          exactProjections.set(context, exact);
        }
      }
      const prior = joinedProjections.get(key);
      const path =
        prior === undefined
          ? value.path
          : joinSemanticPropertyPaths(prior.path, value.path);
      if (path === undefined) throw new Error("Projection depth key mismatch");
      const definiteReceiver =
        value.definiteReceiver &&
        (prior?.definiteReceiver ?? true) &&
        path.every((key) => key !== null && typeof key !== "object");
      const joined =
        prior !== undefined &&
        path === prior.path &&
        definiteReceiver === prior.definiteReceiver
          ? prior
          : { path, definiteReceiver, scheduled: false };
      joinedProjections.set(key, joined);
      if (!projectionsWidened) {
        schedule({ ...value, exactKey: key });
        return;
      }
      if (joined.scheduled) return;
      joined.scheduled = true;
      schedule({
        ...value,
        path,
        definiteReceiver,
        joined: { key, value: joined },
      });
    };
    const sitePattern =
      t.isVariableDeclarator(mutation) && t.isPattern(mutation.id)
        ? mutation.id
        : t.isAssignmentExpression(mutation) && t.isPattern(mutation.left)
          ? mutation.left
          : undefined;
    const storedBySitePattern = (node: t.Node): boolean => {
      if (sitePattern === undefined) return false;
      for (
        let ancestor: t.Node | undefined = node;
        ancestor !== undefined && ancestor !== mutation;
        ancestor = parents.get(ancestor)
      )
        if (ancestor === sitePattern) return true;
      return false;
    };
    const escapeStoredValues = (
      binding: JavaScriptSemanticBindingState,
      current: PendingValue,
      nested: ReadonlySet<string>,
      followed?: PropertyPath,
    ): void => {
      if (queryCollapsed) {
        for (const stored of storedSourceNodes([
          ...semanticStoredSourcesReaching(binding, current.path),
        ]))
          if (!primitiveStore(stored))
            enqueue({
              node: stored,
              path: [],
              bindings: nested,
              definiteReceiver: false,
              originAt: stored,
            });
        return;
      }
      for (const storedPath of semanticEscapedStorePaths(binding, current.path))
        if (storedPath !== followed)
          for (const source of semanticProjectedSourceFactsAtRead(
            binding,
            current.node,
            storedPath,
            state,
            false,
            current.memberReadAt ?? current.originAt ?? current.node,
            current.capturedSelections,
          )?.storedSources ?? [])
            if (
              !primitiveStore(source.node) &&
              !storedBySitePattern(source.node)
            )
              enqueue({
                node: source.node,
                path: source.path,
                bindings: nested,
                definiteReceiver: false,
                originAt: source.node,
                memberReadAt: current.memberReadAt,
                awaitDepths: current.awaitDepths,
                capturedSelections: semanticNormalizeCapturedSelections([
                  ...(semanticShiftCapturedSelections(
                    current.capturedSelections,
                    source.path.length - storedPath.length,
                  ) ?? []),
                  ...(source.capturedSelections ?? []),
                ]),
              });
    };
    enqueue({
      node,
      path,
      bindings,
      originAt,
      definiteReceiver,
      memberReadAt:
        selection?.memberReadAt ?? patternClose ?? mutation ?? originAt,
      awaitDepths: selection?.awaitDepths,
      capturedSelections: selection?.capturedSelections,
      ...(ownerInitializer === undefined ? {} : { ownerInitializer }),
    });
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const current = pending[cursor];
      if (current === undefined) break;
      if (
        (current.exactKey !== undefined &&
          joinedProjections.get(current.exactKey)?.scheduled === true) ||
        (current.joined !== undefined &&
          joinedProjections.get(current.joined.key) !== current.joined.value)
      )
        continue;
      const expression = unwrapJavaScriptExpression(current.node).node;
      const acquired = hasModuleAcquisitions
        ? semanticAcquiredModuleOrigin(
            expression,
            state,
            current.awaitDepths?.includes(current.path.length) === true,
          )
        : undefined;
      if (acquired !== undefined) {
        const shared = semanticMutableBuiltinOrigin(
          acquired,
          current.path,
          effect === "escape",
        );
        if (shared !== undefined)
          recordModuleEffect(shared.specifier, shared.path);
        continue;
      }
      const required = semanticRequireOriginCandidate(
        expression,
        state,
        true,
        "effect",
      );
      if (required !== undefined) {
        recordModuleEffect(
          required.origin.specifier,
          [...required.origin.importedPath, ...current.path],
          required.origin.loaderAuthority,
        );
        continue;
      }
      const converted = semanticConvertedModuleReferences(
        expression,
        current.path,
        state,
        current.awaitDepths?.includes(current.path.length) === true,
      );
      if (converted !== undefined) {
        const innerAwaitDepths = current.awaitDepths?.filter(
          (depth) => depth !== current.path.length,
        );
        for (const { node, path, preservesAwait } of converted)
          enqueue({
            node,
            path,
            bindings: current.bindings,
            definiteReceiver: false,
            originAt: node,
            memberReadAt: current.memberReadAt,
            awaitDepths: preservesAwait
              ? current.awaitDepths
              : innerAwaitDepths,
            capturedSelections: semanticShiftCapturedSelections(
              current.capturedSelections,
              path.length - current.path.length,
            ),
          });
        continue;
      }
      const globalBuiltin = semanticGlobalBuiltinEffectOrigin(
        expression,
        state,
      );
      if (globalBuiltin !== undefined) {
        recordModuleEffect(globalBuiltin.specifier, [
          ...globalBuiltin.importedPath,
          ...current.path,
        ]);
        if (!t.isIdentifier(expression)) continue;
      }
      if (t.isIdentifier(expression)) {
        let binding = resolveBinding(expression, expression.name);
        const lookup =
          binding === undefined
            ? semanticBindingLookupAt(state, expression, expression.name)
            : undefined;
        if (binding === undefined) {
          for (const path of ambientPaths(
            expression,
            current.originAt,
            effect === "escape",
            current.path.map((key) =>
              key === null || typeof key === "object" ? null : String(key),
            ),
          ).paths)
            if (
              retainSemanticAmbientEffect(
                state,
                effect,
                path,
                mutation,
                receiverEscape,
              )
            ) {
              recordedEffectCount += 1;
              clearSemanticValueCaches(state);
            }
          if (
            (["Array", "Object"].includes(expression.name) &&
              (current.path[0] === "prototype" || current.path[0] === null) &&
              semanticArrayPrototypeIterationMayChange(
                current.path.slice(1),
              )) ||
            (["globalThis", "global", "window", "self"].includes(
              expression.name,
            ) &&
              (["Array", "Object"].includes(String(current.path[0])) ||
                current.path[0] === null) &&
              (current.path[1] === "prototype" || current.path[1] === null) &&
              semanticArrayPrototypeIterationMayChange(current.path.slice(2)))
          )
            state.arrayIterationUnknown = true;
          if (lookup?.kind !== "uncertain-binding") continue;
          binding = lookup.binding;
        }
        const definiteReceiver =
          current.definiteReceiver && lookup?.kind !== "uncertain-binding";
        const captureKey = JSON.stringify([
          captureKeyOf(binding, current.originAt, current.ownerInitializer),
          current.memberReadAt?.start,
          current.memberReadAt?.end,
          current.awaitDepths ?? [],
        ]);
        const lifetime = lifetimeKey(captureKey, current.path);
        if (current.bindings.has(lifetime)) continue;
        if (!queryCollapsed) {
          if (denseBindings.has(binding.bindingId))
            throw QUERY_STATE_BUDGET_EXCEEDED;
          queryBindings.add(binding.bindingId);
        }
        let path = observablePaths.normalize(
          binding.bindingId,
          current.path,
          effect,
        );
        if (path === null) {
          if (
            effect === "escape" &&
            semanticBindingStoresAtOrBelow(binding, current.path)
          )
            escapeStoredValues(
              binding,
              current,
              new Set([...current.bindings, lifetime, captureKey]),
            );
          continue;
        }
        if (queryCollapsed && current.path.length > 0) {
          enqueue({
            node: current.node,
            path: [],
            awaitDepths: collapsedAwaitDepths(current, current.path.length),
            bindings: new Set(),
            originAt: current.originAt,
            definiteReceiver: false,
            ...(current.ownerInitializer === undefined
              ? {}
              : { ownerInitializer: current.ownerInitializer }),
          });
          continue;
        }
        const selectorIndex = path.findIndex(
          (key) => key !== null && typeof key === "object",
        );
        const selector = path[selectorIndex];
        if (selector !== null && typeof selector === "object") {
          const captureSelectionIdentity = JSON.stringify([
            current.memberReadAt?.start,
            current.memberReadAt?.end,
            capturedSelectionKey(current.capturedSelections),
          ]);
          const selectionIdentity = JSON.stringify([
            binding.bindingId,
            effect,
            path.map((key, index) =>
              index === selectorIndex
                ? { startIndex: selector.startIndex }
                : key,
            ),
            mutation?.start,
            mutation?.end,
            current.originAt?.start,
            current.originAt?.end,
            current.ownerInitializer?.start,
            current.ownerInitializer?.end,
            captureSelectionIdentity,
          ]);
          const previous = selections.get(selectionIdentity);
          let excludedKeys = selector.excludedKeys;
          if (previous !== undefined) {
            if (previous.length === 0) continue;
            const incoming = new Set(selector.excludedKeys);
            excludedKeys = previous.filter((key) => incoming.has(key));
          }
          if (previous !== undefined && excludedKeys.length === previous.length)
            continue;
          selections.set(selectionIdentity, excludedKeys);
          path = path.map((key, index) =>
            index === selectorIndex ? { ...selector, excludedKeys } : key,
          );
        }
        const origins =
          current.ownerInitializer !== undefined
            ? {
                initializers: binding.initializers.filter(
                  ({ node }) => node === current.ownerInitializer,
                ),
                referenceInitializers: [],
                directOrigins: [],
              }
            : current.originAt === undefined
              ? binding
              : semanticMutationInitializers(
                  binding,
                  current.originAt,
                  parents,
                );
        const pathState = `${JSON.stringify(binding.bindingId)}\u0001${
          effect
        }\u0001${
          effect === "write" ? path.length : -1
        }\u0001${mutation?.start ?? -1}\u0001${mutation?.end ?? -1}\u0001${
          current.originAt?.start ?? -1
        }\u0001${current.originAt?.end ?? -1}\u0001${
          current.ownerInitializer?.start ?? -1
        }\u0001${current.ownerInitializer?.end ?? -1}\u0001${widenedGetterResult}\u0001${definiteReceiver}\u0001${assignedSources?.[0]?.target?.start ?? -1}\u0001${current.memberReadAt?.start ?? -1}\u0001${current.memberReadAt?.end ?? -1}\u0001${JSON.stringify(current.awaitDepths ?? [])}`;
        const coverage = queryCollapsed ? collapsedCoverage : coveringPaths;
        let covering = coverage.get(pathState);
        if (covering === undefined) {
          covering = new SemanticPropertyPathCoverage();
          coverage.set(pathState, covering);
        }
        const captures = semanticNormalizeCapturedSelections(
          current.capturedSelections,
          path.length,
        );
        let captureIndex = 0;
        const captureContexts = captures?.length
          ? path.map((_, index) => {
              while ((captures[captureIndex]?.depth ?? Infinity) < index + 1)
                captureIndex++;
              const capture = captures[captureIndex];
              if (capture === undefined) return undefined;
              return JSON.stringify([
                nodeIdentity(captureIdentity(capture)),
                capture.depth === index + 1 && capture.ownEnumerable === true,
              ]);
            })
          : undefined;
        if (!covering.retain(path, captureContexts)) continue;
        const revisited = current.bindings.has(captureKey);
        let repeatedPrefix: PropertyPath | undefined;
        let repeatedBase = 0;
        repeat: for (
          let base = 0;
          revisited && base < current.path.length;
          base++
        )
          for (let end = base + 1; end <= current.path.length; end++) {
            const shorter =
              base === 0
                ? current.path.slice(end)
                : [...current.path.slice(0, base), ...current.path.slice(end)];
            if (!current.bindings.has(lifetimeKey(captureKey, shorter)))
              continue;
            repeatedPrefix = current.path.slice(0, end);
            repeatedBase = base;
            break repeat;
          }
        if (
          repeatedPrefix !== undefined &&
          observablePaths.repeatsUnpruned(
            binding.bindingId,
            repeatedPrefix.slice(0, repeatedBase),
            repeatedPrefix.slice(repeatedBase),
          )
        ) {
          markValue(
            current.node,
            repeatedPrefix,
            new Set(),
            "escape",
            mutation,
            current.originAt,
            current.ownerInitializer,
            widenedGetterResult,
            undefined,
            undefined,
            current,
          );
          continue;
        }
        if (
          operation === "write" &&
          (mutation === undefined || !propertyDefinitions.has(mutation))
        ) {
          const selectedPath = path;
          if (
            origins.initializers.some(
              (source) =>
                (localPropertyMethods(
                  source.node,
                  [...source.projection, ...selectedPath],
                  "set",
                  state,
                  accessorKeyMayExist,
                )?.length ?? 1) > 0,
            )
          )
            markValue(
              current.node,
              selectedPath.slice(0, -1),
              new Set(),
              "escape",
              mutation,
              current.originAt,
              current.ownerInitializer,
              false,
              undefined,
              undefined,
              current,
            );
        }
        const value =
          effect === "write" && binding.memberWrites.length === 0
            ? evaluateSemanticBinding(binding, state)
            : undefined;
        const primitiveWrite =
          value?.status === "literal" || value?.status === "union";
        const nested = new Set(current.bindings);
        nested.add(lifetime);
        nested.add(captureKey);
        let retainsInitializers = true;
        if (!primitiveWrite) {
          for (const origin of origins.directOrigins) {
            const shared = semanticMutableBuiltinOrigin(
              origin,
              path,
              effect === "escape",
            );
            if (shared !== undefined)
              recordModuleEffect(
                shared.specifier,
                shared.path,
                origin.loaderAuthority,
              );
          }
          const receiverInitializers = [
            ...origins.initializers,
            ...origins.referenceInitializers,
          ];
          const storedReceiverPath =
            effect === "write" &&
            current.path.length > 1 &&
            binding.memberWrites.some(
              (write) =>
                write.assignedSources !== undefined &&
                write.path.length < current.path.length,
            )
              ? current.path.slice(0, -1)
              : effect === "escape" &&
                  current.path.length > 0 &&
                  bindingHasMemberWrites(binding)
                ? current.path
                : undefined;
          const receiver =
            storedReceiverPath === undefined
              ? undefined
              : semanticProjectedSourceFactsAtRead(
                  binding,
                  current.node,
                  storedReceiverPath,
                  state,
                  false,
                  current.memberReadAt ?? current.originAt ?? current.node,
                  current.capturedSelections,
                );
          retainsInitializers = receiver?.retainsOrigin !== false;
          const receiverAt =
            current.path.length > 1
              ? (current.memberReadAt ?? current.originAt)
              : current.originAt;
          const added =
            effect === "escape"
              ? recordBindingEffect(binding.escapedPaths, {
                  path,
                  node: mutation,
                  receiverInitializers,
                  ...(receiverAt === undefined ? {} : { receiverAt }),
                  ...(receiverEscape === undefined ? {} : { receiverEscape }),
                })
              : recordBindingEffect(binding.memberWrites, {
                  receiverIdentity: definiteReceiver ? "definite" : "possible",
                  path,
                  node: mutation,
                  receiverInitializers,
                  ...(receiverAt === undefined ? {} : { receiverAt }),
                  ...(assignedSources === undefined ? {} : { assignedSources }),
                });
          if (added) {
            recordedEffectCount += 1;
            clearSemanticValueCaches(state);
          }
          if (receiver !== undefined) {
            for (const source of receiver.storedSources)
              enqueue({
                node: source.node,
                path:
                  effect === "write"
                    ? [...source.path, current.path.at(-1)!]
                    : source.path,
                bindings: nested,
                definiteReceiver: false,
                originAt: source.node,
                memberReadAt:
                  patternClose === undefined
                    ? current.memberReadAt
                    : source.node,
                awaitDepths: current.awaitDepths,
                capturedSelections: semanticNormalizeCapturedSelections([
                  ...(semanticShiftCapturedSelections(
                    current.capturedSelections,
                    source.path.length - storedReceiverPath!.length,
                  ) ?? []),
                  ...(source.capturedSelections ?? []),
                ]),
              });
          }
          if (effect === "escape")
            escapeStoredValues(binding, current, nested, storedReceiverPath);
          const argument = semanticDirectInvocationArgument(
            expression,
            binding,
            state,
          );
          if (argument !== undefined)
            enqueue({
              node: argument,
              path,
              bindings: nested,
              definiteReceiver: false,
              originAt: argument,
              memberReadAt: current.memberReadAt,
              awaitDepths: current.awaitDepths,
              capturedSelections: current.capturedSelections,
            });
          for (const initializer of retainsInitializers
            ? origins.initializers
            : [])
            enqueue({
              node: initializer.node,
              path: [...initializer.projection, ...path],
              bindings: nested,
              definiteReceiver:
                definiteReceiver &&
                origins.initializers.length +
                  origins.referenceInitializers.length ===
                  1,
              originAt: initializer.node,
              memberReadAt: current.memberReadAt,
              awaitDepths: current.awaitDepths,
              capturedSelections: semanticShiftCapturedSelections(
                current.capturedSelections,
                initializer.projection.length,
              ),
            });
        }
        for (const initializer of retainsInitializers
          ? origins.referenceInitializers
          : []) {
          const copiedPath = semanticCopiedReferencePath(
            initializer,
            path,
            effect,
          );
          if (copiedPath === null) continue;
          if (queryCollapsed) {
            if (semanticReferenceSourcesInactive(initializer, state)) continue;
            const iterable = referenceIterable(initializer);
            enqueue({
              node: iterable?.node ?? initializer.node,
              path: iterable?.projection ?? copiedPath,
              bindings: nested,
              definiteReceiver: false,
              originAt: initializer.node,
              awaitDepths: current.awaitDepths,
            });
            continue;
          }
          pendingReferences.push({
            initializer,
            path: copiedPath,
            bindings: nested,
            definiteReceiver:
              definiteReceiver &&
              origins.initializers.length +
                origins.referenceInitializers.length ===
                1 &&
              copiedPath.every(
                (key) => key !== null && typeof key !== "object",
              ),
            ...(assignedSources === undefined ? {} : { assignedSources }),
            operation,
            ...(widenedGetterResult ? { widenedGetterResult: true } : {}),
            originAt: initializer.node,
            memberReadAt: current.memberReadAt,
            awaitDepths: current.awaitDepths,
            capturedSelections: semanticShiftCapturedSelections(
              current.capturedSelections,
              copiedPath.length - path.length,
            ),
            ...(mutation === undefined ? {} : { mutation }),
          });
        }
      } else if (
        t.isMemberExpression(expression) ||
        t.isOptionalMemberExpression(expression) ||
        t.isTSQualifiedName(expression)
      ) {
        const qualified = t.isTSQualifiedName(expression);
        const key = qualified
          ? expression.right.name
          : semanticStaticPropertyKey(expression.property, expression.computed);
        enqueue({
          node: qualified ? expression.left : expression.object,
          path: [key, ...current.path],
          bindings: current.bindings,
          definiteReceiver: current.definiteReceiver && key !== null,
          originAt: current.originAt,
          memberReadAt: current.memberReadAt,
          awaitDepths: current.awaitDepths,
          capturedSelections: semanticNormalizeCapturedSelections([
            ...(semanticShiftCapturedSelections(
              current.capturedSelections,
              1,
            ) ?? []),
            ...(current.originAt !== undefined &&
            unwrapJavaScriptExpression(current.originAt).node === expression
              ? [{ at: current.originAt, depth: 1 }]
              : []),
          ]),
        });
      } else if (t.isAwaitExpression(expression)) {
        enqueue({
          node: expression.argument,
          path: current.path,
          bindings: current.bindings,
          definiteReceiver: false,
          originAt: current.originAt,
          memberReadAt: current.memberReadAt,
          capturedSelections: current.capturedSelections,
          awaitDepths: [
            ...new Set([...(current.awaitDepths ?? []), current.path.length]),
          ].sort((left, right) => left - right),
        });
      } else {
        const childAwaitDepths =
          t.isObjectExpression(expression) || t.isArrayExpression(expression)
            ? current.awaitDepths?.filter(
                (depth) => depth !== current.path.length,
              )
            : current.awaitDepths;
        const moduleReturns = moduleReturnReferences(
          expression,
          current.awaitDepths?.includes(current.path.length) === true,
        ).map((source) => ({
          node: source.node,
          path: [...source.projection, ...current.path],
        }));
        const ordinaryReferences =
          effect === "escape"
            ? escapedReferenceLeaves(
                expression,
                current.path,
                widenedGetterResult,
              )
            : expandedValues(expression, current.path, effect);
        const references: readonly ReferencedValue[] = [
          ...ordinaryReferences,
          ...moduleReturns,
        ];
        for (const value of references) {
          if (
            value.inherited &&
            current.capturedSelections?.some(
              (capture) => capture.depth === 1 && capture.ownEnumerable,
            )
          )
            continue;
          if (
            value.escapes &&
            (effect !== "escape" ||
              (value.widenedGetterResult && !widenedGetterResult))
          )
            markValue(
              value.node,
              value.path,
              new Set(),
              "escape",
              mutation,
              current.originAt,
              value.ownerInitializer,
              widenedGetterResult || value.widenedGetterResult === true,
              undefined,
              undefined,
              { ...current, awaitDepths: childAwaitDepths },
            );
          else if (value.iterableFallbackPath !== undefined && queryCollapsed)
            enqueue({
              node: value.node,
              path: value.iterableFallbackPath,
              bindings: current.bindings,
              definiteReceiver: false,
              originAt: current.originAt,
              awaitDepths: childAwaitDepths,
            });
          else if (value.iterableFallbackPath !== undefined)
            deferIterable({
              node: value.node,
              projection: [],
              path: value.path,
              fallbackPath: value.iterableFallbackPath,
              bindings: current.bindings,
              definiteReceiver: false,
              ...(assignedSources === undefined ? {} : { assignedSources }),
              operation,
              originAt: current.originAt,
              memberReadAt: current.memberReadAt,
              awaitDepths: childAwaitDepths,
              capturedSelections: semanticShiftCapturedSelections(
                current.capturedSelections,
                value.path.length - current.path.length,
              ),
              ...(widenedGetterResult ? { widenedGetterResult: true } : {}),
              ...(mutation === undefined ? {} : { mutation }),
            });
          else
            enqueue({
              ...value,
              bindings: current.bindings,
              definiteReceiver:
                current.definiteReceiver &&
                references.length === 1 &&
                value.inherited !== true &&
                value.escapes !== true &&
                value.widenedGetterResult !== true &&
                value.iterableFallbackPath === undefined &&
                value.ownerInitializer === undefined &&
                !t.isAwaitExpression(expression) &&
                current.path.every(
                  (key) => key !== null && typeof key !== "object",
                ) &&
                value.path.every(
                  (key) => key !== null && typeof key !== "object",
                ),
              originAt: current.originAt,
              memberReadAt: current.memberReadAt,
              awaitDepths: childAwaitDepths,
              capturedSelections: semanticNormalizeCapturedSelections([
                ...(semanticShiftCapturedSelections(
                  current.capturedSelections,
                  value.path.length - current.path.length,
                ) ?? []),
                ...(value.capturedSelectionAt === undefined
                  ? []
                  : [
                      {
                        at: value.capturedSelectionAt,
                        depth: value.path.length - current.path.length + 1,
                        ...(value.ownEnumerable
                          ? { ownEnumerable: true as const }
                          : {}),
                      },
                    ]),
              ]),
            });
        }
      }
    }
  };
  const markValue: typeof walkValue = (
    node,
    path,
    bindings,
    effect = "write",
    mutation,
    originAt = mutation,
    ownerInitializer,
    widenedGetterResult = false,
    assignedSources,
    definiteReceiver = true,
    selection,
  ) => {
    const walk = (): void =>
      walkValue(
        node,
        path,
        bindings,
        effect,
        mutation,
        originAt,
        ownerInitializer,
        widenedGetterResult,
        assignedSources,
        definiteReceiver,
        selection,
      );
    if (queryActive) return walk();
    queryActive = true;
    queryStates = 0;
    queryBindings.clear();
    try {
      walk();
    } catch (cause: unknown) {
      if (cause !== QUERY_STATE_BUDGET_EXCEEDED) throw cause;
      for (const bindingId of queryBindings) denseBindings.add(bindingId);
      state.observations.valueResourceLimits.add("alias-selections");
      collapseQuery({
        node,
        originAt,
        ownerInitializer,
        widenedGetterResult,
        awaitDepths: collapsedAwaitDepths(selection, path.length),
      });
      for (const stored of storedSourceNodes(assignedSources ?? []))
        collapseQuery({ node: stored, widenedGetterResult: false });
    } finally {
      queryActive = false;
    }
  };
  const escapeCollapsed = (query: CollapsedQuery): void => {
    queryActive = true;
    queryCollapsed = true;
    try {
      walkValue(
        query.node,
        [],
        new Set(),
        "escape",
        undefined,
        query.originAt,
        query.ownerInitializer,
        query.widenedGetterResult,
        undefined,
        undefined,
        { awaitDepths: query.awaitDepths },
      );
    } finally {
      queryCollapsed = false;
      queryActive = false;
    }
  };
  const collapseQuery = (query: CollapsedQuery): void => {
    const identity = JSON.stringify([
      nodeIdentity(query.node),
      nodeIdentity(query.originAt),
      nodeIdentity(query.ownerInitializer),
      query.widenedGetterResult,
      query.awaitDepths ?? [],
    ]);
    if (collapsedQueries.has(identity)) return;
    collapsedQueries.set(identity, query);
    escapeCollapsed(query);
  };
  const markEscaped = (
    node: t.Node,
    mutation: t.Node,
    path: PropertyPath = [],
  ): void => markValue(node, path, new Set(), "escape", mutation);
  function expandedValues(
    expression: t.Node,
    path: PropertyPath,
    effect: ValueEffect,
    widenedGetterResult = false,
  ): readonly ReferencedValue[] {
    if (
      t.isArrayExpression(expression) &&
      ((path[0] === "__proto__" &&
        (effect === "escape" || path.length > 1) &&
        semanticArrayPrototypeIterationMayChange(path.slice(1))) ||
        (path[0] === "constructor" &&
          path[1] === "prototype" &&
          semanticArrayPrototypeIterationMayChange(path.slice(2))))
    )
      state.arrayIterationUnknown = true;
    const references = referencedValues(
      expression,
      path,
      effect,
      state,
      widenedGetterResult,
    );
    return widenedGetterResult
      ? references.map((reference) => ({
          ...reference,
          escapes: true,
          widenedGetterResult: true,
        }))
      : references;
  }
  const escapedLeaves = new WeakMap<
    t.Node,
    Map<string, readonly ReferencedValue[]>
  >();
  function escapedReferenceLeaves(
    root: t.Node,
    rootPath: PropertyPath,
    widenedGetterResult: boolean,
  ): readonly ReferencedValue[] {
    if (!t.isNode(root)) return [];
    const rootKey = JSON.stringify([rootPath, widenedGetterResult]);
    const cached = escapedLeaves.get(root)?.get(rootKey);
    if (cached !== undefined) return cached;
    const leaves = collectEscapedLeaves([
      ...expandedValues(root, rootPath, "escape", widenedGetterResult),
    ]);
    const byPath = escapedLeaves.get(root) ?? new Map();
    byPath.set(rootKey, leaves);
    escapedLeaves.set(root, byPath);
    return leaves;
  }
  function retainEscapedLeaf(
    value: ReferencedValue,
    node: t.Node,
    leaves: ReferencedValue[],
    identities: Set<string>,
  ): boolean {
    if (
      hasModuleAcquisitions &&
      (t.isAwaitExpression(node) ||
        t.isImportExpression(node) ||
        t.isObjectExpression(node) ||
        t.isArrayExpression(node) ||
        isInvocation(node))
    ) {
      leaves.push(value);
      return true;
    }
    if (
      value.iterableFallbackPath !== undefined ||
      t.isMemberExpression(node) ||
      t.isOptionalMemberExpression(node) ||
      isSemanticModuleConversion(node, state)
    ) {
      leaves.push(value);
      return true;
    }
    if (!t.isIdentifier(node)) return false;
    const binding = resolveBinding(node, node.name);
    const identity = JSON.stringify([
      binding === undefined ? null : binding.bindingId,
      binding === undefined ? node.name : null,
      value.path,
      value.widenedGetterResult === true,
      value.ownerInitializer?.start,
      value.ownerInitializer?.end,
    ]);
    if (!identities.has(identity)) {
      identities.add(identity);
      leaves.push(value);
    }
    return true;
  }
  function collectEscapedLeaves(
    pending: ReferencedValue[],
  ): readonly ReferencedValue[] {
    const leaves: ReferencedValue[] = [];
    const identities = new Set<string>();
    const expanded = new WeakMap<t.Node, Set<string>>();
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const value = pending[cursor];
      if (value === undefined) break;
      const node = unwrapJavaScriptExpression(value.node).node;
      if (!t.isNode(node) || retainEscapedLeaf(value, node, leaves, identities))
        continue;
      const key = JSON.stringify([
        value.path,
        value.widenedGetterResult === true,
      ]);
      const paths = expanded.get(node) ?? new Set<string>();
      if (paths.has(key)) continue;
      paths.add(key);
      expanded.set(node, paths);
      for (const reference of expandedValues(
        node,
        value.path,
        "escape",
        value.widenedGetterResult === true,
      ))
        pending.push(reference);
    }
    return leaves;
  }
  const markReceiver = (callee: t.Node, mutation: t.Node): void => {
    const expression = unwrapJavaScriptExpression(callee).node;
    if (
      (t.isCallExpression(mutation) || t.isOptionalCallExpression(mutation)) &&
      (t.isMemberExpression(expression) ||
        t.isOptionalMemberExpression(expression)) &&
      semanticStaticPropertyKey(expression.property, expression.computed) ===
        "resolve" &&
      ["commonjs-loader", "create-require"].includes(
        semanticRequireLoaderAt(mutation, state, new Set()),
      )
    )
      return;
    if (
      (t.isMemberExpression(expression) ||
        t.isOptionalMemberExpression(expression)) &&
      !state.retainedGlobalCallReceivers.has(expression.object)
    )
      markValue(expression.object, [], new Set(), "receiver-escape", mutation);
  };
  const markTarget = (node: t.Node, mutation: t.Node): void => {
    const sources = semanticIterationSources(
      mutation,
      state.parentsByNode.get(mutation) ?? null,
    );
    const sourcesByTarget = new Map<
      t.MemberExpression | t.OptionalMemberExpression,
      SemanticIterationSource[]
    >();
    for (const source of sources) {
      if (source.kind !== "reference-store" || source.target === undefined)
        continue;
      appendToMapList(sourcesByTarget, source.target, source);
    }
    for (const target of semanticWriteTargets(node))
      if (!t.isIdentifier(target))
        markValue(
          target.object,
          [semanticStaticPropertyKey(target.property, target.computed)],
          new Set(),
          propertyWriteOperation(mutation),
          mutation,
          mutation,
          undefined,
          false,
          sourcesByTarget.get(target) ?? [],
        );
  };
  const markDisposal = (
    node: t.Node,
    readAncestors: () => readonly t.Node[],
  ): void => {
    if (!t.isVariableDeclarator(node)) return;
    const scope = readAncestors().findLast(
      (ancestor) =>
        t.isBlockStatement(ancestor) ||
        t.isProgram(ancestor) ||
        t.isStaticBlock(ancestor) ||
        t.isSwitchStatement(ancestor) ||
        t.isLoop(ancestor),
    );
    if (scope === undefined) return;
    const exit = semanticScopeExitEffect(scope);
    if (t.isIdentifier(node.id))
      markValue(
        node.id,
        [],
        new Set(),
        "escape",
        exit,
        node.id,
        node.init ?? undefined,
      );
    else if (node.init != null) markEscaped(node.init, exit);
  };
  const markBuiltinPropertyDefinition = (
    node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
    parent: t.Node | null,
  ): t.Node | undefined => {
    if (t.isNewExpression(node)) return undefined;
    const callTarget = unwrapJavaScriptExpression(node.callee).node;
    if (
      (!t.isMemberExpression(callTarget) &&
        !t.isOptionalMemberExpression(callTarget)) ||
      semanticStaticPropertyKey(callTarget.property, callTarget.computed) !==
        "defineProperty" ||
      !isUnmodifiedGlobalReference(node.callee, state, [
        "Object",
        "defineProperty",
      ])
    )
      return undefined;
    const [target, key, descriptor] = node.arguments;
    if (
      target === undefined ||
      t.isSpreadElement(target) ||
      t.isArgumentPlaceholder(target) ||
      (!t.isStringLiteral(key) && !t.isNumericLiteral(key)) ||
      !t.isObjectExpression(descriptor) ||
      !descriptor.properties.every(
        (property) =>
          t.isObjectProperty(property) &&
          !property.computed &&
          ["value", "writable", "enumerable", "configurable"].includes(
            semanticStaticPropertyKey(property.key, false) ?? "",
          ),
      )
    )
      return undefined;
    const value = unwrapJavaScriptExpression(target).node;
    const required = semanticRequireOriginCandidate(value, state);
    const binding = t.isIdentifier(value)
      ? resolveSemanticBindingState(state, value, value.name)
      : undefined;
    const provenance =
      binding === undefined
        ? undefined
        : evaluateSemanticExpressionProvenance(value, state);
    const origin =
      required?.origin ??
      (provenance?.status === "module"
        ? provenance.origins[0]
        : provenance?.status === "ambiguous" &&
            provenance.origins.length === 1 &&
            provenance.origins[0]?.loaderAuthority === "candidate"
          ? provenance.origins[0]
          : undefined);
    const module =
      origin === undefined
        ? undefined
        : semanticMutableBuiltinOrigin(origin, []);
    if (
      module === undefined ||
      module.specifier.replace(/^node:/u, "") !== "fs" ||
      module.path.length !== 0
    )
      return undefined;
    propertyDefinitions.add(node);
    markValue(target, [String(key.value)], new Set(), "write", node);
    return parent !== null && t.isExpressionStatement(parent)
      ? target
      : undefined;
  };
  const markInvocation = (
    node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
    definedTarget?: t.Node,
  ): void => {
    for (const source of returnedReferences(node.callee).references)
      markEscaped(source.node, node, source.projection);
    for (const [index, argument] of node.arguments.entries())
      if (
        semanticArgumentStaysInSource(node, index, state) ||
        (index === 0 && isSemanticModuleConversion(node, state))
      )
        continue;
      else if (t.isSpreadElement(argument))
        deferIterable({
          node: argument.argument,
          projection: [],
          path: [null],
          fallbackPath: [],
          bindings: new Set(),
          operation: "escape",
          mutation: node,
          originAt: node,
        });
      else if (argument !== definedTarget) markEscaped(argument, node);
    if (!t.isNewExpression(node)) {
      const entryCall = isIntrinsicKeyedCollectionEntryCall(node, state);
      if (entryCall === undefined) deferredMapReceivers.add(node);
      else if (!entryCall) markReceiver(node.callee, node);
    }
  };
  const writeOnlyMembers = new WeakSet<t.Node>();
  yield* traverseJavaScriptValueAstSteps(program, state.erasedSyntaxNodes, {
    enter: (node, parent, readAncestors) => {
      const executions = javaScriptExecutions(node, parent, {
        isObject: (operand) => {
          const value = evaluateSemanticExpression(operand, state, node);
          return value.status === "object" || value.status === "array";
        },
      });
      for (const execution of executions)
        if (execution.kind === "property-write" && !execution.readsFirst)
          for (const target of semanticWriteTargets(execution.target))
            writeOnlyMembers.add(target);
      for (const source of semanticIterationSources(node, parent)) {
        const first = source.arrayPattern?.elements[0];
        if (
          source.kind === "iteration" &&
          t.isVariableDeclarator(node) &&
          node.id === source.arrayPattern &&
          t.isAssignmentPattern(first)
        )
          firstArrayDefaults.set(node, first);
        if (
          source.kind === "reference-store" &&
          source.target !== undefined &&
          !referenceStoreEscapes(source.target)
        )
          continue;
        deferIterable({
          ...source,
          path: source.projection,
          fallbackPath: source.projection,
          bindings: new Set(),
          operation: "escape",
          originAt: source.mutation,
          iterationOnly: source.kind === "iteration",
          ...(source.arrayPattern === undefined
            ? {}
            : {
                arrayPattern: source.arrayPattern,
                memberReadAt: source.arrayPattern,
              }),
        });
      }
      for (const source of semanticPropertyReadSources(node, parent, state)) {
        if (semanticReferenceSourcesInactive(source, state)) continue;
        markPropertyReadEffects(
          source.mutation,
          source.node,
          source.projection,
          source.lookup,
          source.invoke === true,
        );
      }
      for (const execution of executions)
        switch (execution.kind) {
          case "coercion":
            for (const operand of execution.operands)
              if (!semanticKnownSymbolKey(operand, state))
                markEscaped(operand, node);
            break;
          case "disposal":
            markDisposal(node, readAncestors);
            break;
          case "property-read":
            if (
              (t.isMemberExpression(node) ||
                t.isOptionalMemberExpression(node)) &&
              !writeOnlyMembers.has(node)
            )
              markPropertyReadEffects(node, node.object, [
                semanticStaticPropertyKey(node.property, node.computed),
              ]);
            break;
          case "property-write":
            markTarget(execution.target, node);
            break;
          case "call":
          case "construction":
            if (
              t.isCallExpression(node) ||
              t.isOptionalCallExpression(node) ||
              t.isNewExpression(node)
            )
              markInvocation(node, markBuiltinPropertyDefinition(node, parent));
            break;
          case "tagged-template":
            if (t.isTaggedTemplateExpression(node)) {
              for (const source of returnedReferences(node.tag).references)
                markEscaped(source.node, node, source.projection);
              markReceiver(node.tag, node);
              for (const expression of node.quasi.expressions)
                markEscaped(expression, node);
            }
            break;
          case "destructuring":
          case "property-copy":
          case "iteration":
          case "thenable":
          case "class-definition":
          case "module-evaluation":
          case "enumeration":
            break;
          case "suspension":
          case "decorator":
          case "dynamic-import":
          case "dynamic-scope":
          case "jsx-element":
          case "unsupported-syntax":
            for (const operand of execution.operands)
              markEscaped(operand, node);
            break;
          default:
            execution satisfies never;
        }
    },
  });
  for (const node of state.escapingThrows) markEscaped(node.argument, node);
  const markAcquiredNestedIterator = (
    reference: IterableReference,
  ): boolean => {
    const { arrayPattern: pattern, mutation, node, projection } = reference;
    if (pattern === undefined || projection.length === 0) return false;
    const receiver = semanticMemberChain(node);
    if (receiver === undefined || !t.isIdentifier(receiver.root)) return false;
    const binding = resolveBinding(receiver.root, receiver.root.name);
    if (binding === undefined || !bindingHasMemberWrites(binding)) return false;
    const path = [...receiver.members, ...projection];
    const receiverCaptures = semanticNormalizeCapturedSelections([
      ...(semanticShiftCapturedSelections(
        reference.capturedSelections,
        receiver.members.length,
      ) ?? []),
      ...(receiver.members.length === 0
        ? []
        : [{ at: node, depth: receiver.members.length }]),
    ]);
    const captured = semanticProjectedSourceFactsAtRead(
      binding,
      receiver.root,
      path,
      state,
      true,
      pattern,
      receiverCaptures,
    );
    if (captured === undefined || captured.sources.length === 0) return false;
    const originalOnly = captured.storedSources.length === 0;
    if (
      originalOnly &&
      (receiver.members.length === 0 ||
        captured.sources.length !== 1 ||
        !semanticBindingAtRead(binding, receiver.root, state)
          .hasDefiniteInitializer ||
        !t.isObjectExpression(
          unwrapJavaScriptExpression(captured.sources[0]!.node).node,
        ))
    )
      return false;
    const contentsMayChange = bindingProjectedContentsMayChangeAt(
      state,
      binding,
      path,
      pattern,
    );
    for (const source of captured.sources) {
      const pending = [source.node];
      while (pending.length > 0) {
        work.charge();
        const alternative = unwrapJavaScriptExpression(pending.pop()!).node;
        if (
          t.isConditionalExpression(alternative) ||
          t.isLogicalExpression(alternative)
        ) {
          for (const branch of semanticSelectedBranchNodesAt(
            alternative,
            state,
            source.node,
          ))
            pending.push(branch);
          continue;
        }
        const value = semanticSelectedReferenceSlot(
          { node: alternative, projection: source.path },
          state,
          source.node,
        )?.value;
        const native =
          !contentsMayChange &&
          semanticKnownArrayIteration(value, state, pattern) &&
          hasFreshProjectedReceiver(alternative, source.path, state);
        const selection = native
          ? semanticArrayPatternCloseSelection(pattern, mutation, value, state)
          : undefined;
        if (originalOnly && (!native || selection !== undefined)) return false;
        if (!native || selection !== undefined)
          markValue(
            alternative,
            selection === undefined ? source.path : [...source.path, selection],
            reference.bindings,
            "escape",
            native
              ? semanticScopeExitEffect(pattern, mutation)
              : semanticArrayPatternAcquisitionEffect(pattern, mutation),
            alternative,
            undefined,
            false,
            undefined,
            false,
            {
              memberReadAt: source.node,
              capturedSelections: semanticNormalizeCapturedSelections([
                ...(semanticShiftCapturedSelections(
                  reference.capturedSelections,
                  source.path.length - projection.length,
                ) ?? []),
                ...(source.capturedSelections ?? []),
              ]),
            },
          );
      }
    }
    return true;
  };
  let sweptEffects: number | undefined;
  let sweptIteration: boolean | undefined;
  while (
    pendingReferences.length > 0 ||
    iterableReferences.length > 0 ||
    deferredMapReceivers.size > 0 ||
    collapsedQueries.size > 0
  ) {
    const effectsBefore = recordedEffectCount;
    const iterablesBefore = iterableReferences.length;
    const iterationBefore: boolean = state.arrayIterationUnknown;
    for (const [index, reference] of pendingReferences.splice(0).entries()) {
      if (index % 64 === 0) yield;
      const { initializer } = reference;
      if (semanticReferenceSourcesInactive(initializer, state)) {
        pendingReferences.push(reference);
        continue;
      }
      const forOf = t.isForOfStatement(initializer.node);
      const iterable = referenceIterable(initializer);
      if (iterable !== undefined) {
        const { node, projection } = iterable;
        deferIterable({
          node,
          projection,
          path: forOf ? [null, ...reference.path] : reference.path,
          fallbackPath: forOf ? [] : projection,
          bindings: reference.bindings,
          definiteReceiver: false,
          ...(reference.assignedSources === undefined
            ? {}
            : { assignedSources: reference.assignedSources }),
          operation: reference.operation,
          ...(reference.widenedGetterResult
            ? { widenedGetterResult: true }
            : {}),
          originAt: forOf ? initializer.node : reference.originAt,
          memberReadAt: reference.memberReadAt,
          awaitDepths: reference.awaitDepths,
          capturedSelections: reference.capturedSelections,
          ...(reference.mutation === undefined
            ? {}
            : { mutation: reference.mutation }),
        });
      } else
        markValue(
          initializer.node,
          reference.path,
          reference.bindings,
          reference.operation,
          reference.mutation,
          reference.originAt,
          undefined,
          reference.widenedGetterResult === true,
          reference.assignedSources,
          reference.definiteReceiver,
          reference,
        );
    }
    const iterableSnapshotLength = iterableReferences.length;
    for (let index = 0; index < iterableSnapshotLength; index += 1) {
      const reference = iterableReferences[index]!;
      if (index % 64 === 0) yield;
      if (semanticReferenceSourcesInactive(reference, state)) continue;
      if (reference.iterationOnly) {
        const expanded = expandedIterationReferences(reference, state);
        if (expanded !== null) {
          for (const selected of expanded) deferIterable(selected);
          continue;
        }
      }
      const { mutation, node, projection } = reference;
      const capturesRootPattern =
        reference.iterationOnly &&
        projection.length === 0 &&
        ((t.isVariableDeclarator(mutation) && mutation.init === node) ||
          (t.isAssignmentExpression(mutation) && mutation.right === node));
      const slot = semanticSelectedReferenceSlot(
        reference,
        state,
        capturesRootPattern ? node : undefined,
      );
      if (slot?.presence !== "present" && markAcquiredNestedIterator(reference))
        continue;
      const knownArray = semanticKnownArrayIteration(
        slot?.value,
        state,
        reference.node,
      );
      if (knownArray && reference.iterationOnly) {
        const pattern = reference.arrayPattern;
        const selection =
          pattern === undefined
            ? undefined
            : semanticArrayPatternCloseSelection(
                pattern,
                mutation,
                slot.value,
                state,
              );
        if (pattern !== undefined && selection !== undefined)
          markValue(
            node,
            [...projection, selection],
            reference.bindings,
            "escape",
            semanticScopeExitEffect(pattern, mutation),
            reference.originAt,
          );
        continue;
      }
      markValue(
        reference.node,
        knownArray ? reference.path : reference.fallbackPath,
        reference.bindings,
        knownArray ? reference.operation : "escape",
        reference.mutation,
        reference.originAt,
        undefined,
        reference.widenedGetterResult === true,
        reference.assignedSources,
        reference.definiteReceiver === true,
        reference,
      );
    }
    let receiverIndex = 0;
    for (const node of deferredMapReceivers) {
      if (receiverIndex++ % 64 === 0) yield;
      if (
        isIntrinsicKeyedCollectionEntryCall(node, state, { mayObserve }) ===
        true
      )
        continue;
      deferredMapReceivers.delete(node);
      markReceiver(node.callee, node);
    }
    if (
      recordedEffectCount === effectsBefore &&
      iterableReferences.length === iterablesBefore &&
      state.arrayIterationUnknown === iterationBefore
    ) {
      if (
        collapsedQueries.size === 0 ||
        (sweptEffects === recordedEffectCount &&
          sweptIteration === state.arrayIterationUnknown)
      )
        break;
      sweptEffects = recordedEffectCount;
      sweptIteration = state.arrayIterationUnknown;
      collapsedStates.clear();
      collapsedCoverage.clear();
      let queryIndex = 0;
      for (const query of [...collapsedQueries.values()]) {
        if (queryIndex++ % 64 === 0) yield;
        escapeCollapsed(query);
      }
    }
  }
  clearSemanticValueCaches(state);
  return firstArrayDefaults;
}

interface CollapsedQuery {
  readonly node: t.Node;
  readonly originAt?: t.Node | undefined;
  readonly ownerInitializer?: t.Node | undefined;
  readonly widenedGetterResult: boolean;
  readonly awaitDepths?: readonly number[] | undefined;
}

interface ReferencedValue extends JavaScriptSemanticObjectReference {
  readonly iterableFallbackPath?: PropertyPath;
}

interface IterableReference extends ReferencedValue, MutationSelectionContext {
  readonly projection: PropertyPath;
  readonly fallbackPath: PropertyPath;
  readonly bindings: ReadonlySet<string>;
  readonly operation: MemberOperation;
  readonly mutation?: t.Node;
  readonly originAt: t.Node | undefined;
  readonly iterationOnly?: boolean;
  readonly arrayPattern?: t.ArrayPattern;
  readonly definiteReceiver?: boolean;
  readonly assignedSources?: readonly SemanticIterationSource[];
  readonly requiredSources?: NonNullable<
    SemanticIterationSource["requiredSources"]
  >;
  readonly fallbackSources?: NonNullable<
    SemanticIterationSource["fallbackSources"]
  >;
}

const expandedIterationReferences = (
  reference: IterableReference,
  state: JavaScriptSemanticAnalysisState,
): readonly IterableReference[] | null => {
  if (!t.isForOfStatement(reference.mutation)) return null;
  const iterable = reference.mutation.right;
  const source = [
    reference,
    ...(reference.requiredSources ?? []),
    ...(reference.fallbackSources ?? []),
  ].find((source) => source.node === iterable && source.projection[0] === null);
  if (source === undefined) return null;
  const slot = semanticSelectedReferenceSlot(
    { node: iterable, projection: [] },
    state,
  );
  const container = slot === undefined ? null : semanticContainer(slot.value);
  if (container?.coverage.status !== "complete") return null;
  const select = (
    candidate: { readonly node: t.Node; readonly projection: PropertyPath },
    name: string,
  ) => ({
    ...candidate,
    projection:
      candidate.node === iterable && candidate.projection[0] === null
        ? [name, ...candidate.projection.slice(1)]
        : candidate.projection,
  });
  return container.slots.map((slot) => {
    const { projection } = select(reference, slot.name);
    return {
      ...reference,
      projection,
      path: projection,
      fallbackPath: projection,
      ...(reference.requiredSources === undefined
        ? {}
        : {
            requiredSources: reference.requiredSources.map((source) =>
              select(source, slot.name),
            ),
          }),
      ...(reference.fallbackSources === undefined
        ? {}
        : {
            fallbackSources: reference.fallbackSources.map((source) =>
              select(source, slot.name),
            ),
          }),
    };
  });
};

const referencedValues = (
  node: t.Node,
  path: PropertyPath,
  effect: ValueEffect,
  state: JavaScriptSemanticAnalysisState,
  widenedGetterResult = false,
): readonly ReferencedValue[] => {
  if (effect === "escape" && t.isFunction(node))
    return semanticCallableResultExpressions(node).flatMap(
      ({ node, delegated }) =>
        node === null ? [] : [{ node, path: delegated ? [null] : [] }],
    );
  if (t.isObjectExpression(node) || t.isArrayExpression(node)) {
    if (effect === "write" && path.length < 2) return [];
    return t.isObjectExpression(node)
      ? semanticObjectPropertyReferences(node, path, state)
      : semanticArrayPropertyReferences(node, path, state);
  }
  if (t.isClass(node) || t.isNewExpression(node))
    return constructedReferenceValues(
      node,
      path,
      effect,
      state,
      widenedGetterResult,
    );
  return branchReferenceValues(node, path);
};

const constructedReferenceValues = (
  node: t.ClassDeclaration | t.ClassExpression | t.NewExpression,
  path: PropertyPath,
  effect: ValueEffect,
  state: JavaScriptSemanticAnalysisState,
  widenedGetterResult: boolean,
): readonly ReferencedValue[] => {
  const [
    key = effect === "escape" || widenedGetterResult ? null : undefined,
    ...remaining
  ] = path;
  if (key === undefined || (effect === "write" && remaining.length === 0))
    return [];
  const classes = t.isClass(node)
    ? [node]
    : semanticClassCandidates(node.callee, state);
  return classes.flatMap((owner) =>
    semanticClassPropertyReferences(
      { owner, kind: t.isClass(node) ? "static" : "instance" },
      [key, ...remaining],
      state,
    ),
  );
};

const branchReferenceValues = (
  node: t.Node,
  path: PropertyPath,
): readonly ReferencedValue[] => {
  if (
    t.isLogicalExpression(node) ||
    (t.isAssignmentExpression(node) &&
      (node.operator === "||=" || node.operator === "??="))
  )
    return [
      { node: node.left, path },
      { node: node.right, path },
    ];
  if (t.isAssignmentExpression(node)) return [{ node: node.right, path }];
  if (t.isAwaitExpression(node)) return [{ node: node.argument, path }];
  if (t.isSequenceExpression(node)) {
    const last = node.expressions.at(-1);
    return last === undefined ? [] : [{ node: last, path }];
  }
  if (t.isConditionalExpression(node))
    return [
      { node: node.consequent, path },
      { node: node.alternate, path },
    ];
  return [];
};

type MutationObservableOrigin =
  | t.ObjectExpression
  | t.ArrayExpression
  | t.ClassDeclaration
  | t.ClassExpression
  | t.NewExpression
  | "ambient"
  | "array"
  | "array-prototype"
  | "typed-array"
  | "typed-array-element"
  | "function"
  | "opaque";

interface MutationObserverNode {
  origins?: Set<MutationObservableOrigin>;
  sources?: Set<MutationObserverNode>;
  dependents?: Set<MutationObserverNode>;
  projections?: Map<string, MutationObserverNode>;
  readonly read?: {
    readonly source: MutationObserverNode;
    readonly key: PropertyPath[number];
    readonly numericIndex: boolean;
  };
}

const QUERY_STATES_PER_ALIAS_SELECTION = 8;

const QUERY_STATE_BUDGET_EXCEEDED = Symbol("query state budget exceeded");

const referenceIterable = (
  initializer: JavaScriptSemanticBindingState["referenceInitializers"][number],
): { readonly node: t.Node; readonly projection: PropertyPath } | undefined => {
  if (t.isForOfStatement(initializer.node))
    return { node: initializer.node.right, projection: [] };
  return initializer.copyKind === "array-rest" &&
    initializer.copyProjectionOffset !== undefined
    ? {
        node: initializer.node,
        projection: initializer.projection.slice(
          0,
          initializer.copyProjectionOffset,
        ),
      }
    : undefined;
};

const storedSourceNodes = (
  sources: readonly SemanticIterationSource[],
): ReadonlySet<t.Node> => {
  const nodes = new Set<t.Node>();
  const pending: IterationSourceValue[] = [];
  for (const source of sources) {
    pending.push(source);
    if (source.fallbackSources) appendAll(pending, source.fallbackSources);
    if (source.requiredSources) appendAll(pending, source.requiredSources);
  }
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const value = pending[cursor];
    if (value === undefined || nodes.has(value.node)) continue;
    nodes.add(value.node);
    if (value.iterationSources) appendAll(pending, value.iterationSources);
  }
  return nodes;
};

const primitiveStore = (node: t.Node): boolean =>
  primitiveOwnKeys(unwrapJavaScriptExpression(node).node) !== null;

const observableMutationPaths = (
  state: JavaScriptSemanticAnalysisState,
  moduleReturnReferences: (
    expression: t.Node,
    awaited: boolean,
  ) => readonly SemanticReturnedReference[],
): {
  readonly normalize: (
    bindingId: string,
    path: PropertyPath,
    effect: ValueEffect,
  ) => PropertyPath | null;
  readonly repeatsUnpruned: (
    bindingId: string,
    base: PropertyPath,
    segment: PropertyPath,
  ) => boolean;
} => {
  const ambientPaths = createAmbientPathResolver(state, false);
  const bindingNodes = new Map<string, MutationObserverNode>();
  const expressions = new WeakMap<t.Node, MutationObserverNode>();
  const pendingExpressions: {
    readonly expression: t.Node;
    readonly observer: MutationObserverNode;
  }[] = [];
  const pending: MutationObserverNode[] = [];
  const queued = new Set<MutationObserverNode>();
  const schedule = (node: MutationObserverNode): void => {
    if (queued.has(node)) return;
    queued.add(node);
    pending.push(node);
  };
  const create = (read?: MutationObserverNode["read"]): MutationObserverNode =>
    read === undefined ? {} : { read };
  const link = (
    source: MutationObserverNode,
    target: MutationObserverNode,
  ): void => {
    if (target.sources?.has(source) === true) return;
    (target.sources ??= new Set()).add(source);
    (source.dependents ??= new Set()).add(target);
    schedule(target);
  };
  const expressionNode = (node: t.Node): MutationObserverNode => {
    const expression = unwrapJavaScriptExpression(node).node;
    const existing = expressions.get(expression);
    if (existing !== undefined) return existing;
    const observer = create();
    expressions.set(expression, observer);
    pendingExpressions.push({ expression, observer });
    return observer;
  };
  const project = (
    source: MutationObserverNode,
    path: PropertyPath,
    numericIndex = false,
  ): MutationObserverNode => {
    let observer = source;
    for (const key of path) {
      const identity = `${numericIndex ? "numeric:" : ""}${JSON.stringify(
        key === null || typeof key === "object" ? key : String(key),
      )}`;
      let selected = observer.projections?.get(identity);
      if (selected === undefined) {
        selected = create({ source: observer, key, numericIndex });
        (observer.projections ??= new Map()).set(identity, selected);
        (observer.dependents ??= new Set()).add(selected);
        schedule(selected);
      }
      observer = selected;
    }
    return observer;
  };
  for (const binding of state.bindingsById.values())
    bindingNodes.set(binding.bindingId, create());
  for (const binding of state.bindingsById.values()) {
    const observer = bindingNodes.get(binding.bindingId);
    if (observer === undefined) continue;
    const hasParsedRequireOrigin = binding.initializers.some(
      ({ node }) =>
        semanticRequireOriginCandidate(node, state) !== undefined ||
        hasSemanticCreateRequireFactoryOrigin(node, state),
    );
    if (
      binding.kind === "parameter" ||
      binding.kind === "catch" ||
      binding.directOrigins.length > 0 ||
      hasParsedRequireOrigin ||
      binding.hostOrigin !== undefined
    )
      (observer.origins ??= new Set()).add("opaque");
    const enumeration = typeScriptEnumInitializer(binding, state);
    if (enumeration !== undefined)
      (observer.origins ??= new Set()).add(enumeration.object);
    for (const initializer of binding.initializers) {
      link(
        project(expressionNode(initializer.node), initializer.projection),
        observer,
      );
    }
    if (binding.referenceInitializers.length > 0)
      (observer.origins ??= new Set()).add("opaque");
    for (const initializer of binding.referenceInitializers) {
      for (const source of [
        initializer,
        ...(initializer.requiredSources ?? []),
        ...(initializer.fallbackSources ?? []),
      ])
        link(expressionNode(source.node), observer);
    }
  }
  const expandedOrigins = new WeakMap<
    MutationObserverNode,
    Set<MutationObservableOrigin>
  >();
  const settle = (): void => {
    while (pendingExpressions.length > 0 || pending.length > 0) {
      while (pendingExpressions.length > 0) {
        const selected = pendingExpressions.pop();
        if (selected === undefined) break;
        const { expression, observer } = selected;
        if (
          t.isCallExpression(expression) ||
          t.isOptionalCallExpression(expression)
        ) {
          if (
            isSemanticModuleConversion(expression, state) ||
            isExpressFactoryCall(expression, state) ||
            evaluateSemanticExpressionProvenance(
              expression.callee,
              state,
            ).origins.some(({ specifier, importedPath }) => {
              const identity = semanticRequireExportsIdentity(
                specifier,
                importedPath[0] === "default"
                  ? importedPath.slice(1)
                  : importedPath,
              );
              return (
                identity.path.length === 1 &&
                builtinResourceReleases(
                  identity.specifier,
                  identity.path[0]!,
                ) !== undefined
              );
            })
          )
            (observer.origins ??= new Set()).add("opaque");
        }
        if (
          t.isImportExpression(expression) ||
          t.isAwaitExpression(expression) ||
          semanticAcquiredModuleOrigin(expression, state, false) !== undefined
        )
          (observer.origins ??= new Set()).add("opaque");
        if (t.isFunction(expression))
          (observer.origins ??= new Set()).add("function");
        if (
          t.isNewExpression(expression) &&
          isIntrinsicTypedArrayConstruction(expression, state)
        )
          (observer.origins ??= new Set()).add("typed-array");
        else if (
          t.isNewExpression(expression) &&
          semanticClassCandidates(expression.callee, state).length === 0
        )
          (observer.origins ??= new Set()).add("opaque");
        else if (
          t.isObjectExpression(expression) ||
          t.isArrayExpression(expression) ||
          t.isClass(expression) ||
          t.isNewExpression(expression)
        )
          (observer.origins ??= new Set()).add(expression);
        else if (t.isIdentifier(expression)) {
          const binding = resolveSemanticBindingState(
            state,
            expression,
            expression.name,
          );
          if (binding !== undefined) {
            const origin = bindingNodes.get(binding.bindingId);
            if (origin !== undefined) link(origin, observer);
          } else if (expression.name === "Array")
            (observer.origins ??= new Set()).add("array");
          else if (
            ["globalThis", "global", "window", "self"].includes(expression.name)
          )
            (observer.origins ??= new Set()).add("ambient");
          else if (ambientPaths(expression).paths.length > 0)
            (observer.origins ??= new Set()).add("opaque");
        } else if (
          t.isMemberExpression(expression) ||
          t.isOptionalMemberExpression(expression)
        )
          link(
            project(
              expressionNode(expression.object),
              [
                semanticStaticPropertyKey(
                  expression.property,
                  expression.computed,
                ),
              ],
              isTypedArrayNumericIndex(
                expression.property,
                expression.computed,
              ),
            ),
            observer,
          );
        else
          for (const reference of [
            ...referencedValues(expression, [], "escape", state),
            ...moduleReturnReferences(expression, false).map((source) => ({
              node: source.node,
              path: source.projection,
            })),
          ])
            link(
              project(expressionNode(reference.node), reference.path),
              observer,
            );
        schedule(observer);
      }
      const observer = pending.pop();
      if (observer === undefined) continue;
      queued.delete(observer);
      let changed = false;
      const add = (origin: MutationObservableOrigin): void => {
        if (observer.origins?.has(origin) === true) return;
        (observer.origins ??= new Set()).add(origin);
        changed = true;
      };
      for (const source of observer.sources ?? [])
        for (const origin of source.origins ?? []) add(origin);
      if (observer.read !== undefined) {
        const { source, key, numericIndex } = observer.read;
        if (key === null || typeof key === "object") {
          for (const origin of source.origins ?? [])
            add(
              origin === "typed-array" && numericIndex
                ? "typed-array-element"
                : "opaque",
            );
        } else
          for (const origin of source.origins ?? []) {
            if (typeof origin === "string") {
              if (origin === "typed-array") {
                add(numericIndex ? "typed-array-element" : "opaque");
              } else if (origin === "typed-array-element") {
                add("opaque");
              } else if (origin === "array-prototype" || origin === "opaque")
                add(origin);
              else if (origin === "ambient")
                add(
                  semanticPropertyPathKeyMatches(key, "Array")
                    ? "array"
                    : "opaque",
                );
              else if (
                origin === "array" &&
                semanticPropertyPathKeyMatches(key, "prototype")
              )
                add("array-prototype");
            } else {
              let expanded = expandedOrigins.get(observer);
              if (expanded === undefined) {
                expanded = new Set();
                expandedOrigins.set(observer, expanded);
              }
              if (expanded.has(origin)) continue;
              expanded.add(origin);
              for (const reference of referencedValues(
                origin,
                [key],
                "escape",
                state,
              )) {
                link(
                  project(expressionNode(reference.node), reference.path),
                  observer,
                );
                if (reference.iterableFallbackPath !== undefined)
                  link(
                    project(
                      expressionNode(reference.node),
                      reference.iterableFallbackPath,
                    ),
                    observer,
                  );
              }
            }
          }
      }
      if (changed)
        for (const dependent of observer.dependents ?? []) schedule(dependent);
    }
  };
  settle();
  const normalize = (
    bindingId: string,
    path: PropertyPath,
    effect: ValueEffect,
  ): PropertyPath | null => {
    let observer = bindingNodes.get(bindingId);
    if (observer === undefined) return path;
    if (
      effect === "escape" &&
      !path.some((key) => key !== null && typeof key === "object")
    ) {
      observer = project(observer, path);
      settle();
      const origins = observer.origins;
      return origins === undefined ||
        origins.size === 0 ||
        (origins.size === 1 && origins.has("typed-array-element"))
        ? null
        : path;
    }
    if ((observer.origins?.size ?? 0) === 0)
      return path.length === 0 ? path : [null];
    for (let offset = 0; offset < path.length; offset++) {
      const key = path[offset];
      if (key === undefined) break;
      if (key !== null && typeof key === "object") break;
      observer = project(observer, [key]);
      settle();
      if ((observer.origins?.size ?? 0) === 0 && offset + 1 < path.length)
        return [...path.slice(0, offset + 1), null];
    }
    return path;
  };
  const repeated = new Map<string, boolean>();
  const repeatsUnpruned = (
    bindingId: string,
    base: PropertyPath,
    segment: PropertyPath,
  ): boolean => {
    const key = JSON.stringify([bindingId, base, segment]);
    const cached = repeated.get(key);
    if (cached !== undefined) return cached;
    let observer = bindingNodes.get(bindingId);
    if (observer !== undefined && base.length > 0) {
      observer = project(observer, base);
      settle();
    }
    const signatures = new Set<string>();
    let result = false;
    while (observer !== undefined && segment.length > 0) {
      observer = project(observer, segment);
      settle();
      if ((observer.origins?.size ?? 0) === 0) break;
      const signature = JSON.stringify(
        [...(observer.origins ?? [])]
          .map((origin) =>
            typeof origin === "string"
              ? origin
              : `${String(origin.start)}:${String(origin.end)}`,
          )
          .sort(compareUnicodeCodePoints),
      );
      if (signatures.has(signature)) {
        result = true;
        break;
      }
      signatures.add(signature);
    }
    repeated.set(key, result);
    return result;
  };
  return { normalize, repeatsUnpruned };
};
