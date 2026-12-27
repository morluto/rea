import * as t from "@babel/types";
import { Budget } from "../budget.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import type { JsonValue } from "../jsonValue.js";
import { JAVASCRIPT_STATIC_FACT_BYTES } from "./javascriptAnalysisResourceControls.js";
import {
  stringValue,
  semanticMemberChain,
  isObjectPrototypeSetter,
  semanticStaticPropertyName,
  staticJavaScriptTruthiness,
  semanticStaticPropertyKey,
  javaScriptExpressionWrapperTarget,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  calleeName,
  range as sourceRange,
  STATIC_ROUTE_CALL_NAMES,
} from "./javascriptStaticAnalysisHelpers.js";
import { traverseJavaScriptValueAstSteps } from "./javascriptSemanticTraversal.js";
import {
  semanticStableInitializer,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticBindingState,
  type JavaScriptSemanticMemberEffect,
  type JavaScriptSemanticRequiredModuleEffect,
} from "./javascriptSemanticState.js";
import { semanticReferenceSourcesInactive } from "./javascriptSemanticReferenceSources.js";
import { evaluateSemanticExpressionProvenance } from "./javascriptSemanticValues.js";
import type { JavaScriptModuleOrigin } from "./javascriptSemanticIr.js";
import { semanticCopiedReferencePath } from "./javascriptSemanticCopiedReferencePaths.js";
import {
  semanticAliasSelectionChoices,
  type SemanticAliasSelectionPath,
} from "./javascriptSemanticAliasSelections.js";
import {
  hasFreshProjectedReceiver,
  semanticProjectedSourcesAtRead,
} from "./javascriptSemanticProjectedSources.js";
import {
  semanticBindingAtRead,
  semanticPlainTopLevelStatementPosition,
} from "./javascriptSemanticMutationInitializers.js";
import {
  bindingHasEscapesMatching,
  bindingHasMemberWrites,
  bindingHasMemberWritesAtOrBefore,
  bindingHasMemberWritesMatching,
  bindingMemberWritesMatching,
  opaqueCodeMayRebindBinding,
  semanticBindingEscapesMayPrecede,
  semanticBindingMemberWritesMayPrecede,
  semanticBindingMemberWritesObservedAt,
  semanticEffectMayPrecede,
  semanticMemberWriteNodes,
} from "./javascriptSemanticEffectLog.js";
import {
  semanticPropertyPathKeyMatches,
  type JavaScriptSemanticPropertyPath,
} from "./javascriptSemanticPropertyPaths.js";
import { semanticRequireOriginCandidate } from "./javascriptSemanticRequireOrigin.js";
import { javaScriptRuntimeContext } from "./javascriptSourceParser.js";
import {
  semanticObjectPropertyReferences,
  semanticArrayPropertyReferences,
} from "./javascriptSemanticObjectReferences.js";
import type { JavaScriptSemanticObjectReference } from "./javascriptSemanticObjectReference.js";
import {
  classifyExpoRouterContextKey,
  classifyNextAppRoutePath,
  routePath,
} from "./javascriptRoutePaths.js";
import { globalReferenceNamespace } from "./javascriptSemanticGlobalReference.js";
import type {
  JavaScriptRouteCandidate,
  JavaScriptRouteSegment,
  JavaScriptRouteSourceFacts,
} from "./javascriptRouteFacts.js";

const range = (node: t.Node): JavaScriptRouteSegment["location"] => {
  const value = sourceRange(node);
  return { start: { ...value.start }, end: { ...value.end } };
};

type Mechanism = JavaScriptRouteCandidate["mechanism"];
interface RouteValueProof {
  readonly node: t.Node;
  readonly unproven: t.Identifier | undefined;
}
type LegacyRoute = {
  node: t.Node;
  value: string;
  mechanism: string;
  interpretation?: "candidate";
};
interface SegmentLink {
  readonly previous: SegmentLink | null;
  readonly segment: JavaScriptRouteSegment;
  readonly inferred: boolean;
}
interface Ancestry {
  readonly node: t.Node;
  readonly previous: Ancestry | undefined;
}
interface Frame {
  readonly node: t.Node;
  readonly parent: SegmentLink | null | undefined;
  readonly ancestry?: Ancestry;
  readonly fallback?: { key: string; node: t.Node };
}
const isRouteValueBoundary = (node: t.Node, structured: boolean): boolean =>
  t.isFunction(node) ||
  t.isClass(node) ||
  (!structured && (t.isArrayExpression(node) || t.isObjectExpression(node)));
interface DynamicRouteValueOwner {
  readonly node: t.Node;
  readonly navigation: boolean;
  readonly structured: boolean;
  reported: boolean;
}
interface SelectedRouteTarget {
  readonly values: t.Node[] | null;
  readonly visited: WeakMap<
    t.Node,
    Map<SemanticAliasSelectionPath, Set<number>>
  >;
}
interface SelectedRouteValue {
  readonly kind: "value";
  readonly node: t.Node;
  readonly projection: SemanticAliasSelectionPath;
  readonly depth: number;
  readonly target: SelectedRouteTarget;
}
interface SelectedRouteLookup {
  readonly kind: "lookup";
  readonly node: t.Node;
  readonly receiver: t.ObjectExpression | t.ArrayExpression;
  readonly key: ReturnType<typeof semanticAliasSelectionChoices>[number];
  readonly projection: SemanticAliasSelectionPath;
  readonly depth: number;
  readonly target: SelectedRouteTarget;
}
type RouteSelectionWork =
  | SelectedRouteValue
  | SelectedRouteLookup
  | {
      readonly kind: "finish";
      readonly lookup: SelectedRouteLookup;
      readonly key: string;
      readonly values: t.Node[];
    };
interface Fields {
  readonly values: ReadonlyMap<string, t.ObjectProperty>;
  readonly unknownKeys: boolean;
  readonly dynamicNames: ReadonlySet<string>;
}
const structuredCalls = new Set([
  "useRoutes",
  "createBrowserRouter",
  "createHashRouter",
  "defineRoutes",
  "createRoutes",
]);
const navigationCalls = new Set([
  "push",
  "replace",
  "prefetch",
  "navigate",
  "href",
]);
const navigationReceivers = new Set([
  "router",
  "$router",
  "history",
  "location",
]);
const navigationRecognition = (
  name: string,
  receiver: string,
): boolean | undefined =>
  navigationCalls.has(name)
    ? (name !== "push" && name !== "replace") ||
      navigationReceivers.has(receiver)
    : undefined;
const EXPRESS_ROUTE_METHODS: ReadonlySet<string> = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "all",
]);
const EXPRESS_PROVENANCE_MAX_DEPTH = 16;
const expressFactoryImportedPath = (
  origin: JavaScriptModuleOrigin,
): readonly string[] =>
  origin.resolutionMode !== "require" && origin.importedPath[0] === "default"
    ? origin.importedPath.slice(1)
    : origin.importedPath;
const staticImportsUseCommonJs = (index: JavaScriptBindingIndex): boolean =>
  javaScriptRuntimeContext(index.bindings.program) === "commonjs" ||
  index.bindings.staticImportResolutionMode === "require";
const expressFactoryOriginKind = (
  origin: JavaScriptModuleOrigin,
  index: JavaScriptBindingIndex,
): "app" | "router" | undefined => {
  if (origin.specifier !== "express") return undefined;
  const path = expressFactoryImportedPath(origin);
  if (path.length === 0) {
    if (
      origin.importedPath.length === 0 &&
      origin.resolutionMode !== "require" &&
      !staticImportsUseCommonJs(index)
    )
      return undefined;
    return "app";
  }
  if (path.length === 1 && path[0] === "Router") return "router";
  return undefined;
};
const candidateRequireModuleOrigin = (
  node: t.Node,
  index: JavaScriptBindingIndex,
  depth: number,
  seen: ReadonlySet<string>,
): JavaScriptModuleOrigin | undefined => {
  if (depth >= EXPRESS_PROVENANCE_MAX_DEPTH) return undefined;
  const current = unwrapJavaScriptExpression(node).node;
  const required = semanticRequireOriginCandidate(current, index.bindings);
  if (required !== undefined) return required.origin;
  if (t.isIdentifier(current)) {
    const binding = index.bindingForReferenceAt(current);
    if (binding === undefined || seen.has(binding.bindingId)) return undefined;
    const read = semanticBindingAtRead(binding, current, index.bindings);
    if (
      !read.hasDefiniteInitializer ||
      opaqueCodeMayRebindBinding(binding, index.bindings, current)
    )
      return undefined;
    const initializer = semanticStableInitializer(read.binding, index.bindings);
    if (
      initializer === undefined ||
      !initializer.projection.every(
        (entry): entry is string => typeof entry === "string",
      )
    )
      return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(binding.bindingId);
    const base = candidateRequireModuleOrigin(
      initializer.node,
      index,
      depth + 1,
      nextSeen,
    );
    return base === undefined
      ? undefined
      : {
          ...base,
          importedPath: [...base.importedPath, ...initializer.projection],
        };
  }
  if (t.isMemberExpression(current)) {
    const key = semanticStaticPropertyKey(current.property, current.computed);
    if (key === null) return undefined;
    const base = candidateRequireModuleOrigin(
      current.object,
      index,
      depth + 1,
      seen,
    );
    if (base === undefined) return undefined;
    return { ...base, importedPath: [...base.importedPath, key] };
  }
  return undefined;
};
const expressFactoryOrigin = (
  node: t.Node,
  index: JavaScriptBindingIndex,
): JavaScriptModuleOrigin | undefined => {
  const provenance = evaluateSemanticExpressionProvenance(node, index.bindings);
  return provenance.status === "module"
    ? provenance.origins[0]
    : candidateRequireModuleOrigin(node, index, 0, new Set());
};
const expressFactoryKind = (
  node: t.Node,
  index: JavaScriptBindingIndex,
): "app" | "router" | undefined => {
  const origin = expressFactoryOrigin(node, index);
  return origin === undefined
    ? undefined
    : expressFactoryOriginKind(origin, index);
};
const isPropertyPathPrefix = (
  path: JavaScriptSemanticPropertyPath,
  selected: readonly string[],
): boolean =>
  path.length <= selected.length &&
  path.every((key, index) =>
    semanticPropertyPathKeyMatches(key, selected[index]!),
  );
const escapeEffectKey = (
  timing: string,
  path: JavaScriptSemanticPropertyPath | undefined,
): string => `${timing}:${JSON.stringify(path ?? [])}`;
const bindingEffectsUnmodifiedAt = (
  id: t.Identifier,
  binding: JavaScriptSemanticBindingState,
  site: t.Node,
  propertyPath: readonly string[],
  factoryKind: "app" | "router",
  index: JavaScriptBindingIndex,
): boolean => {
  const state = index.bindings;
  if (!state.memberMutationFactsComplete) return false;
  const allowedEscapes = new Map<string, number>();
  for (const entry of semanticBindingEscapesMayPrecede(state, binding, site)) {
    if (
      entry.receiverEscape !== true ||
      !isPropertyPathPrefix(entry.path, propertyPath) ||
      entry.node === undefined ||
      (!t.isCallExpression(entry.node) &&
        !t.isOptionalCallExpression(entry.node))
    )
      continue;
    const callee = unwrapJavaScriptExpression(entry.node.callee).node;
    const calleeKind = expressFactoryKind(callee, index);
    if (
      calleeKind === undefined ||
      (propertyPath.length > 0 && calleeKind !== factoryKind)
    )
      continue;
    const key = escapeEffectKey(entry.timing, entry.path);
    allowedEscapes.set(key, (allowedEscapes.get(key) ?? 0) + 1);
  }
  for (const effect of index.effectsForReferenceAt(site, id, undefined, {
    memberWritePathMatches: (effectPath) =>
      isPropertyPathPrefix(effectPath, propertyPath),
  }).effects) {
    if (effect.timing === "after") continue;
    if (effect.kind === "escape") {
      const key = escapeEffectKey(effect.timing, effect.path);
      const count = allowedEscapes.get(key) ?? 0;
      if (count === 0) return false;
      allowedEscapes.set(key, count - 1);
      continue;
    }
    if (effect.kind === "member-write" && effect.path !== undefined) {
      if (!isPropertyPathPrefix(effect.path, propertyPath)) continue;
    }
    return false;
  }
  return true;
};
const someBucketedExpressEffect = (
  helpers: ExpressHelperContext,
  targetPaths: readonly (readonly string[])[],
  matches: (effect: JavaScriptSemanticRequiredModuleEffect) => boolean,
): boolean => {
  const keys: string[] = [""];
  for (const targetPath of targetPaths) {
    const first = targetPath[0];
    if (
      targetPath.length > 0 &&
      typeof first === "string" &&
      !keys.includes(first)
    )
      keys.push(first);
  }
  for (const key of keys) {
    for (const effect of helpers.effectBuckets.get(key) ?? []) {
      if (matches(effect)) return true;
    }
  }
  return false;
};
const modulePathsUnmodified = (
  specifier: string,
  targetPaths: readonly (readonly string[])[],
  site: t.Node,
  index: JavaScriptBindingIndex,
): boolean => {
  const state = index.bindings;
  if (!state.memberMutationFactsComplete) return false;
  const matches = (effect: JavaScriptSemanticRequiredModuleEffect): boolean =>
    targetPaths.some((targetPath) =>
      isPropertyPathPrefix(effect.path, targetPath),
    ) &&
    !isProvenExpressReceiverEscape(effect, index) &&
    semanticEffectMayPrecede(state, site, effect.node);
  if (specifier === "express")
    return !someBucketedExpressEffect(
      expressHelperContextFor(index),
      targetPaths,
      matches,
    );
  return !(state.requiredModuleEffects.get(specifier) ?? []).some(matches);
};
const siblingSlotRelevantBindings = (
  helpers: ExpressHelperContext,
  targetPath: readonly string[],
): {
  readonly writers: readonly JavaScriptSemanticBindingState[];
  readonly escapees: readonly JavaScriptSemanticBindingState[];
} => {
  const cacheKey = JSON.stringify(targetPath);
  const cached = helpers.siblingSlotBindingsCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const exportsBindings = helpers.moduleBindings.filter(
    ({ objectKind }) => objectKind === "exports",
  );
  const writers = exportsBindings
    .filter(({ binding }) =>
      bindingHasMemberWritesMatching(binding, (writePath) =>
        isPropertyPathPrefix(writePath, targetPath),
      ),
    )
    .map(({ binding }) => binding);
  const escapees = exportsBindings
    .filter(({ binding }) =>
      bindingHasEscapesMatching(binding, (escapePath) =>
        isPropertyPathPrefix(escapePath, targetPath),
      ),
    )
    .map(({ binding }) => binding);
  const computed = { writers, escapees };
  helpers.siblingSlotBindingsCache.set(cacheKey, computed);
  return computed;
};
const siblingModuleExportsSlotUnmodified = (
  targetPath: readonly string[],
  site: t.Node,
  index: JavaScriptBindingIndex,
): boolean => {
  const state = index.bindings;
  const { writers, escapees } = siblingSlotRelevantBindings(
    expressHelperContextFor(index),
    targetPath,
  );
  for (const binding of escapees) {
    for (const entry of semanticBindingEscapesMayPrecede(
      state,
      binding,
      site,
    )) {
      if (!isPropertyPathPrefix(entry.path, targetPath)) continue;
      if (
        entry.timing !== "after" &&
        !isProvenExpressReceiverEscape({ ...entry, kind: "escape" }, index)
      )
        return false;
    }
  }
  for (const binding of writers) {
    for (const write of semanticBindingMemberWritesMayPrecede(
      state,
      binding,
      site,
    )) {
      if (isPropertyPathPrefix(write.path, targetPath)) return false;
    }
  }
  return true;
};

const moduleSlotReferenceUnmodified = (
  current: t.Node,
  origin: JavaScriptModuleOrigin,
  factoryKind: "app" | "router",
  site: t.Node,
  index: JavaScriptBindingIndex,
): boolean => {
  const state = index.bindings;
  if (!state.memberMutationFactsComplete) return false;
  const targetPath = expressFactoryImportedPath(origin);
  const memberKeys: string[] = [];
  let rootNode: t.Node = current;
  while (
    t.isMemberExpression(rootNode) ||
    t.isOptionalMemberExpression(rootNode)
  ) {
    const key = semanticStaticPropertyKey(rootNode.property, rootNode.computed);
    if (key === null) return false;
    memberKeys.unshift(key);
    rootNode = unwrapJavaScriptExpression(rootNode.object).node;
  }
  if (!t.isIdentifier(rootNode)) {
    if (!modulePathsUnmodified(origin.specifier, [targetPath], site, index))
      return false;
    return true;
  }
  const binding = index.bindingForReferenceAt(rootNode);
  if (binding === undefined) return false;
  const rootOrigin = expressFactoryOrigin(rootNode, index);
  const rootPath =
    rootOrigin === undefined ? [] : expressFactoryImportedPath(rootOrigin);
  if (
    rootPath.length > targetPath.length ||
    !rootPath.every((key, i) => targetPath[i] === key)
  )
    return false;
  const currentOrigin = expressFactoryOrigin(current, index);
  const currentImportPath = currentOrigin?.importedPath;
  if (
    currentImportPath === undefined ||
    currentImportPath.length > origin.importedPath.length ||
    !currentImportPath.every((key, i) => origin.importedPath[i] === key)
  )
    return false;
  const extraProjection = origin.importedPath.slice(currentImportPath.length);
  const relativePath = [...memberKeys, ...extraProjection];
  const unwrappedCurrent = unwrapJavaScriptExpression(current).node;
  let slotHolderOrigin: JavaScriptModuleOrigin | undefined = rootOrigin;
  if (extraProjection.length > 0) {
    slotHolderOrigin = currentOrigin;
  } else if (
    targetPath.length > 0 &&
    (t.isMemberExpression(unwrappedCurrent) ||
      t.isOptionalMemberExpression(unwrappedCurrent))
  ) {
    slotHolderOrigin = expressFactoryOrigin(
      unwrapJavaScriptExpression(unwrappedCurrent.object).node,
      index,
    );
  }
  const mutableExportsSlot =
    slotHolderOrigin === undefined ||
    expressModuleObjectKind(slotHolderOrigin, index) === "exports";
  if (
    mutableExportsSlot &&
    (!modulePathsUnmodified(origin.specifier, [targetPath], site, index) ||
      (targetPath.length > 0 &&
        !siblingModuleExportsSlotUnmodified(targetPath, site, index)))
  )
    return false;
  return bindingEffectsUnmodifiedAt(
    rootNode,
    binding,
    site,
    relativePath,
    factoryKind,
    index,
  );
};
const expressFactoryReferenceUnmodified = (
  node: t.Node,
  site: t.Node,
  index: JavaScriptBindingIndex,
  depth: number,
  seen: ReadonlySet<string>,
): boolean => {
  if (depth >= EXPRESS_PROVENANCE_MAX_DEPTH) return false;
  const current = unwrapJavaScriptExpression(node).node;
  const origin = expressFactoryOrigin(current, index);
  const factoryKind =
    origin === undefined ? undefined : expressFactoryOriginKind(origin, index);
  if (origin === undefined || factoryKind === undefined) return false;
  if (!t.isIdentifier(current))
    return moduleSlotReferenceUnmodified(
      current,
      origin,
      factoryKind,
      site,
      index,
    );
  const binding = index.bindingForReferenceAt(current);
  if (binding === undefined || seen.has(binding.bindingId)) return false;
  if (
    !bindingEffectsUnmodifiedAt(current, binding, site, [], factoryKind, index)
  )
    return false;
  if (binding.definitions.some(({ kind }) => kind === "import")) {
    if (!staticImportsUseCommonJs(index)) return true;
    return moduleSlotReferenceUnmodified(
      current,
      origin,
      factoryKind,
      site,
      index,
    );
  }
  const read = semanticBindingAtRead(binding, current, index.bindings);
  if (!read.hasDefiniteInitializer) return false;
  const initializer = semanticStableInitializer(read.binding, index.bindings);
  if (initializer === undefined) return true;
  const nextSeen = new Set(seen);
  nextSeen.add(binding.bindingId);
  if (initializer.projection.length === 0)
    return expressFactoryReferenceUnmodified(
      initializer.node,
      initializer.node,
      index,
      depth + 1,
      nextSeen,
    );
  if (
    !initializer.projection.every(
      (entry): entry is string => typeof entry === "string",
    )
  )
    return false;
  const baseOrigin = expressFactoryOrigin(initializer.node, index);
  if (baseOrigin === undefined) return false;
  const slotOrigin: JavaScriptModuleOrigin = {
    ...baseOrigin,
    importedPath: [...baseOrigin.importedPath, ...initializer.projection],
  };
  const slotKind = expressFactoryOriginKind(slotOrigin, index);
  if (slotKind === undefined || slotKind !== factoryKind) return false;
  return moduleSlotReferenceUnmodified(
    initializer.node,
    slotOrigin,
    slotKind,
    initializer.node,
    index,
  );
};
interface ExpressRouteReceiverSource {
  readonly kind: "app" | "router";
  readonly origin: JavaScriptModuleOrigin;
  readonly factoryNode: t.Node;
  readonly creationNode: t.Node;
}
const expressRouteReceiverSource = (
  node: t.Node,
  index: JavaScriptBindingIndex,
  depth = 0,
  seen: ReadonlySet<string> = new Set(),
): ExpressRouteReceiverSource | undefined => {
  if (depth >= EXPRESS_PROVENANCE_MAX_DEPTH) return undefined;
  const value = unwrapJavaScriptExpression(node).node;
  if (t.isCallExpression(value)) {
    const callee = unwrapJavaScriptExpression(value.callee).node;
    const origin = expressFactoryOrigin(callee, index);
    const kind =
      origin === undefined
        ? undefined
        : expressFactoryOriginKind(origin, index);
    if (
      origin === undefined ||
      kind === undefined ||
      !expressFactoryReferenceUnmodified(callee, value, index, 0, new Set())
    )
      return undefined;
    return { kind, origin, factoryNode: callee, creationNode: value };
  }
  if (!t.isIdentifier(value)) return undefined;
  const binding = index.bindingForReferenceAt(value);
  if (binding === undefined || seen.has(binding.bindingId)) return undefined;
  const read = semanticBindingAtRead(binding, value, index.bindings);
  if (!read.hasDefiniteInitializer) return undefined;
  const initializer = semanticStableInitializer(read.binding, index.bindings);
  if (initializer === undefined || initializer.projection.length !== 0)
    return undefined;
  const nextSeen = new Set(seen);
  nextSeen.add(binding.bindingId);
  return expressRouteReceiverSource(
    initializer.node,
    index,
    depth + 1,
    nextSeen,
  );
};
const expressPrototypeSlotPaths = (
  kind: "app" | "router",
  method: string,
): readonly (readonly string[])[] =>
  kind === "app"
    ? [["application", method]]
    : [
        ["Router", "prototype", method],
        ["Router", method],
      ];
const prototypeSlotEffectAffects = (
  effectKind: string,
  effectPath: JavaScriptSemanticPropertyPath | undefined,
  effectNode: t.Node | undefined,
  slotPaths: readonly (readonly string[])[],
  creationNode: t.Node,
  index: JavaScriptBindingIndex,
): boolean => {
  if (effectPath === undefined) return false;
  for (const slotPath of slotPaths) {
    if (!isPropertyPathPrefix(effectPath, slotPath)) continue;
    if (effectKind === "escape") return true;
    if (
      effectPath.length === slotPath.length &&
      slotPath[slotPath.length - 2] !== "application"
    )
      return true;
    if (
      slotPath[0] === "Router" &&
      effectPath.length === 1 &&
      effectPath[0] === "Router"
    )
      continue;
    if (
      slotPath[0] === "default" &&
      slotPath[1] === "Router" &&
      effectPath.length === 2 &&
      effectPath[0] === "default" &&
      effectPath[1] === "Router"
    )
      continue;
    if (semanticEffectMayPrecede(index.bindings, creationNode, effectNode))
      return true;
  }
  return false;
};
const EXPRESS_MODULE_HELPERS: ReadonlySet<string> = new Set([
  "json",
  "raw",
  "static",
  "text",
  "urlencoded",
]);
const expressModuleObjectKind = (
  origin: JavaScriptModuleOrigin,
  index: JavaScriptBindingIndex,
): "namespace" | "exports" =>
  !staticImportsUseCommonJs(index) &&
  origin.resolutionMode !== "require" &&
  origin.importedPath.length === 0
    ? "namespace"
    : "exports";
interface ExpressModuleBindingRef {
  readonly binding: JavaScriptSemanticBindingState;
  readonly objectKind: "namespace" | "exports";
}
interface IndexedModuleSlotWrite {
  readonly binding: JavaScriptSemanticBindingState;
  readonly objectKind: "namespace" | "exports";
  readonly index: number;
}

interface SlotWritePositionIndex {
  readonly topLevelByIndex: readonly IndexedModuleSlotWrite[];
  readonly unindexed: readonly Omit<IndexedModuleSlotWrite, "index">[];
}

interface ExpressHelperContext {
  readonly cache: Map<t.Node, boolean>;
  readonly moduleBindings: readonly ExpressModuleBindingRef[];
  readonly writtenModuleBindings: readonly ExpressModuleBindingRef[];
  readonly slotRelevantBindingsCache: Map<
    string,
    readonly ExpressModuleBindingRef[]
  >;
  readonly slotWriteIndexCache: Map<string, SlotWritePositionIndex>;
  readonly receiverSlotWritesCache: Map<
    string,
    readonly JavaScriptSemanticMemberEffect[]
  >;
  readonly siblingSlotBindingsCache: Map<
    string,
    {
      readonly writers: readonly JavaScriptSemanticBindingState[];
      readonly escapees: readonly JavaScriptSemanticBindingState[];
    }
  >;
  readonly effectBuckets: ReadonlyMap<
    string,
    readonly JavaScriptSemanticRequiredModuleEffect[]
  >;
}
const createExpressHelperContext = (
  index: JavaScriptBindingIndex,
): ExpressHelperContext => {
  const state = index.bindings,
    moduleBindings: {
      binding: JavaScriptSemanticBindingState;
      objectKind: "namespace" | "exports";
    }[] = [],
    seenModuleBindings = new Set<string>(),
    effectBuckets = new Map<string, JavaScriptSemanticRequiredModuleEffect[]>();
  for (const binding of state.bindingsById.values())
    for (const origin of binding.directOrigins) {
      if (
        origin.specifier !== "express" ||
        expressFactoryImportedPath(origin).length !== 0
      )
        continue;
      const objectKind = expressModuleObjectKind(origin, index),
        key = `${binding.bindingId}:${objectKind}`;
      if (seenModuleBindings.has(key)) continue;
      seenModuleBindings.add(key);
      moduleBindings.push({ binding, objectKind });
    }
  for (const effect of state.requiredModuleEffects.get("express") ?? []) {
    const first = effect.path[0],
      key = effect.path.length > 0 && typeof first === "string" ? first : "",
      bucket = effectBuckets.get(key);
    if (bucket === undefined) effectBuckets.set(key, [effect]);
    else bucket.push(effect);
  }
  return {
    cache: new Map(),
    moduleBindings,
    writtenModuleBindings: moduleBindings.filter(({ binding }) =>
      bindingHasMemberWrites(binding),
    ),
    slotRelevantBindingsCache: new Map(),
    slotWriteIndexCache: new Map(),
    receiverSlotWritesCache: new Map(),
    siblingSlotBindingsCache: new Map(),
    effectBuckets,
  };
};
const expressHelperContexts = new WeakMap<
  JavaScriptBindingIndex,
  ExpressHelperContext
>();
const expressHelperContextFor = (
  index: JavaScriptBindingIndex,
): ExpressHelperContext => {
  const existing = expressHelperContexts.get(index);
  if (existing !== undefined) return existing;
  const created = createExpressHelperContext(index);
  expressHelperContexts.set(index, created);
  return created;
};
const isUnmodifiedExpressHelperCall = (
  entryNode: t.Node,
  index: JavaScriptBindingIndex,
  helpers: ExpressHelperContext,
): boolean => {
  const cached = helpers.cache.get(entryNode);
  if (cached !== undefined) return cached;
  const verdict = computeUnmodifiedExpressHelperCall(entryNode, index, helpers);
  helpers.cache.set(entryNode, verdict);
  return verdict;
};
const calleeSlotWritesUnmodified = (
  entryNode: t.CallExpression | t.OptionalCallExpression,
  index: JavaScriptBindingIndex,
): boolean => {
  const callee = unwrapJavaScriptExpression(entryNode.callee).node;
  const calleeKeys: string[] = [];
  let calleeRoot: t.Node = callee;
  while (
    t.isMemberExpression(calleeRoot) ||
    t.isOptionalMemberExpression(calleeRoot)
  ) {
    const key = semanticStaticPropertyKey(
      calleeRoot.property,
      calleeRoot.computed,
    );
    if (key === null) return true;
    calleeKeys.unshift(key);
    let objectNode = unwrapJavaScriptExpression(calleeRoot.object).node;
    while (
      t.isSequenceExpression(objectNode) &&
      objectNode.expressions.length > 0
    )
      objectNode = unwrapJavaScriptExpression(
        objectNode.expressions.at(-1)!,
      ).node;
    calleeRoot = objectNode;
  }
  if (!t.isIdentifier(calleeRoot)) return true;
  const calleeBinding = index.bindingForReferenceAt(calleeRoot);
  if (calleeBinding === undefined) return false;
  for (const write of semanticBindingMemberWritesMayPrecede(
    index.bindings,
    calleeBinding,
    entryNode,
  )) {
    if (isPropertyPathPrefix(write.path, calleeKeys)) return false;
  }
  return true;
};
const isProvenExpressReceiverEscape = (
  effect: Pick<
    JavaScriptSemanticRequiredModuleEffect,
    "kind" | "receiverEscape" | "node"
  >,
  index: JavaScriptBindingIndex,
): boolean => {
  if (effect.kind !== "escape" || effect.receiverEscape !== true) return false;
  const entry = effect.node;
  if (
    entry === undefined ||
    (!t.isCallExpression(entry) && !t.isOptionalCallExpression(entry))
  )
    return false;
  const callee = unwrapJavaScriptExpression(entry.callee).node;
  return (
    expressFactoryKind(callee, index) !== undefined ||
    isUnmodifiedExpressHelperCall(entry, index, expressHelperContextFor(index))
  );
};
const computeUnmodifiedExpressHelperCall = (
  entryNode: t.Node,
  index: JavaScriptBindingIndex,
  helpers: ExpressHelperContext,
): boolean => {
  if (!t.isCallExpression(entryNode) && !t.isOptionalCallExpression(entryNode))
    return false;
  const callee = unwrapJavaScriptExpression(entryNode.callee).node;
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return false;
  const method = semanticStaticPropertyKey(callee.property, callee.computed);
  if (method === null || !EXPRESS_MODULE_HELPERS.has(method)) return false;
  const object = unwrapJavaScriptExpression(callee.object).node;
  const origin = expressFactoryOrigin(object, index);
  if (
    origin === undefined ||
    origin.specifier !== "express" ||
    expressFactoryImportedPath(origin).length !== 0
  )
    return false;
  const state = index.bindings,
    objectKind = expressModuleObjectKind(origin, index);
  if (objectKind === "exports")
    for (const effect of [
      ...(helpers.effectBuckets.get("") ?? []),
      ...(helpers.effectBuckets.get(method) ?? []),
    ]) {
      if (effect.kind === "escape" && effect.receiverEscape === true) continue;
      if (!semanticEffectMayPrecede(state, entryNode, effect.node)) continue;
      if (isPropertyPathPrefix(effect.path, [method])) return false;
    }
  for (const { binding, objectKind: bindingKind } of helpers.moduleBindings) {
    if (bindingKind !== objectKind) continue;
    for (const write of semanticBindingMemberWritesMayPrecede(
      state,
      binding,
      entryNode,
    )) {
      if (isPropertyPathPrefix(write.path, [method])) return false;
    }
    if (objectKind !== "exports") continue;
    for (const entry of semanticBindingEscapesMayPrecede(
      state,
      binding,
      entryNode,
    )) {
      if (entry.receiverEscape === true) continue;
      if (isPropertyPathPrefix(entry.path, [method])) return false;
    }
  }
  if (!calleeSlotWritesUnmodified(entryNode, index)) return false;
  if (!t.isIdentifier(object)) return true;
  for (const effect of index.effectsForReferenceAt(entryNode, object).effects) {
    if (effect.timing === "after" || effect.kind === "escape") continue;
    if (effect.kind === "member-write" && effect.path !== undefined) {
      if (!isPropertyPathPrefix(effect.path, [method])) continue;
    }
    return false;
  }
  return true;
};
const bindingPrototypeSlotsUnmodified = (
  id: t.Identifier,
  binding: JavaScriptSemanticBindingState,
  site: t.Node,
  relativeSlotPaths: readonly (readonly string[])[],
  creationNode: t.Node,
  index: JavaScriptBindingIndex,
  helpers: ExpressHelperContext,
): boolean => {
  const state = index.bindings;
  if (!state.memberMutationFactsComplete) return false;
  const writeCacheKey = `${binding.bindingId}:${JSON.stringify(relativeSlotPaths)}`;
  let slotWrites = helpers.receiverSlotWritesCache.get(writeCacheKey);
  if (slotWrites === undefined) {
    slotWrites = bindingMemberWritesMatching(binding, (writePath) =>
      relativeSlotPaths.some((slotPath) =>
        isPropertyPathPrefix(writePath, slotPath),
      ),
    );
    helpers.receiverSlotWritesCache.set(writeCacheKey, slotWrites);
  }
  for (const write of slotWrites) {
    if (!semanticEffectMayPrecede(state, site, write.node)) continue;
    if (
      prototypeSlotEffectAffects(
        "member-write",
        write.path,
        write.node,
        relativeSlotPaths,
        creationNode,
        index,
      )
    )
      return false;
  }
  const allowedEscapes = new Map<string, number>();
  for (const entry of semanticBindingEscapesMayPrecede(state, binding, site)) {
    if (
      entry.receiverEscape !== true ||
      entry.node === undefined ||
      (!t.isCallExpression(entry.node) &&
        !t.isOptionalCallExpression(entry.node)) ||
      !relativeSlotPaths.some((slotPath) =>
        isPropertyPathPrefix(entry.path, slotPath),
      )
    )
      continue;
    const callee = unwrapJavaScriptExpression(entry.node.callee).node;
    if (
      expressFactoryKind(callee, index) === undefined
        ? !isUnmodifiedExpressHelperCall(entry.node, index, helpers)
        : !calleeSlotWritesUnmodified(entry.node, index)
    )
      continue;
    const key = escapeEffectKey(entry.timing, entry.path);
    allowedEscapes.set(key, (allowedEscapes.get(key) ?? 0) + 1);
  }
  for (const effect of index.effectsForReferenceAt(site, id, undefined, {
    includeMemberWrites: false,
  }).effects) {
    if (effect.timing === "after" || effect.kind === "member-write") continue;
    if (effect.kind === "escape") {
      const key = escapeEffectKey(effect.timing, effect.path);
      const count = allowedEscapes.get(key) ?? 0;
      if (count === 0) return false;
      allowedEscapes.set(key, count - 1);
      continue;
    }
    return false;
  }
  return true;
};
const slotRelevantModuleBindings = (
  helpers: ExpressHelperContext,
  slotPaths: readonly (readonly string[])[],
): readonly ExpressModuleBindingRef[] => {
  const cacheKey = JSON.stringify(slotPaths);
  const cached = helpers.slotRelevantBindingsCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const relevant = helpers.writtenModuleBindings.filter(
    ({ binding, objectKind }) =>
      slotPaths.some((slotPath) => {
        const defaultSlotPath = ["default", ...slotPath];
        return bindingHasMemberWritesMatching(binding, (writePath) =>
          objectKind === "namespace"
            ? isPropertyPathPrefix(writePath, slotPath) ||
              isPropertyPathPrefix(writePath, defaultSlotPath)
            : isPropertyPathPrefix(writePath, slotPath),
        );
      }),
  );
  helpers.slotRelevantBindingsCache.set(cacheKey, relevant);
  return relevant;
};
const slotWritePositionIndex = (
  helpers: ExpressHelperContext,
  slotPaths: readonly (readonly string[])[],
  state: JavaScriptBindingIndex["bindings"],
): SlotWritePositionIndex => {
  const cacheKey = JSON.stringify(slotPaths);
  const cached = helpers.slotWriteIndexCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const topLevelByIndex: IndexedModuleSlotWrite[] = [];
  const unindexed: SlotWritePositionIndex["unindexed"][number][] = [];
  for (const { binding, objectKind } of helpers.writtenModuleBindings) {
    const matchingWrites = bindingMemberWritesMatching(binding, (writePath) =>
      slotPaths.some((slotPath) => {
        const defaultSlotPath = ["default", ...slotPath];
        return objectKind === "namespace"
          ? isPropertyPathPrefix(writePath, slotPath) ||
              isPropertyPathPrefix(writePath, defaultSlotPath)
          : isPropertyPathPrefix(writePath, slotPath);
      }),
    );
    for (const write of matchingWrites) {
      const position = semanticPlainTopLevelStatementPosition(
        write.node,
        state,
      );
      if (position === null) unindexed.push({ binding, objectKind });
      else
        topLevelByIndex.push({
          binding,
          objectKind,
          index: position.index,
        });
    }
  }
  topLevelByIndex.sort((left, right) => left.index - right.index);
  const computed = { topLevelByIndex, unindexed };
  helpers.slotWriteIndexCache.set(cacheKey, computed);
  return computed;
};
const moduleBindingsPrototypeSlotsUnmodified = (
  helpers: ExpressHelperContext,
  slotPaths: readonly (readonly string[])[],
  site: t.Node,
  creationNode: t.Node,
  index: JavaScriptBindingIndex,
): boolean => {
  const state = index.bindings;
  const candidateBindings = new Map<
    JavaScriptSemanticBindingState,
    "namespace" | "exports"
  >();
  const sitePosition = semanticPlainTopLevelStatementPosition(site, state);
  if (sitePosition === null) {
    for (const { binding, objectKind } of slotRelevantModuleBindings(
      helpers,
      slotPaths,
    ))
      if (!candidateBindings.has(binding))
        candidateBindings.set(binding, objectKind);
  } else {
    const writeIndex = slotWritePositionIndex(helpers, slotPaths, state);
    for (const { binding, objectKind } of writeIndex.unindexed)
      if (!candidateBindings.has(binding))
        candidateBindings.set(binding, objectKind);
    const entries = writeIndex.topLevelByIndex;
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (entries[mid]!.index <= sitePosition.index) low = mid + 1;
      else high = mid;
    }
    for (let i = 0; i < low; i++) {
      const entry = entries[i]!;
      if (!candidateBindings.has(entry.binding))
        candidateBindings.set(entry.binding, entry.objectKind);
    }
  }
  const namespaceQueryPaths = slotPaths.flatMap((slotPath) => [
    slotPath,
    ["default", ...slotPath],
  ]);
  for (const [moduleBinding, objectKind] of candidateBindings) {
    const objectQueryPaths =
      objectKind === "namespace" ? namespaceQueryPaths : slotPaths;
    if (
      !bindingHasMemberWritesAtOrBefore(
        state,
        moduleBinding,
        site,
        objectQueryPaths,
      )
    )
      continue;
    const { binding: observed } = semanticBindingAtRead(
      moduleBinding,
      site,
      state,
    );
    for (const slotPath of slotPaths) {
      const queryPaths: readonly (readonly string[])[] =
        objectKind === "namespace"
          ? [slotPath, ["default", ...slotPath]]
          : [slotPath];
      for (const bindingSlotPath of queryPaths) {
        const { writes } = semanticBindingMemberWritesObservedAt(
          state,
          moduleBinding,
          bindingSlotPath,
          {
            at: () => site,
            capturedAt: () => creationNode,
            captured: [
              ...observed.initializers,
              ...observed.referenceInitializers,
            ],
          },
          hasFreshProjectedReceiver,
        );
        for (const write of writes) {
          if (write.path.length < bindingSlotPath.length) {
            if (
              objectKind === "exports" &&
              !(write.path.length === 1 && write.path[0] === "Router") &&
              semanticEffectMayPrecede(state, creationNode, write.node)
            )
              return false;
            continue;
          }
          if (
            bindingSlotPath[bindingSlotPath.length - 2] === "application" &&
            !semanticEffectMayPrecede(state, creationNode, write.node)
          )
            continue;
          return false;
        }
      }
    }
  }
  return true;
};
const expressPrototypeMethodUnmodified = (
  receiver: ExpressRouteReceiverSource,
  method: string,
  site: t.Node,
  index: JavaScriptBindingIndex,
  helpers: ExpressHelperContext,
): boolean => {
  const state = index.bindings;
  if (!state.memberMutationFactsComplete) return false;
  const slotPaths = expressPrototypeSlotPaths(receiver.kind, method);
  const moduleModifiedMatches = (
    effect: JavaScriptSemanticRequiredModuleEffect,
  ): boolean =>
    !isProvenExpressReceiverEscape(effect, index) &&
    semanticEffectMayPrecede(state, site, effect.node) &&
    prototypeSlotEffectAffects(
      effect.kind,
      effect.path,
      effect.node,
      slotPaths,
      receiver.creationNode,
      index,
    );
  const moduleModified =
    receiver.origin.specifier === "express"
      ? someBucketedExpressEffect(helpers, slotPaths, moduleModifiedMatches)
      : (state.requiredModuleEffects.get(receiver.origin.specifier) ?? []).some(
          moduleModifiedMatches,
        );
  if (moduleModified) return false;
  if (
    !moduleBindingsPrototypeSlotsUnmodified(
      helpers,
      slotPaths,
      site,
      receiver.creationNode,
      index,
    )
  )
    return false;
  let current: t.Node = receiver.factoryNode;
  const seen = new Set<string>();
  for (let depth = 0; depth < EXPRESS_PROVENANCE_MAX_DEPTH; depth++) {
    while (
      t.isMemberExpression(current) ||
      t.isOptionalMemberExpression(current)
    )
      current = unwrapJavaScriptExpression(current.object).node;
    current = unwrapJavaScriptExpression(current).node;
    if (!t.isIdentifier(current)) return true;
    const binding = index.bindingForReferenceAt(current);
    if (binding === undefined) return false;
    const rootOrigin = expressFactoryOrigin(current, index);
    const rootObjectKind =
      rootOrigin === undefined
        ? undefined
        : expressModuleObjectKind(rootOrigin, index);
    const rootModulePath =
      rootOrigin === undefined ? [] : expressFactoryImportedPath(rootOrigin);
    const baseSlotPaths = slotPaths
      .filter(
        (slotPath) =>
          rootModulePath.length <= slotPath.length &&
          rootModulePath.every((key, i) => slotPath[i] === key),
      )
      .map((slotPath) => slotPath.slice(rootModulePath.length));
    const relativeSlotPaths =
      rootObjectKind === "namespace"
        ? [
            ...baseSlotPaths,
            ...slotPaths.map((slotPath) => ["default", ...slotPath]),
          ]
        : baseSlotPaths;
    if (
      relativeSlotPaths.length > 0 &&
      !bindingPrototypeSlotsUnmodified(
        current,
        binding,
        site,
        relativeSlotPaths,
        receiver.creationNode,
        index,
        helpers,
      )
    )
      return false;
    if (binding.definitions.some(({ kind }) => kind === "import")) return true;
    if (seen.has(binding.bindingId)) return true;
    seen.add(binding.bindingId);
    const read = semanticBindingAtRead(binding, current, index.bindings);
    if (!read.hasDefiniteInitializer) return true;
    const initializer = semanticStableInitializer(read.binding, index.bindings);
    if (initializer === undefined) return true;
    current = initializer.node;
  }
  return true;
};
function* hasContextGetter(value: t.Node): Generator<void, boolean> {
  const descriptor = unwrapJavaScriptExpression(value).node;
  if (!t.isObjectExpression(descriptor)) return false;
  let getter = false;
  for (const field of descriptor.properties) {
    yield;
    if (
      t.isSpreadElement(field) ||
      (t.isObjectProperty(field) && isObjectPrototypeSetter(field))
    )
      return false;
    const name = semanticStaticPropertyKey(field.key, field.computed);
    if (name === null || name === "value" || name === "writable") return false;
    if (name !== "get") continue;
    getter = t.isObjectMethod(field)
      ? field.kind === "method"
      : t.isFunction(unwrapJavaScriptExpression(field.value).node);
  }
  return getter;
}

const localNavigationFields = new Set(["pathname", "query", "search", "hash"]);
const nextNames = new Set(["TURBOPACK", "webpackChunk_N_E", "__NEXT_DATA__"]);
const isRouteChildKey = (key: string, typed: boolean): boolean =>
  typed ? !key.startsWith("_") && !key.startsWith("$") : key === "children";
const isRouteSegmentKey = (key: string | undefined): boolean =>
  key === "path" || key === "route" || key === "_$";
interface RouteRecordShape {
  readonly typed: boolean;
  readonly hasPath: boolean;
  readonly hasChildren: boolean;
  readonly hasView: boolean;
  readonly hasIndex: boolean;
}
const routeRecordShape = (node: t.ObjectExpression): RouteRecordShape => {
  let typed = false,
    hasPath = false,
    hasChildren = false,
    hasView = false,
    hasIndex = false;
  for (const property of node.properties) {
    if (!t.isObjectProperty(property)) continue;
    const key = semanticStaticPropertyName(property.key, property.computed);
    typed ||= key === "_$";
    hasPath ||= key === "path" || key === "route";
    hasChildren ||= key === "children";
    hasView ||= key === "element" || key === "Component" || key === "component";
    hasIndex ||= key === "index";
  }
  return { typed, hasPath, hasChildren, hasView, hasIndex };
};
const isRouterRecord = (shape: RouteRecordShape): boolean =>
  shape.typed || shape.hasView || shape.hasChildren;
const isNavigationDataEdge = (node: t.Node, parent: t.Node | null): boolean => {
  if (parent === null) return true;
  if (
    t.isCallExpression(parent) ||
    t.isOptionalCallExpression(parent) ||
    t.isNewExpression(parent)
  )
    return node !== parent.callee;
  if (t.isTaggedTemplateExpression(parent)) return node !== parent.tag;
  if (t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent))
    return false;
  if (t.isConditionalExpression(parent)) {
    if (node === parent.test) return false;
    const truthiness = staticJavaScriptTruthiness(parent.test);
    return (
      truthiness === undefined ||
      node === (truthiness ? parent.consequent : parent.alternate)
    );
  }
  if (t.isUnaryExpression(parent)) return false;
  if (t.isBinaryExpression(parent)) return parent.operator === "+";
  if (t.isLogicalExpression(parent)) {
    const left = unwrapJavaScriptExpression(parent.left).node;
    const truthiness = staticJavaScriptTruthiness(left);
    if (parent.operator === "&&")
      return node === parent.right && truthiness !== false;
    if (parent.operator === "||")
      return node === parent.left || truthiness !== true;
    return (
      node === parent.left || truthiness === undefined || t.isNullLiteral(left)
    );
  }
  if (t.isSequenceExpression(parent)) return node === parent.expressions.at(-1);
  if (t.isObjectProperty(parent)) return node === parent.value;
  return true;
};
export class JavaScriptRouteScan {
  readonly #result: JavaScriptRouteSourceFacts = {
    candidates: [],
    unresolved: [],
    capacity: null,
  };
  readonly #calls: {
    node: t.CallExpression | t.OptionalCallExpression;
    typed: boolean;
    namedParent?: boolean;
  }[] = [];
  readonly #expressCalls: {
    node: t.CallExpression | t.OptionalCallExpression;
    callee: t.MemberExpression | t.OptionalMemberExpression;
    method: string;
  }[] = [];
  readonly #navigationValues = new WeakMap<
    t.Node,
    {
      readonly value: t.Node | undefined;
      readonly pathname: t.Node | undefined;
      readonly occurrence: t.Node | undefined;
      readonly unproven: t.Identifier | undefined;
    }
  >();
  readonly #automaticRoots = new Map<t.ObjectExpression, boolean>();
  readonly #claimed = {
    ordinary: new WeakSet<t.Node>(),
    typed: new WeakSet<t.Node>(),
  };
  readonly #rejected = new WeakSet<t.Node>();
  readonly #seen = new Set<string>();
  readonly #nextPaths: { value: string; node: t.Node; computed: boolean }[] =
    [];
  readonly #literalPaths: { value: string; node: t.Node }[] = [];
  readonly #contextMaps: t.ObjectExpression[] = [];
  readonly #propertyValues = new WeakSet<t.Node>();
  readonly #walkedPathTrees = new WeakSet<t.Node>();
  readonly #dynamicValues = new WeakMap<t.Node, DynamicRouteValueOwner>();
  readonly #expressionParents = new WeakMap<t.Node, t.Node>();
  readonly #fieldsCache = new WeakMap<t.ObjectExpression, Fields>();
  readonly #shapeCache = new WeakMap<t.ObjectExpression, RouteRecordShape>();
  readonly #routeParents = new WeakMap<
    t.ObjectExpression,
    t.ObjectExpression | null
  >();
  readonly #routeChildren: t.ObjectExpression[] = [];
  #nextRuntime = false;
  readonly #bytes: Budget;
  #workBytes = 0;

  private constructor(
    private readonly index: JavaScriptBindingIndex,
    readonly onLegacyRoute?: (fact: LegacyRoute) => void,
    readonly factByteBudget = JAVASCRIPT_STATIC_FACT_BYTES,
  ) {
    const metadataBytes = jsonValueByteLength({
      candidates: [],
      unresolved: [],
      capacity: {
        kind: "route-work-or-facts",
        limit_bytes: factByteBudget,
        accounted_fact_bytes: factByteBudget,
        accounted_work_bytes: factByteBudget,
      },
    });
    if (!Number.isSafeInteger(factByteBudget) || factByteBudget < metadataBytes)
      throw new RangeError(
        "Route accounting budget must fit its coverage metadata",
      );
    this.#bytes = new Budget(factByteBudget);
    this.#bytes.tryCharge(metadataBytes);
  }

  static *createSteps(
    root: t.Node,
    index: JavaScriptBindingIndex,
    onLegacyRoute?: (fact: LegacyRoute) => void,
    factByteBudget = JAVASCRIPT_STATIC_FACT_BYTES,
  ): Generator<void, JavaScriptRouteScan> {
    const scan = new JavaScriptRouteScan(index, onLegacyRoute, factByteBudget);
    yield* scan.#prepareNavigationSteps(root);
    return scan;
  }

  static *collectExpoContextFactsSteps(
    root: t.Node,
    index: JavaScriptBindingIndex,
  ): Generator<void, JavaScriptRouteSourceFacts | undefined> {
    const scan = new JavaScriptRouteScan(index);
    yield* traverseJavaScriptValueAstSteps(
      root,
      index.bindings.erasedSyntaxNodes,
      {
        skip: (node) =>
          scan.#result.capacity !== null || t.isAssignmentPattern(node),
        enter(node) {
          if (
            (t.isCallExpression(node) || t.isOptionalCallExpression(node)) &&
            calleeName(node.callee) === "Object.defineProperties"
          )
            scan.#recordExpoContext(node);
        },
      },
    );
    const facts = yield* scan.finishSteps();
    return facts.candidates.length === 0 &&
      facts.unresolved.length === 0 &&
      facts.capacity === null
      ? undefined
      : facts;
  }

  *#prepareNavigationSteps(root: t.Node): Generator<void> {
    const requests: { node: t.Node; site: t.Node }[] = [];
    const remember = (node: t.Node, site: t.Node): void => {
      const value = unwrapJavaScriptExpression(node).node;
      if (stringValue(value) !== undefined || isRouteValueBoundary(value, true))
        return;
      if (this.#queue(node)) requests.push({ node, site });
    };
    yield* traverseJavaScriptValueAstSteps(
      root,
      this.index.bindings.erasedSyntaxNodes,
      {
        skip: () => this.#result.capacity !== null,
        enter: (node) => {
          if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
            const parts = calleeName(node.callee).split(".");
            if (
              navigationRecognition(parts.at(-1)!, parts.at(-2) ?? "") !== true
            )
              return;
            const first = node.arguments[0];
            if (
              first !== undefined &&
              !t.isSpreadElement(first) &&
              !t.isArgumentPlaceholder(first)
            )
              remember(first, node);
          } else if (
            t.isObjectProperty(node) &&
            semanticStaticPropertyName(node.key, node.computed) === "href"
          )
            remember(node.value, node);
        },
      },
    );
    if (requests.length === 0 || this.#result.capacity !== null) return;
    yield* this.index.indexMemberMutationFactsSteps();
    for (const { node, site } of requests) {
      yield;
      if (this.#result.capacity !== null) return;
      const value = this.#resolve(node, site, this.index);
      const field =
        value !== undefined && t.isObjectExpression(value.node)
          ? this.#fields(value.node).values.get("pathname")?.value
          : undefined;
      const pathname =
        field === undefined
          ? undefined
          : this.#resolve(field, site, this.index);
      const unproven = value?.unproven ?? pathname?.unproven;
      this.#navigationValues.set(node, {
        value: unproven === undefined ? value?.node : undefined,
        pathname: unproven === undefined ? pathname?.node : undefined,
        unproven,
        occurrence:
          value !== undefined &&
          value.node !== unwrapJavaScriptExpression(node).node
            ? node
            : field !== undefined &&
                pathname !== undefined &&
                pathname.node !== unwrapJavaScriptExpression(field).node
              ? field
              : undefined,
      });
    }
    const pending: t.Node[] = [];
    const seen = new WeakSet<t.Node>();
    const nonValueReferences = new WeakSet<t.Node>();
    const admit = (node: t.Node): void => {
      if (
        seen.has(node) ||
        isRouteValueBoundary(node, true) ||
        !this.#queue(node)
      )
        return;
      seen.add(node);
      pending.push(node);
    };
    for (const request of requests) admit(request.node);
    while (pending.length > 0 && this.#result.capacity === null) {
      yield;
      const value = pending.pop()!;
      const owner: DynamicRouteValueOwner = {
        node: value,
        navigation: true,
        structured: true,
        reported: true,
      };
      yield* traverseJavaScriptValueAstSteps(
        value,
        this.index.bindings.erasedSyntaxNodes,
        {
          skip: (node) =>
            this.#result.capacity !== null ||
            isRouteValueBoundary(node, true) ||
            seen.has(node),
          enter: (node, parent) => {
            if (node !== value) {
              if (!this.#queue(node)) return;
              seen.add(node);
            }
            this.#dynamicValues.set(node, owner);
            let overwritten = false;
            if (
              t.isObjectProperty(node) &&
              !isObjectPrototypeSetter(node) &&
              t.isObjectExpression(parent)
            ) {
              const key = semanticStaticPropertyKey(node.key, node.computed);
              if (key !== null) {
                const fields = this.#fields(parent);
                const effective = fields.values.get(key);
                overwritten =
                  fields.dynamicNames.has(key) ||
                  (effective !== undefined && effective !== node);
              }
            }
            const nonValue =
              overwritten ||
              t.isTSType(node) ||
              !isNavigationDataEdge(node, parent) ||
              (parent !== null && nonValueReferences.has(parent));
            if (nonValue) nonValueReferences.add(node);
            if (
              !nonValue &&
              (t.isMemberExpression(node) || t.isOptionalMemberExpression(node))
            ) {
              for (const selected of this.#memberValues(node)) admit(selected);
            }
            if (
              nonValue ||
              !t.isIdentifier(node) ||
              (parent !== null && !t.isReferenced(node, parent))
            )
              return;
            const declared = this.index.bindingForReferenceAt(node);
            if (declared === undefined) return;
            for (const sources of [
              declared.initializers,
              declared.referenceInitializers,
            ])
              for (const source of sources)
                if (!this.#queue(source.node)) return;
            const binding = semanticBindingAtRead(
              declared,
              node,
              this.index.bindings,
            ).binding;
            for (const initializers of [
              binding.initializers,
              binding.referenceInitializers,
            ])
              for (const initializer of initializers) {
                if (
                  semanticReferenceSourcesInactive(
                    initializer,
                    this.index.bindings,
                  )
                )
                  continue;
                for (const selected of this.#initializerValues(initializer))
                  admit(selected);
              }
          },
        },
      );
    }
  }

  inspect(node: t.Node, parent: t.Node | null): void {
    if (this.index.bindings.erasedSyntaxNodes.has(node)) return;
    const expressionParent =
      parent === null ? null : (this.#expressionParents.get(parent) ?? parent);
    if (
      expressionParent !== null &&
      javaScriptExpressionWrapperTarget(node) !== undefined &&
      this.#queue(node)
    )
      this.#expressionParents.set(node, expressionParent);
    const owner = parent === null ? undefined : this.#dynamicValues.get(parent);
    if (
      owner !== undefined &&
      !isRouteValueBoundary(node, owner.structured) &&
      !this.#dynamicValues.has(node) &&
      this.#queue(node)
    )
      this.#dynamicValues.set(node, owner);
    if (t.isObjectProperty(node)) {
      this.#property(node, parent);
      return;
    }
    if (
      t.isCallExpression(node) ||
      t.isOptionalCallExpression(node) ||
      t.isNewExpression(node)
    ) {
      this.#call(node);
      return;
    }
    if (this.#result.capacity !== null) return;
    if (
      t.isAssignmentExpression(node) &&
      t.isMemberExpression(node.left) &&
      isRouteSegmentKey(
        semanticStaticPropertyName(node.left.property, node.left.computed),
      )
    ) {
      this.#propertyValues.add(node.right);
      if (stringValue(node.right) === undefined)
        this.#ownDynamicValue(node.right, false);
    }
    if (!this.#nextRuntime && t.isIdentifier(node) && nextNames.has(node.name))
      this.#nextRuntime = true;
    if (t.isStringLiteral(node) || t.isTemplateLiteral(node)) {
      const dynamic = this.#dynamicValues.get(node);
      if (dynamic !== undefined) {
        const fragment =
          stringValue(node) ??
          (t.isTemplateLiteral(node)
            ? (node.quasis[0]?.value.cooked ?? node.quasis[0]?.value.raw)
            : undefined);
        if (
          dynamic.navigation &&
          !dynamic.reported &&
          fragment !== undefined &&
          routePath(fragment, { navigation: true }) !== undefined
        ) {
          dynamic.reported = true;
          this.#unknown(
            "navigation-target",
            dynamic.node,
            "The navigation target is dynamic; literal fragments do not establish a complete path.",
          );
        }
        return;
      }
      const value = stringValue(node);
      if (value === undefined) return;
      const reference =
        expressionParent !== null &&
        (t.isImportDeclaration(expressionParent) ||
          t.isExportNamedDeclaration(expressionParent) ||
          t.isExportAllDeclaration(expressionParent) ||
          t.isImportExpression(expressionParent) ||
          t.isCallExpression(expressionParent) ||
          t.isOptionalCallExpression(expressionParent) ||
          t.isNewExpression(expressionParent));
      const next = classifyNextAppRoutePath(
        value,
        reference
          ? { kind: "source-reference" }
          : { kind: "source-literal", runtime: "unknown" },
      );
      const computed =
        (t.isBinaryExpression(expressionParent) &&
          expressionParent.operator === "+") ||
        (t.isTemplateLiteral(expressionParent) &&
          expressionParent.expressions.length > 0);
      if (next !== undefined && this.#queue(node, value))
        this.#nextPaths.push({
          value,
          node,
          computed,
        });
      if (
        !computed &&
        !reference &&
        next === undefined &&
        !this.#propertyValues.has(node) &&
        routePath(value) !== undefined &&
        this.#queue(node, value)
      )
        this.#literalPaths.push({ value, node });
    } else if (t.isObjectExpression(node)) this.#object(node);
  }

  #property(node: t.ObjectProperty, parent: t.Node | null): void {
    const name = semanticStaticPropertyName(node.key, node.computed);
    if (name === "path" || name === "route") {
      const value = stringValue(node.value);
      if (value !== undefined)
        this.onLegacyRoute?.({
          node,
          value,
          mechanism: `property:${name}`,
          ...(t.isObjectExpression(parent) &&
          isRouterRecord(this.#shape(parent))
            ? {}
            : { interpretation: "candidate" }),
        });
    }
    if (this.#result.capacity === null && isRouteSegmentKey(name))
      this.#propertyValues.add(unwrapJavaScriptExpression(node.value).node);
    if (
      this.#result.capacity === null &&
      isRouteSegmentKey(name) &&
      !this.#dynamicValues.has(node) &&
      !this.#dynamicValues.has(node.value) &&
      stringValue(node.value) === undefined
    )
      this.#ownDynamicValue(node.value, false);
    if (
      this.#result.capacity === null &&
      name === "href" &&
      !this.#dynamicValues.has(node)
    )
      this.#navigation(node.value);
  }

  #call(
    node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  ): void {
    const fullName = calleeName(node.callee),
      parts = fullName.split("."),
      name = parts.at(-1)!;
    const first = node.arguments[0];
    const legacy = STATIC_ROUTE_CALL_NAMES.some(
      (candidate) => candidate === name,
    );
    if (legacy && first !== undefined) {
      const value = stringValue(first);
      if (value !== undefined)
        this.onLegacyRoute?.({ node, value, mechanism: `call:${fullName}` });
    }
    if (this.#result.capacity !== null || t.isNewExpression(node)) return;
    if (fullName === "Object.defineProperties") {
      this.#recordExpoContext(node);
      return;
    }
    if (structuredCalls.has(name)) {
      if (this.#queue(node))
        this.#calls.push({
          node,
          typed: name === "defineRoutes" || name === "createRoutes",
        });
      return;
    }
    if (
      first === undefined ||
      t.isSpreadElement(first) ||
      t.isArgumentPlaceholder(first)
    )
      return;
    const recognized = navigationRecognition(name, parts.at(-2) ?? "");
    if (recognized === true) this.#navigation(first);
    else if (recognized === false) {
      const value = this.#resolve(first, undefined, this.index);
      if (value !== undefined) this.#propertyValues.add(value.node);
    }
    if (name === "addRoute" && node.arguments.length === 2) {
      this.#ownDynamicValue(first, false);
      this.#propertyValues.add(unwrapJavaScriptExpression(first).node);
      if (this.#queue(node))
        this.#calls.push({ node, typed: false, namedParent: true });
      return;
    }
    if (name === "route" || name === "addRoute") {
      this.#registeredPath(first);
      return;
    }
    if (
      node.arguments.length < 2 ||
      (!t.isMemberExpression(node.callee) &&
        !t.isOptionalMemberExpression(node.callee))
    )
      return;
    const method = semanticStaticPropertyKey(
      node.callee.property,
      node.callee.computed,
    );
    if (
      method === null ||
      !EXPRESS_ROUTE_METHODS.has(method) ||
      !this.#queue(node)
    )
      return;
    this.#expressCalls.push({ node, callee: node.callee, method });
  }

  *#finishExpressRouteCallsSteps(
    index: JavaScriptBindingIndex,
  ): Generator<void> {
    const helpers = expressHelperContextFor(index);
    for (const call of this.#expressCalls) {
      if (this.#result.capacity !== null) return;
      yield;
      if (index.mayObserve(call.node, call.callee, [call.method])) continue;
      const receiver = expressRouteReceiverSource(
        unwrapJavaScriptExpression(call.callee.object).node,
        index,
      );
      if (
        receiver === undefined ||
        !expressPrototypeMethodUnmodified(
          receiver,
          call.method,
          call.node,
          index,
          helpers,
        )
      )
        continue;
      const first = call.node.arguments[0]!;
      const value = stringValue(first);
      this.#propertyValues.add(unwrapJavaScriptExpression(first).node);
      yield* traverseJavaScriptValueAstSteps(
        first,
        index.bindings.erasedSyntaxNodes,
        {
          skip: (node) =>
            this.#result.capacity !== null ||
            (node !== first && isRouteValueBoundary(node, false)),
          enter: (node) => {
            this.#propertyValues.add(node);
          },
        },
      );
      const path = value === undefined ? undefined : routePath(value);
      if (value === undefined || path === undefined) {
        if (value === undefined)
          yield* this.#claimExpressDynamicPathSourcesSteps(first);
        this.#unknown(
          "router-call",
          first,
          "The registered path is not a supported literal.",
        );
        continue;
      }
      this.#emit(
        path,
        "router-call",
        [{ value, location: range(first), origin: "literal" }],
        first,
        false,
      );
    }
  }

  *#claimExpressDynamicPathSourcesSteps(first: t.Node): Generator<void> {
    const pending: t.Node[] = [unwrapJavaScriptExpression(first).node],
      seen = new WeakSet<t.Node>();
    while (pending.length > 0 && this.#result.capacity === null) {
      yield;
      const node = unwrapJavaScriptExpression(pending.pop()!).node;
      if (seen.has(node)) continue;
      seen.add(node);
      this.#propertyValues.add(node);
      if (!t.isIdentifier(node)) continue;
      const declared = this.index.bindingForReferenceAt(node);
      if (declared === undefined) continue;
      const binding = semanticBindingAtRead(
          declared,
          node,
          this.index.bindings,
        ).binding,
        initializers = [
          ...binding.initializers,
          ...binding.referenceInitializers,
          ...declared.initializers,
          ...declared.referenceInitializers,
        ],
        seenInitializers = new WeakSet<t.Node>();
      for (const initializer of initializers) {
        const sourceNode = unwrapJavaScriptExpression(initializer.node).node;
        if (
          seenInitializers.has(sourceNode) ||
          semanticReferenceSourcesInactive(initializer, this.index.bindings) ||
          !semanticEffectMayPrecede(this.index.bindings, node, initializer.node)
        )
          continue;
        seenInitializers.add(sourceNode);
        this.#propertyValues.add(sourceNode);
        pending.push(sourceNode);
        for (const selected of this.#initializerValues(
          initializer,
          "router-call",
        )) {
          pending.push(selected);
          if (this.#walkedPathTrees.has(selected)) continue;
          this.#walkedPathTrees.add(selected);
          yield* traverseJavaScriptValueAstSteps(
            selected,
            this.index.bindings.erasedSyntaxNodes,
            {
              skip: (node) =>
                this.#result.capacity !== null ||
                (node !== selected && isRouteValueBoundary(node, false)),
              enter: (child) => {
                this.#propertyValues.add(child);
              },
            },
          );
        }
      }
    }
  }

  #registeredPath(first: t.Node): void {
    this.#propertyValues.add(unwrapJavaScriptExpression(first).node);
    if (stringValue(first) === undefined) this.#ownDynamicValue(first, false);
    const value = stringValue(first),
      path =
        value === undefined ? undefined : routePath(value, { relative: true });
    if (path !== undefined)
      this.#emit(
        path,
        "router-call",
        [{ value: value!, location: range(first), origin: "literal" }],
        first,
        !value!.startsWith("/"),
      );
    else
      this.#unknown(
        "router-call",
        first,
        "The registered path is not a supported literal.",
      );
  }

  #shape(node: t.ObjectExpression): RouteRecordShape {
    const cached = this.#shapeCache.get(node);
    if (cached !== undefined) return cached;
    const shape = routeRecordShape(node);
    this.#shapeCache.set(node, shape);
    return shape;
  }

  #object(node: t.ObjectExpression): void {
    if (this.#dynamicValues.has(node) || this.#result.capacity !== null) return;
    const { typed, hasPath, hasChildren, hasView, hasIndex } =
      this.#shape(node);
    if (!typed && hasChildren && this.#queue(node))
      this.#routeChildren.push(node);
    if (
      (typed || (hasView && (hasPath || hasChildren || hasIndex))) &&
      this.#queue(node)
    )
      this.#automaticRoots.set(node, typed);
  }

  *finishSteps(): Generator<void, JavaScriptRouteSourceFacts> {
    const index = this.index;
    if (this.#result.capacity !== null) return this.#result;
    if (
      this.#calls.length > 0 ||
      this.#automaticRoots.size > 0 ||
      this.#routeChildren.length > 0 ||
      this.#expressCalls.length > 0
    )
      yield* index.indexMemberMutationFactsSteps();
    yield* this.#finishExpressRouteCallsSteps(index);
    for (const { value, node, computed } of this.#nextPaths) {
      yield;
      if (this.#result.capacity !== null) return this.#result;
      if (this.#propertyValues.has(node)) continue;
      const next = classifyNextAppRoutePath(value, {
        kind: "source-literal",
        runtime: this.#nextRuntime ? "next" : "unknown",
      });
      if (computed) {
        this.#unknown(
          "next-app-chunk",
          node,
          "The module filename is part of a computed expression; a complete page path remains unknown.",
        );
      } else if (next?.kind === "unknown")
        this.#unknown("next-app-chunk", node, next.reason);
      else if (next?.kind === "known")
        this.#emit(
          next.path,
          "next-app-chunk",
          [{ value, location: range(node), origin: "next-app-path" }],
          node,
          false,
        );
    }
    for (const map of this.#contextMaps) {
      if (this.#result.capacity !== null) return this.#result;
      yield* this.#expoRouterContextSteps(map);
    }
    yield* this.#indexRouteParents(index);
    for (const call of this.#calls) {
      if (this.#result.capacity !== null) break;
      yield;
      const first = call.node.arguments[call.namedParent === true ? 1 : 0];
      if (
        first === undefined ||
        t.isSpreadElement(first) ||
        t.isArgumentPlaceholder(first)
      ) {
        this.#unknown(
          call.typed ? "typed-route-tree" : "nested-route-object",
          call.node,
          "The route configuration is unavailable.",
        );
        continue;
      }
      if (call.namedParent === true) {
        const record = this.#resolve(first, call.node, index);
        if (
          record !== undefined &&
          record.unproven === undefined &&
          t.isFunction(record.node)
        ) {
          this.#registeredPath(call.node.arguments[0]!);
        } else {
          this.#claimConfiguration(first, index, false);
          this.#unknown(
            "router-call",
            call.node,
            "The named parent route does not establish a static URL ancestry.",
          );
          yield* this.#walk(first, call.node, false, index, {
            unknownParent: true,
          });
        }
        continue;
      }
      this.#claimConfiguration(first, index, call.typed);
      yield* this.#walk(first, call.node, call.typed, index);
    }
    for (const [node, typed] of this.#automaticRoots) {
      if (this.#result.capacity !== null) break;
      yield;
      const claimed = this.#claimed[typed ? "typed" : "ordinary"];
      const ancestry = new Set<t.ObjectExpression>([node]);
      let root = node,
        owned = claimed.has(root) || this.#rejected.has(root);
      while (!owned && !typed) {
        const parent = this.#routeParents.get(root);
        if (parent === undefined) break;
        if (parent === null || ancestry.has(parent)) {
          this.#unknown(
            "nested-route-object",
            root,
            "Multiple or cyclic parents leave the inferred route ancestry unknown.",
          );
          owned = true;
          break;
        }
        ancestry.add(parent);
        root = parent;
        owned = claimed.has(root) || this.#rejected.has(root);
      }
      if (!owned) {
        this.#unknown(
          typed ? "typed-route-tree" : "nested-route-object",
          root,
          "The routing root is inferred from configuration syntax without a bound route-builder call.",
        );
        this.#claimConfiguration(root, index, typed);
        yield* this.#walk(root, root, typed, index, { inferredRoot: true });
      }
    }
    const roots = new Set(
      this.#result.candidates
        .map(({ path }) => path.split("/")[1])
        .filter(Boolean),
    );
    for (const literal of this.#literalPaths) {
      if (this.#result.capacity !== null) break;
      yield;
      if (this.#propertyValues.has(literal.node)) continue;
      const path = routePath(literal.value, { navigation: true });
      if (path === undefined) continue;
      if (this.#nextRuntime || roots.has(path.split("/")[1]!))
        this.#emit(
          path,
          "route-string-constant",
          [
            {
              value: literal.value,
              location: range(literal.node),
              origin: "literal",
            },
          ],
          literal.node,
          true,
        );
    }
    return this.#result;
  }

  #recordExpoContext(node: t.CallExpression | t.OptionalCallExpression): void {
    const [target, map] = node.arguments;
    if (
      node.arguments.length === 2 &&
      t.isObjectExpression(target) &&
      target.properties.length === 0 &&
      t.isObjectExpression(map) &&
      map.properties.length > 0 &&
      globalReferenceNamespace(node.callee, this.index.bindings, [
        "Object",
        "defineProperties",
      ]) === null &&
      this.#queue(map)
    )
      this.#contextMaps.push(map);
  }

  *#expoRouterContextSteps(map: t.ObjectExpression): Generator<void> {
    let conventions = false;
    for (const property of map.properties) {
      yield;
      if (
        !this.#queue(property) ||
        !t.isObjectProperty(property) ||
        property.computed ||
        !t.isStringLiteral(property.key) ||
        !(yield* hasContextGetter(property.value))
      )
        return;
      const file = classifyExpoRouterContextKey(property.key.value);
      if (file === undefined) return;
      if (file.kind !== "route") conventions = true;
    }
    if (!conventions) {
      this.#unknown(
        "expo-router-context-key",
        map,
        "The bundled require.context file map has no Expo Router layout or special route file, so its keys do not establish file routes.",
      );
      return;
    }
    for (const property of map.properties) {
      yield;
      if (this.#result.capacity !== null) return;
      if (!t.isObjectProperty(property) || !t.isStringLiteral(property.key))
        continue;
      const { key } = property;
      const file = classifyExpoRouterContextKey(key.value);
      if (file?.kind !== "route") continue;
      this.#emit(
        file.path,
        "expo-router-context-key",
        [{ value: key.value, location: range(key), origin: "literal" }],
        key,
        true,
      );
    }
  }

  *#indexRouteParents(index: JavaScriptBindingIndex): Generator<void> {
    for (const parent of this.#routeChildren) {
      const value = this.#fields(parent).values.get("children")?.value;
      if (value === undefined) continue;
      const pending: t.Node[] = [value],
        seen = new Set<t.Node>();
      while (pending.length > 0 && this.#result.capacity === null) {
        yield;
        const raw = pending.pop()!;
        const resolved = this.#resolve(raw, parent, index);
        const node = resolved?.node;
        if (
          node === undefined ||
          (!t.isArrayExpression(node) && !t.isObjectExpression(node))
        ) {
          if (this.#claimConfiguration(raw, index, false, true))
            this.#unknown(
              "nested-route-object",
              raw,
              "The child configuration cannot establish stable route ancestry.",
            );
          continue;
        }
        if (seen.has(node)) continue;
        seen.add(node);
        if (t.isArrayExpression(node)) {
          for (const child of node.elements)
            if (child !== null && this.#queue(child)) pending.push(child);
        } else {
          const previous = this.#routeParents.get(node);
          this.#routeParents.set(
            node,
            previous === undefined || previous === parent ? parent : null,
          );
        }
      }
    }
  }

  #ownDynamicValue(
    node: t.Node,
    navigation: boolean,
    reported = false,
    structured = false,
  ): void {
    if (
      !t.isIdentifier(node) &&
      !isRouteValueBoundary(node, structured) &&
      this.#queue(node)
    )
      this.#dynamicValues.set(node, { node, navigation, reported, structured });
  }

  #navigation(node: t.Node): void {
    const prepared = this.#navigationValues.get(node);
    if (prepared?.unproven !== undefined) {
      this.#unknown(
        "navigation-target",
        node,
        "The navigation destination is an unisolated program variable, so a runtime replacement cannot be excluded.",
      );
      return;
    }
    const unwrapped =
      prepared === undefined
        ? unwrapJavaScriptExpression(node).node
        : prepared.value;
    if (unwrapped === undefined) {
      this.#unknown(
        "navigation-target",
        node,
        "The navigation destination may be dynamic, mutated, projected or cyclic.",
      );
      return;
    }
    const pathnameObject = t.isObjectExpression(unwrapped);
    let destination = unwrapped;
    if (pathnameObject) {
      const fields = this.#fields(unwrapped);
      let local = !fields.unknownKeys && fields.dynamicNames.size === 0;
      for (const key of fields.values.keys())
        if (!localNavigationFields.has(key)) {
          local = false;
          break;
        }
      const pathname = fields.values.get("pathname");
      if (local && pathname !== undefined)
        destination = prepared?.pathname ?? pathname.value;
      this.#ownDynamicValue(node, true, true, true);
    }
    destination = unwrapJavaScriptExpression(destination).node;
    const value = stringValue(destination);
    if (value === undefined) {
      this.#unknown(
        "navigation-target",
        node,
        "The recognized navigation destination is not a supported literal.",
      );
      if (!pathnameObject) this.#ownDynamicValue(node, true, true, true);
      return;
    }
    const path = routePath(value, { navigation: !pathnameObject });
    if (path !== undefined)
      this.#emit(
        path,
        "navigation-target",
        [{ value, location: range(destination), origin: "literal" }],
        prepared?.occurrence ?? destination,
        true,
      );
    else if (
      pathnameObject ||
      (!value.startsWith("//") && !/^[a-z][a-z0-9+.-]*:/iu.test(value))
    )
      this.#unknown(
        "navigation-target",
        node,
        "The relative or unsupported navigation literal cannot establish a rooted path without runtime context.",
      );
  }

  #fields(node: t.ObjectExpression): Fields {
    const cached = this.#fieldsCache.get(node);
    if (cached !== undefined) return cached;
    const values = new Map<string, t.ObjectProperty>(),
      dynamicNames = new Set<string>();
    let unknownKeys = false;
    for (const property of node.properties) {
      if (!this.#queue(property)) {
        unknownKeys = true;
        break;
      }
      if (t.isSpreadElement(property)) {
        values.clear();
        dynamicNames.clear();
        unknownKeys = true;
        continue;
      }
      if (t.isObjectProperty(property) && isObjectPrototypeSetter(property)) {
        unknownKeys = true;
        continue;
      }
      const key = semanticStaticPropertyKey(property.key, property.computed);
      if (key === null) {
        values.clear();
        dynamicNames.clear();
        unknownKeys = true;
      } else if (t.isObjectProperty(property)) {
        values.set(key, property);
        dynamicNames.delete(key);
      } else {
        values.delete(key);
        dynamicNames.add(key);
      }
    }
    const parsed = { values, dynamicNames, unknownKeys };
    this.#fieldsCache.set(node, parsed);
    return parsed;
  }

  #resolve(
    node: t.Node,
    site: t.Node | undefined,
    index: JavaScriptBindingIndex,
  ): RouteValueProof | undefined {
    const seen = new Set<t.Node>();
    let unproven: t.Identifier | undefined;
    for (;;) {
      node = unwrapJavaScriptExpression(node).node;
      if (!t.isIdentifier(node)) return { node, unproven };
      if (seen.has(node) || !this.#queue(node)) return;
      seen.add(node);
      const binding = index.bindingForReferenceAt(node);
      if (binding === undefined) return;
      if (
        unproven === undefined &&
        binding.declarationKinds.has("var") &&
        index.bindings.scopesById.get(binding.scopeId)?.kind === "program" &&
        javaScriptRuntimeContext(index.bindings.program) === "unknown"
      )
        unproven = node;
      const read = semanticBindingAtRead(binding, node, index.bindings);
      if (!read.hasDefiniteInitializer) return;
      const initializer = semanticStableInitializer(
        read.binding,
        index.bindings,
      );
      if (
        initializer === undefined ||
        initializer.projection.length !== 0 ||
        (site !== undefined && index.mayObserve(site, node))
      )
        return;
      node = initializer.node;
    }
  }

  *#memberValues(
    node: t.MemberExpression | t.OptionalMemberExpression,
    mechanism: Mechanism = "navigation-target",
  ): Generator<t.Node> {
    const chain = semanticMemberChain(node, (part) => this.#queue(part));
    if (chain === undefined || !t.isIdentifier(chain.root)) return;
    const binding = this.index.bindingForReferenceAt(chain.root);
    if (binding === undefined) return;
    for (const sources of [binding.initializers, binding.referenceInitializers])
      for (const source of sources) if (!this.#queue(source.node)) return;
    for (const site of semanticMemberWriteNodes(binding))
      if (!this.#queue(site ?? node)) return;
    const sources = semanticProjectedSourcesAtRead(
      binding,
      chain.root,
      chain.members,
      this.index.bindings,
      false,
      node,
    );
    for (const source of sources ?? [])
      yield* this.#selectedValues(source.node, source.path, mechanism);
  }

  *#initializerValues(
    initializer: JavaScriptSemanticBindingState["referenceInitializers"][number],
    mechanism: Mechanism = "navigation-target",
  ): Generator<t.Node> {
    const projection = semanticCopiedReferencePath(initializer, [], "escape");
    if (projection === null) return;
    yield* this.#selectedValues(initializer.node, projection, mechanism);
  }

  *#selectedValues(
    source: t.Node,
    projection: SemanticAliasSelectionPath,
    mechanism: Mechanism,
  ): Generator<t.Node> {
    if (!this.#queue(source)) return;
    const pending: RouteSelectionWork[] = [
      {
        kind: "value",
        node: source,
        projection,
        depth: 0,
        target: { values: null, visited: new WeakMap() },
      },
    ];
    const active = new WeakMap<t.Node, Set<string>>();
    while (pending.length > 0 && this.#result.capacity === null) {
      const work = pending.pop()!;
      if (work.kind === "finish") {
        const { lookup } = work;
        active.get(lookup.receiver)?.delete(work.key);
        for (const value of work.values)
          if (
            !this.#retainSelection(
              pending,
              value,
              lookup.projection,
              lookup.depth + 1,
              lookup.target,
            )
          )
            return;
        continue;
      }
      const { node, projection, depth, target } = work;
      if (work.kind === "value") {
        const paths =
          target.visited.get(node) ??
          new Map<SemanticAliasSelectionPath, Set<number>>();
        const depths = paths.get(projection) ?? new Set<number>();
        if (depths.has(depth)) continue;
        depths.add(depth);
        paths.set(projection, depths);
        target.visited.set(node, paths);
        if (depth === projection.length) {
          if (target.values === null) yield node;
          else target.values.push(node);
          continue;
        }
        const selected = this.#resolve(node, undefined, this.index);
        if (selected === undefined) continue;
        if (
          selected.unproven !== undefined &&
          mechanism !== "navigation-target"
        )
          continue;
        if (
          !t.isObjectExpression(selected.node) &&
          !t.isArrayExpression(selected.node)
        ) {
          for (const branch of this.#selectionBranches(selected.node))
            if (
              !this.#retainSelection(pending, branch, projection, depth, target)
            )
              return;
          continue;
        }
        for (const key of semanticAliasSelectionChoices(projection[depth]!)) {
          if (!this.#queue(node)) return;
          pending.push({
            kind: "lookup",
            node,
            receiver: selected.node,
            key,
            projection,
            depth,
            target,
          });
        }
        continue;
      }
      const key = JSON.stringify(work.key);
      const keys = active.get(work.receiver) ?? new Set<string>();
      if (keys.has(key)) {
        this.#unknown(
          mechanism,
          node,
          "A cyclic selected-value lookup cannot establish its possible data sources.",
        );
        continue;
      }
      keys.add(key);
      active.set(work.receiver, keys);
      const values: t.Node[] = [];
      const returned: SelectedRouteTarget = {
        values,
        visited: new WeakMap(),
      };
      pending.push({ kind: "finish", lookup: work, key, values });
      for (const reference of this.#selectedReferences(
        work.receiver,
        work.key,
      )) {
        if (reference.widenedGetterResult === true)
          this.#unknown(
            mechanism,
            node,
            "An incomplete getter selection, including cyclic expansion, cannot establish its complete data sources.",
          );
        if (
          !this.#retainSelection(
            pending,
            reference.ownerInitializer ?? reference.node,
            reference.path,
            0,
            returned,
          )
        )
          return;
      }
    }
  }

  #selectionBranches(node: t.Node): readonly t.Node[] {
    const branches = t.isConditionalExpression(node)
      ? [node.consequent, node.alternate]
      : t.isLogicalExpression(node)
        ? [node.left, node.right]
        : t.isSequenceExpression(node)
          ? node.expressions
          : t.isAssignmentExpression(node)
            ? [node.right]
            : [];
    return branches.filter((branch) => isNavigationDataEdge(branch, node));
  }

  #selectedReferences(
    node: t.ObjectExpression | t.ArrayExpression,
    key: SelectedRouteLookup["key"],
  ): readonly JavaScriptSemanticObjectReference[] {
    if (t.isObjectExpression(node)) {
      this.#fields(node);
      return this.#result.capacity === null
        ? semanticObjectPropertyReferences(node, [key], this.index.bindings)
        : [];
    }
    for (const element of node.elements)
      if (element !== null && !this.#queue(element)) return [];
    return semanticArrayPropertyReferences(node, [key], this.index.bindings);
  }

  #retainSelection(
    pending: RouteSelectionWork[],
    node: t.Node,
    projection: SemanticAliasSelectionPath,
    depth: number,
    target: SelectedRouteTarget,
  ): boolean {
    if (!this.#queue(node)) return false;
    pending.push({ kind: "value", node, projection, depth, target });
    return true;
  }

  #claimConfiguration(
    root: t.Node,
    index: JavaScriptBindingIndex,
    typed: boolean,
    rejected = false,
  ): boolean {
    let inferredRoots = false;
    const pending: { node: t.Node; typed: boolean }[] = [],
      visited = rejected
        ? { ordinary: new WeakSet<t.Node>(), typed: new WeakSet<t.Node>() }
        : this.#claimed;
    const admit = (
      raw: t.Node | null | undefined,
      interpretation: boolean,
    ): void => {
      if (raw == null) return;
      const node = unwrapJavaScriptExpression(raw).node;
      if (!(
        t.isObjectExpression(node) ||
        t.isArrayExpression(node) ||
        t.isIdentifier(node) ||
        t.isMemberExpression(node) ||
        t.isOptionalMemberExpression(node) ||
        t.isConditionalExpression(node) ||
        t.isLogicalExpression(node) ||
        t.isSequenceExpression(node) ||
        t.isAssignmentExpression(node) ||
        t.isSpreadElement(node) ||
        t.isCallExpression(node) ||
        t.isOptionalCallExpression(node)
      ))
        return;
      // Invalid selected data must not reappear through an independent syntax
      // interpretation. Reuse the classifier that discovered those roots.
      if (
        rejected &&
        t.isObjectExpression(node) &&
        this.#automaticRoots.get(node) === true
      )
        interpretation = true;
      const claimed = visited[interpretation ? "typed" : "ordinary"];
      if (!claimed.has(node) && this.#queue(node)) {
        claimed.add(node);
        if (t.isObjectExpression(node) && this.#automaticRoots.has(node))
          inferredRoots = true;
        if (rejected) this.#rejected.add(node);
        pending.push({ node, typed: interpretation });
      }
    };
    admit(root, typed);
    while (pending.length > 0 && this.#result.capacity === null) {
      const { node, typed } = pending.pop()!;
      if (t.isIdentifier(node)) {
        const binding = index.bindingForReferenceAt(node);
        for (const sources of [
          binding?.initializers ?? [],
          binding?.referenceInitializers ?? [],
        ])
          for (const value of sources)
            for (const selected of this.#initializerValues(
              value,
              typed ? "typed-route-tree" : "nested-route-object",
            ))
              admit(selected, typed);
      } else if (t.isObjectExpression(node)) {
        for (const property of node.properties) {
          if (t.isObjectProperty(property)) {
            const key = semanticStaticPropertyKey(
              property.key,
              property.computed,
            );
            if (key === null || isRouteChildKey(key, typed))
              admit(property.value, typed);
          } else if (t.isSpreadElement(property))
            admit(property.argument, typed);
        }
      } else if (t.isArrayExpression(node))
        for (const child of node.elements) admit(child, typed);
      else if (
        t.isMemberExpression(node) ||
        t.isOptionalMemberExpression(node)
      ) {
        for (const selected of this.#memberValues(
          node,
          typed ? "typed-route-tree" : "nested-route-object",
        ))
          admit(selected, typed);
      } else if (t.isConditionalExpression(node)) {
        admit(node.consequent, typed);
        admit(node.alternate, typed);
      } else if (t.isLogicalExpression(node)) {
        admit(node.left, typed);
        admit(node.right, typed);
      } else if (t.isSequenceExpression(node))
        for (const child of node.expressions) admit(child, typed);
      else if (t.isAssignmentExpression(node)) admit(node.right, typed);
      else if (t.isSpreadElement(node)) admit(node.argument, typed);
      else if (t.isCallExpression(node) || t.isOptionalCallExpression(node))
        for (const child of node.arguments) admit(child, typed);
    }
    return inferredRoots;
  }

  *#walk(
    root: t.Node,
    site: t.Node,
    typed: boolean,
    index: JavaScriptBindingIndex,
    options: { inferredRoot?: boolean; unknownParent?: boolean } = {},
  ): Generator<void> {
    const mechanism = typed ? "typed-route-tree" : "nested-route-object",
      frames: Frame[] = [];
    this.#frame(frames, {
      node: root,
      parent: options.unknownParent === true ? undefined : null,
    });
    while (frames.length > 0 && this.#result.capacity === null) {
      yield;
      const frame = frames.pop()!;
      const proof = this.#resolve(frame.node, site, index);
      if (proof === undefined) {
        this.#claimConfiguration(frame.node, index, typed, true);
        this.#unknown(
          mechanism,
          frame.node,
          "The route configuration may be dynamic, mutated, projected or cyclic.",
        );
        continue;
      }
      if (proof.unproven !== undefined)
        this.#unknown(
          mechanism,
          frame.node,
          "The route configuration comes from an unisolated program variable, so a runtime replacement cannot be excluded and this route set may be incomplete.",
        );
      const node = proof.node;
      let cyclic = false;
      for (
        let parent = frame.ancestry;
        parent !== undefined;
        parent = parent.previous
      )
        if (parent.node === node) {
          cyclic = true;
          break;
        }
      if (cyclic) {
        this.#unknown(
          mechanism,
          frame.node,
          "A cyclic route relationship cannot establish a finite whole path.",
        );
        continue;
      }
      const ancestry = { node, previous: frame.ancestry };
      if (t.isArrayExpression(node)) {
        for (
          let at = node.elements.length - 1;
          at >= 0 && this.#result.capacity === null;
          at--
        ) {
          const child = node.elements[at];
          if (child !== null && child !== undefined)
            this.#frame(frames, {
              node: child,
              parent: frame.parent,
              ancestry,
            });
        }
        continue;
      }
      if (!t.isObjectExpression(node)) {
        this.#claimConfiguration(frame.node, index, typed, true);
        this.#unknown(
          mechanism,
          node,
          "A route configuration is not a static object or array.",
        );
        continue;
      }
      const fields = this.#fields(node);
      if (this.#result.capacity !== null) break;
      const own = fields.values,
        property =
          own.get(typed ? "_$" : "path") ??
          (typed ? undefined : own.get("route"));
      const uncertain =
        fields.unknownKeys ||
        [...fields.dynamicNames].some(
          (key) =>
            typed ||
            key === "path" ||
            key === "route" ||
            key === "children" ||
            key === "index",
        );
      if (uncertain) {
        this.#unknown(
          mechanism,
          node,
          "Spread, computed keys or accessors leave route fields partially unknown.",
        );
      }
      let link = uncertain && property === undefined ? undefined : frame.parent,
        emit = property !== undefined;
      if (property !== undefined) {
        const literal = this.#resolve(property.value, site, index);
        const proven = literal?.unproven === undefined ? literal : undefined;
        if (literal !== undefined) this.#propertyValues.add(literal.node);
        const value =
          proven === undefined ? undefined : stringValue(proven.node);
        if (
          value === undefined ||
          (value !== "" && routePath(value, { relative: true }) === undefined)
        ) {
          this.#unknown(
            mechanism,
            property.value,
            "The parent segment is unknown; descendant full paths are not inferred.",
          );
          link = undefined;
          emit = false;
        } else if (value.startsWith("/") || link !== undefined) {
          link = {
            previous: value.startsWith("/") ? null : link!,
            segment: {
              value,
              location: range(proven!.node),
              origin: "literal",
            },
            inferred: false,
          };
        } else emit = false;
      } else if (
        typed &&
        frame.fallback !== undefined &&
        !uncertain &&
        link !== undefined
      ) {
        link = {
          previous: link,
          segment: {
            value: frame.fallback.key,
            location: range(frame.fallback.node),
            origin: "property-name",
          },
          inferred: true,
        };
        emit = true;
      } else if (!typed) {
        const flag = own.get("index")?.value;
        const proof =
          flag === undefined ? undefined : this.#resolve(flag, site, index);
        const value = proof?.unproven === undefined ? proof?.node : undefined;
        emit = t.isBooleanLiteral(value) && value.value;
        if (flag !== undefined && !t.isBooleanLiteral(value))
          this.#unknown(
            mechanism,
            flag,
            "The index-route flag is not a known boolean at this use.",
          );
      }
      if (emit && link !== undefined) {
        const segments: JavaScriptRouteSegment[] = [];
        let inferred = options.inferredRoot ?? false;
        for (let part = link; part !== null; part = part.previous) {
          segments.push(part.segment);
          inferred ||= part.inferred;
        }
        segments.reverse();
        const minimumBytes = segments.reduce(
          (bytes, segment) => bytes + Buffer.byteLength(segment.value) + 1,
          0,
        );
        if (minimumBytes > this.#remaining()) {
          this.#capacity();
          break;
        }
        let path = "";
        for (const { value } of segments) {
          if (value === "") continue;
          path =
            path === ""
              ? value.startsWith("/")
                ? value
                : `/${value}`
              : `${path}${path.endsWith("/") ? "" : "/"}${value}`;
        }
        this.#emit(
          path || "/",
          mechanism,
          segments,
          property?.value ?? node,
          inferred,
        );
      }
      if (typed) {
        const entries = [...own.entries()];
        for (
          let at = entries.length - 1;
          at >= 0 && this.#result.capacity === null;
          at--
        ) {
          const [key, child] = entries[at]!;
          if (!isRouteChildKey(key, true)) continue;
          this.#frame(frames, {
            node: child.value,
            parent: link,
            ancestry,
            fallback: { key, node: child.key },
          });
        }
      } else {
        const children = own.get("children");
        if (children !== undefined)
          this.#frame(frames, { node: children.value, parent: link, ancestry });
      }
    }
  }

  #unknown(mechanism: Mechanism, node: t.Node, reason: string): void {
    const fact = { mechanism, location: range(node), reason };
    if (this.#reserve("fact", fact)) this.#result.unresolved.push(fact);
  }
  #emit(
    path: string,
    mechanism: Mechanism,
    segments: JavaScriptRouteSegment[],
    node: t.Node,
    inferred: boolean,
  ): void {
    if (this.#result.capacity !== null) return;
    if (Buffer.byteLength(path) > this.#remaining()) {
      this.#capacity();
      return;
    }
    const fact: JavaScriptRouteCandidate = {
      path,
      mechanism,
      segments,
      location: range(node),
      confidence: inferred ? "low" : "medium",
      derivation: inferred
        ? "inferred"
        : segments.length === 1 && segments[0]!.value === path
          ? "literal"
          : "joined",
    };
    const key = JSON.stringify([path, mechanism, node.start, node.end]);
    if (this.#seen.has(key)) return;
    if (this.#reserve("fact", fact)) {
      this.#seen.add(key);
      this.#result.candidates.push(fact);
    }
  }
  #remaining(): number {
    return this.#bytes.remaining;
  }
  #capacity(): void {
    this.#result.capacity ??= {
      kind: "route-work-or-facts",
      limit_bytes: this.factByteBudget,
      accounted_fact_bytes: this.#bytes.used - this.#workBytes,
      accounted_work_bytes: this.#workBytes,
    };
  }
  #reserve(kind: "fact" | "work", value: JsonValue): boolean {
    if (this.#result.capacity !== null) return false;
    const bytes = jsonValueByteLength(value, this.#remaining()) + 1;
    if (!this.#bytes.tryCharge(bytes)) {
      this.#capacity();
      return false;
    }
    if (kind === "work") this.#workBytes += bytes;
    return true;
  }
  #queue(node: t.Node, value: string | null = null): boolean {
    return this.#reserve("work", { location: range(node), value });
  }
  #frame(frames: Frame[], frame: Frame): void {
    if (this.#queue(frame.node)) frames.push(frame);
  }
}
