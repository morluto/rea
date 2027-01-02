import { appendToMapList } from "../appendToMapList.js";
import * as t from "@babel/types";
import { javaScriptProgramStrictness } from "./javascriptSourceParser.js";
import {
  primitiveOwnKeys,
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  semanticArrayIndex,
  semanticPropertyPathKeyMatches,
  type JavaScriptSemanticPropertyPath,
} from "./javascriptSemanticPropertyPaths.js";
import {
  invalidateSemanticEscapedPath,
  invalidateSemanticMutationPaths,
} from "./javascriptSemanticMutationValues.js";
import type { JavaScriptSemanticValue } from "./javascriptSemanticValueTypes.js";
import type { SemanticAliasSelectionPath } from "./javascriptSemanticAliasSelections.js";
import {
  semanticEffectPathCandidates,
  semanticEffectPathMatches,
  semanticSomeEffectPathCandidate,
} from "./javascriptSemanticEffectPathIndex.js";
import {
  isSemanticArrayPatternEffect,
  semanticBindingEffectFollowsCapture,
  semanticEscapeFollowsCapture,
  semanticDefiniteEffectPrecedesReference,
  semanticEffectTiming,
  semanticBindingEffectFollowsRead,
  semanticBindingPrecedesInvocation,
  semanticReadPrecedesEffectWithinActivation,
  semanticTopLevelEffectFollowsCapture,
} from "./javascriptSemanticMutationInitializers.js";
import {
  resolveSemanticBindingState,
  semanticBindingLookupAt,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
  type JavaScriptSemanticMemberEffect,
  type JavaScriptSemanticReferenceEffectsAtSite,
} from "./javascriptSemanticState.js";
import { semanticConsumerMemo } from "./javascriptSemanticConsumer.js";

type AmbientPathResolverFactory = (
  state: JavaScriptSemanticAnalysisState,
  possibleWrites: boolean,
) => (
  node: t.Node,
  site: t.Node | undefined,
) => {
  paths: readonly (readonly (string | null)[])[];
  callerPaths: readonly (readonly (string | null)[])[];
};

export const indexSemanticOpaqueEffects = (
  candidates: readonly {
    node: t.CallExpression;
    scopeId: string;
  }[],
  state: JavaScriptSemanticAnalysisState,
  createAmbientPathResolver: AmbientPathResolverFactory,
): void => {
  if (candidates.length === 0) return;
  const ambientPaths = createAmbientPathResolver(state, true);
  const holdsGlobalEval = (node: t.CallExpression): boolean => {
    const { paths, callerPaths } = ambientPaths(node.callee, node);
    return [...paths, ...callerPaths].some(
      (path) => path.length === 2 && path[0] === "global" && path[1] === "eval",
    );
  };
  for (const { node, scopeId } of candidates) {
    state.opaqueEffects.evalCalls.push(node);
    if (
      resolveSemanticBindingState(state, node, "eval") !== undefined &&
      !holdsGlobalEval(node)
    )
      continue;
    state.opaqueEffects.sites.add(node);
    if (!strictEval(node, state)) state.opaqueEffects.sloppySites.add(node);
    appendToMapList(state.opaqueEffects.byScope, scopeId, node);
    let scope = state.scopesById.get(scopeId);
    while (scope?.parentScopeId != null) {
      const children =
        state.opaqueEffects.children.get(scope.parentScopeId) ??
        new Set<string>();
      if (children.has(scope.scopeId)) break;
      children.add(scope.scopeId);
      state.opaqueEffects.children.set(scope.parentScopeId, children);
      scope = state.scopesById.get(scope.parentScopeId);
    }
  }
};

export const createSemanticOpaqueGlobalObserver = (
  state: JavaScriptSemanticAnalysisState,
  dependencies: {
    createAmbientPathResolver: AmbientPathResolverFactory;
    createSemanticModuleInterop: (
      state: JavaScriptSemanticAnalysisState,
      options?: {
        intrinsicPath: (node: t.Node) => readonly string[] | undefined;
      },
    ) => {
      intrinsicPath: (node: t.Node) => readonly string[] | undefined;
      intrinsicInvocation: (
        node:
          | t.CallExpression
          | t.OptionalCallExpression
          | t.NewExpression
          | t.TaggedTemplateExpression,
      ) => { readonly path: readonly string[] } | undefined;
    };
  },
): ((node: t.Node) => void) | undefined => {
  if (!state.opaqueEffects.mayReferenceGlobalCode) return undefined;
  const ambientPaths = dependencies.createAmbientPathResolver(state, true);
  let invocationSite: t.Node | undefined;
  const interop = dependencies.createSemanticModuleInterop(state, {
    intrinsicPath: (node) => {
      const { paths, callerPaths } = ambientPaths(node, invocationSite);
      const path =
        paths.find((path) => path[1] === "eval" || path[1] === "Function") ??
        callerPaths.find(
          (path) => path[1] === "eval" || path[1] === "Function",
        ) ??
        paths[0];
      if (path?.[0] !== "global" || path.some((key) => key === null))
        return undefined;
      return path[1] === "eval" || path[1] === "Function"
        ? ["intrinsic", ...(path as readonly string[])]
        : ["intrinsic", ...(path.slice(1) as readonly string[])];
    },
  });
  return (node) => {
    if (
      !t.isCallExpression(node) &&
      !t.isOptionalCallExpression(node) &&
      !t.isNewExpression(node) &&
      !t.isTaggedTemplateExpression(node)
    )
      return;
    invocationSite = node;
    const path = interop.intrinsicInvocation(node)?.path;
    if (
      path?.join(".") === "intrinsic.global.eval" ||
      path?.join(".") === "intrinsic.global.Function"
    )
      state.opaqueEffects.globalSites.push(node);
  };
};

export const semanticOpaqueGlobalMayHaveChanged = (
  read: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  state.opaqueEffects.globalSites.some(
    (effect) => semanticEffectTiming(read, effect, state) !== "after",
  );

function* semanticOpaqueBindingEffects(
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
  kind: "binding" | "reference" = "binding",
): Generator<t.CallExpression> {
  if (state.opaqueEffects.byScope.size === 0) return;
  const pending = [
    kind === "reference" ? activation(binding.scopeId, state) : binding.scopeId,
  ];
  while (pending.length > 0) {
    const scope = pending.pop()!;
    for (const node of state.opaqueEffects.byScope.get(scope) ?? [])
      if (
        kind === "reference" ||
        resolveSemanticBindingState(state, node, binding.name)?.bindingId ===
          binding.bindingId
      )
        yield node;
    for (const child of state.opaqueEffects.children.get(scope) ?? [])
      pending.push(child);
  }
}

const semanticBindingMayHaveOpaqueEffect = (
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
  read?: t.Node,
  kind: "binding" | "reference" = "binding",
): boolean => {
  if (state.opaqueEffects.byScope.size === 0) return false;
  for (const effect of semanticOpaqueBindingEffects(binding, state, kind))
    if (
      read === undefined ||
      (semanticEffectTiming(read, effect, state) !== "after" &&
        !semanticBindingEffectFollowsCapture(
          binding,
          read,
          effect,
          state.parentsByNode,
        ) &&
        !(
          kind === "binding" &&
          semanticBindingEffectFollowsRead(
            binding,
            read,
            effect,
            state.parentsByNode,
          )
        ))
    )
      return true;
  return false;
};

const semanticOpaqueNameMayHaveChanged = (
  read: t.Node,
  state: JavaScriptSemanticAnalysisState,
  binding?: JavaScriptSemanticBindingState,
): boolean => {
  if (state.opaqueEffects.byScope.size === 0) return false;
  const visible = new Set<string>();
  let node: t.Node | undefined = read;
  while (node !== undefined) {
    const scope = state.scopeByNode.get(node);
    if (scope !== undefined) {
      let current: typeof scope | undefined = scope;
      while (current !== undefined) {
        visible.add(current.scopeId);
        current =
          current.parentScopeId === null
            ? undefined
            : state.scopesById.get(current.parentScopeId);
      }
      break;
    }
    node = state.parentsByNode.get(node);
  }
  for (const [scopeId, sites] of state.opaqueEffects.byScope) {
    let scope = state.scopesById.get(scopeId);
    while (
      scope !== undefined &&
      scope.kind !== "function" &&
      scope.kind !== "program"
    )
      scope =
        scope.parentScopeId === null
          ? undefined
          : state.scopesById.get(scope.parentScopeId);
    if (
      scope !== undefined &&
      visible.has(scope.scopeId) &&
      (binding === undefined ||
        activation(binding.scopeId, state) !== scope.scopeId) &&
      sites.some(
        (effect) =>
          state.opaqueEffects.sloppySites.has(effect) &&
          (binding === undefined ||
            resolveSemanticBindingState(state, effect, binding.name)
              ?.bindingId === binding.bindingId) &&
          semanticEffectTiming(read, effect, state) !== "after" &&
          !semanticReadPrecedesEffectWithinActivation(
            read,
            effect,
            state.parentsByNode,
          ),
      )
    )
      return true;
  }
  return false;
};

const IMMUTABLE_GLOBALS = new Set(["undefined", "NaN", "Infinity"]);

export const opaqueCodeMayChangeGlobalRead = (
  reference: t.Node,
  state: JavaScriptSemanticAnalysisState,
  root: string,
  observedAt: t.Node = reference,
): boolean =>
  semanticOpaqueNameMayHaveChanged(reference, state) ||
  (!IMMUTABLE_GLOBALS.has(root) &&
    semanticOpaqueGlobalMayHaveChanged(observedAt, state));

export const ambientPathMayHaveChanged = (
  state: JavaScriptSemanticAnalysisState,
  path: JavaScriptSemanticPropertyPath,
  observes: "value" | "contents" = "value",
): boolean =>
  state.ambientWrites.covers(path) ||
  (observes === "contents" && state.ambientEscapes.covers(path));

export const ambientPathOrMemberMayHaveChanged = (
  state: JavaScriptSemanticAnalysisState,
  path: JavaScriptSemanticPropertyPath,
): boolean =>
  state.ambientWrites.touches(path) || state.ambientEscapes.touches(path);

export const ambientBindingHasWrites = (
  state: JavaScriptSemanticAnalysisState,
  name: string,
): boolean => state.ambientBindingWrites.has(name);

export const ambientEffectCovers = (
  effect: JavaScriptSemanticAnalysisState["ambientWriteEffects"][number],
  target: readonly string[],
): boolean =>
  effect.path.length <= target.length &&
  effect.path.every((key, index) =>
    semanticPropertyPathKeyMatches(key, target[index]!),
  );

export type SemanticEffectOrdering = "activation" | "top-level";

export const semanticEffectMayPrecede = (
  state: JavaScriptSemanticAnalysisState,
  read: t.Node,
  effect: t.Node | undefined,
  ordering: SemanticEffectOrdering = "activation",
): boolean =>
  ordering === "activation"
    ? semanticEffectTiming(read, effect, state) !== "after"
    : !semanticTopLevelEffectFollowsCapture(read, effect, state.parentsByNode);

export const semanticEffectMayFollow = (
  state: JavaScriptSemanticAnalysisState,
  read: t.Node,
  effect: t.Node | undefined,
): boolean => semanticEffectTiming(read, effect, state) !== "before";

type AmbientEffect =
  JavaScriptSemanticAnalysisState["ambientWriteEffects"][number];

export const semanticArrayPrototypeIterationMayChange = (
  path: JavaScriptSemanticPropertyPath,
): boolean => {
  let offset = 0;
  while (path[offset] === "constructor" && path[offset + 1] === "prototype")
    offset += 2;
  const key = path[offset];
  return (
    key === undefined ||
    key === null ||
    typeof key === "object" ||
    semanticArrayIndex(key) !== null ||
    key === "__proto__"
  );
};

export const semanticAmbientArrayIterationUnknown = (
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const changesIteration = ({ path }: AmbientEffect): boolean =>
    path[0] === "global" &&
    (path[1] === "Array" || path[1] === "Object" || path[1] === null) &&
    (path[2] === "prototype" || path[2] === null) &&
    semanticArrayPrototypeIterationMayChange(path.slice(3));
  return (
    state.ambientWriteEffects.some(changesIteration) ||
    state.ambientEscapeEffects.some(changesIteration)
  );
};

type MemberWrite = JavaScriptSemanticBindingState["memberWrites"][number];

type AmbientEffectSelection = () => {
  readonly writes: readonly AmbientEffect[];
  readonly escapes: readonly AmbientEffect[];
};

export const selectAmbientEffects = (
  state: JavaScriptSemanticAnalysisState,
  selects: (effect: AmbientEffect) => boolean,
): AmbientEffectSelection => {
  const appended = (log: readonly AmbientEffect[]) => {
    const selected: AmbientEffect[] = [];
    let examined = 0;
    return (): readonly AmbientEffect[] => {
      for (; examined < log.length; examined += 1) {
        const effect = log[examined]!;
        if (selects(effect)) selected.push(effect);
      }
      return selected;
    };
  };
  const writes = appended(state.ambientWriteEffects);
  const escapes = appended(state.ambientEscapeEffects);
  return () => ({ writes: writes(), escapes: escapes() });
};

const ambientPathSelections =
  semanticConsumerMemo<Map<string, AmbientEffectSelection>>();

const ambientPathEffects = (
  state: JavaScriptSemanticAnalysisState,
  path: readonly string[],
): ReturnType<AmbientEffectSelection> => {
  let byPath = ambientPathSelections.get(state);
  if (byPath === undefined) {
    byPath = new Map();
    ambientPathSelections.set(state, byPath);
  }
  const key = JSON.stringify(path);
  let selection = byPath.get(key);
  if (selection === undefined) {
    selection = selectAmbientEffects(state, (effect) =>
      ambientEffectCovers(effect, path),
    );
    byPath.set(key, selection);
  }
  return selection();
};

export const ambientPathMayObserveAt = (
  state: JavaScriptSemanticAnalysisState,
  read: t.Node,
  path: readonly string[],
  observes: "value" | "contents" = "value",
  ignoreEscape?: (effect: AmbientEffect) => boolean,
): boolean => {
  const { writes, escapes } = ambientPathEffects(state, path);
  const mayPrecede = ({ node }: AmbientEffect): boolean =>
    semanticEffectMayPrecede(state, read, node);
  return (
    writes.some(mayPrecede) ||
    (observes === "contents" &&
      escapes.some((effect) => !ignoreEscape?.(effect) && mayPrecede(effect)))
  );
};

export const intrinsicPrototypeMemberMayHaveChanged = (
  state: JavaScriptSemanticAnalysisState,
  constructor: string,
  member: string,
  read?: t.Node,
): boolean =>
  [constructor, "Object"].some((owner) =>
    [[member], ["__proto__", member]].some((suffix) => {
      const path = ["global", owner, "prototype", ...suffix];
      return read === undefined
        ? ambientPathMayHaveChanged(state, path, "contents")
        : ambientPathMayObserveAt(state, read, path, "contents");
    }),
  );

export const ambientMemberReadMayChangeAt = (
  state: JavaScriptSemanticAnalysisState,
  read: t.Node,
  path: readonly string[],
): boolean => {
  const { writes, escapes } = ambientPathEffects(state, path);
  const projectedBeforeRead = ({ node }: AmbientEffect): boolean =>
    node !== undefined &&
    state.projectedPropertyReadSites.has(node) &&
    semanticEffectMayPrecede(state, read, node);
  return writes.some(projectedBeforeRead) || escapes.some(projectedBeforeRead);
};

export const ambientBindingMayObserveWriteAt = (
  state: JavaScriptSemanticAnalysisState,
  read: t.Node,
  name: string,
): boolean =>
  (state.ambientBindingWrites.get(name) ?? []).some((write) =>
    semanticEffectMayPrecede(state, read, write),
  );

export const evalCallMayPrecede = (
  state: JavaScriptSemanticAnalysisState,
  read: t.Node,
): boolean =>
  state.opaqueEffects.evalCalls.some((call) =>
    semanticEffectMayPrecede(state, read, call),
  );

export const semanticAmbientEffectGeneration = (
  state: JavaScriptSemanticAnalysisState,
  observes: "value" | "contents" = "value",
): number =>
  state.ambientWriteEffects.length +
  (observes === "contents" ? state.ambientEscapeEffects.length : 0);

export const semanticBindingEffectGeneration = (
  binding: JavaScriptSemanticBindingState,
): number => binding.memberWrites.length + binding.escapedPaths.length;

export const hasRecordedReferenceEffects = (
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  semanticBindingEffectGeneration(binding) > 0 ||
  state.opaqueEffects.byScope.size > 0;

export function* semanticAmbientIntrinsicWrites(
  state: JavaScriptSemanticAnalysisState,
): Generator<{
  readonly site: t.Node;
  readonly path: readonly (string | null)[];
}> {
  for (const { node, path } of state.ambientWriteEffects)
    if (path[0] === "global")
      yield {
        site: node ?? state.program,
        path: [
          "intrinsic",
          ...path
            .slice(1)
            .map((key) =>
              key === null || typeof key === "object" ? null : String(key),
            ),
        ],
      };
}

export const ambientPathWriteSites = (
  state: JavaScriptSemanticAnalysisState,
  path: readonly string[],
): readonly (t.Node | undefined)[] =>
  ambientPathEffects(state, path).writes.map(({ node }) => node);

export const bindingMemberEffectMayPrecede = (
  state: JavaScriptSemanticAnalysisState,
  binding: JavaScriptSemanticBindingState,
  read: t.Node,
): boolean =>
  binding.memberWrites.some(
    (effect) => semanticEffectTiming(read, effect.node, state) !== "after",
  ) ||
  binding.escapedPaths.some(
    (effect) =>
      effect.node !== undefined &&
      !(
        (effect.node.start ?? -1) <= (read.start ?? -1) &&
        (effect.node.end ?? -1) >= (read.end ?? -1)
      ) &&
      semanticEffectTiming(read, effect.node, state) !== "after",
  );

export const bindingMemberEffectMayPrecedeReads = (
  state: JavaScriptSemanticAnalysisState,
  binding: JavaScriptSemanticBindingState,
  observedAt: (
    kind: "member-write" | "escape",
    effect: MemberWrite,
  ) => readonly t.Node[] | undefined,
  ordering: SemanticEffectOrdering,
  observes: "member-writes" | "member-effects" = "member-effects",
): boolean => {
  for (const [kind, effects] of [
    ["member-write", binding.memberWrites],
    ["escape", observes === "member-effects" ? binding.escapedPaths : []],
  ] as const)
    for (const effect of effects) {
      const reads = observedAt(kind, effect);
      if (
        reads?.every((read) =>
          semanticEffectMayPrecede(state, read, effect.node, ordering),
        )
      )
        return true;
    }
  return false;
};

export const bindingProjectedContentsMayChangeAt = (
  state: JavaScriptSemanticAnalysisState,
  binding: JavaScriptSemanticBindingState,
  path: JavaScriptSemanticPropertyPath,
  read: t.Node,
): boolean =>
  opaqueCodeMayReachBindingReference(binding, state, read) ||
  bindingMemberEffectMayPrecedeReads(
    state,
    binding,
    (kind, effect) =>
      (kind === "escape" || effect.path.length > path.length) &&
      semanticEffectPathMatches(effect.path.slice(0, path.length), path)
        ? [read]
        : undefined,
    "activation",
  );

export const bindingAssignmentMayPrecede = (
  state: JavaScriptSemanticAnalysisState,
  binding: JavaScriptSemanticBindingState,
  read: t.Node,
): boolean =>
  binding.referenceInitializers.some(
    ({ assignment, node }) =>
      assignment && semanticEffectTiming(read, node, state) !== "after",
  );

export const bindingInitializersMayPrecede = (
  state: JavaScriptSemanticAnalysisState,
  binding: JavaScriptSemanticBindingState,
  read: t.Node,
): JavaScriptSemanticBindingState["initializers"] =>
  binding.initializers.filter(
    ({ node }) => semanticEffectTiming(read, node, state) !== "after",
  );

export const prototypeMutationMayPrecede = (
  state: JavaScriptSemanticAnalysisState,
  owner: string,
  read: t.Node,
): boolean =>
  state.prototypeMutationSites.some(
    (effect) =>
      effect.owner === owner &&
      semanticEffectTiming(read, effect.node, state) !== "after",
  );

export const bindingMethodMayHaveChanged = (
  binding: JavaScriptSemanticBindingState,
  method: string,
  read: t.Node,
  state: JavaScriptSemanticAnalysisState,
  {
    fresh,
    inherited,
    definingPrototypeDepth,
    isolatedNativeCloses,
    targets,
  }: {
    fresh: boolean;
    inherited: boolean;
    definingPrototypeDepth: number | undefined;
    isolatedNativeCloses: boolean;
    targets: (effect: JavaScriptSemanticMemberEffect) => boolean;
  },
): boolean => {
  const reachesReceiver = (
    path: JavaScriptSemanticPropertyPath,
    length: number,
    escape = false,
  ) => {
    if (!inherited) return length === 0;
    let receiver = true;
    let constructor = false;
    for (let i = 0; i < length && (receiver || constructor); i++) {
      const key = path[i]!;
      const nextConstructor: boolean =
        receiver && semanticPropertyPathKeyMatches(key, "constructor");
      receiver =
        (receiver && semanticPropertyPathKeyMatches(key, "__proto__")) ||
        (constructor && semanticPropertyPathKeyMatches(key, "prototype"));
      constructor = nextConstructor;
    }
    return receiver || (escape && constructor);
  };
  const mayPrecede = (
    effect: t.Node | undefined,
    onInstance: boolean,
  ): boolean =>
    semanticEffectTiming(read, effect, state) !== "after" &&
    !(
      fresh &&
      onInstance &&
      effect !== undefined &&
      semanticReadPrecedesEffectWithinActivation(
        read,
        effect,
        state.parentsByNode,
      )
    );
  for (const effect of semanticOpaqueBindingEffects(
    binding,
    state,
    "reference",
  ))
    if (mayPrecede(effect, !inherited)) return true;
  const shadowedWrite = (path: JavaScriptSemanticPropertyPath): boolean =>
    definingPrototypeDepth !== undefined &&
    path.length - 1 > definingPrototypeDepth &&
    path.at(-1) === method &&
    path.slice(0, -1).every((key) => key === "__proto__");
  return (
    binding.memberWrites.some(
      (effect) =>
        (effect.path.length > 1 || targets(effect)) &&
        !shadowedWrite(effect.path) &&
        (effect.path.length === 0 ||
          (reachesReceiver(effect.path, effect.path.length - 1) &&
            (semanticPropertyPathKeyMatches(effect.path.at(-1)!, method) ||
              (inherited &&
                semanticPropertyPathKeyMatches(
                  effect.path.at(-1)!,
                  "__proto__",
                ))))) &&
        mayPrecede(effect.node, effect.path.length <= 1),
    ) ||
    binding.escapedPaths.some((effect) => {
      const instanceOnly = effect.path.length === 0 && !inherited;
      return (
        !(isolatedNativeCloses && effect.path.length === 0) &&
        (!instanceOnly || targets(effect)) &&
        reachesReceiver(effect.path, effect.path.length, true) &&
        effect.node !== state.parentsByNode.get(read) &&
        mayPrecede(effect.node, instanceOnly)
      );
    })
  );
};

export const requiredModuleSurfaceTouched = (
  state: JavaScriptSemanticAnalysisState,
  specifier: string,
  mutableEntries: readonly string[],
): boolean =>
  (state.requiredModuleEffects.get(specifier) ?? []).some(
    ({ path, kind }) =>
      kind === "write" ||
      path.every(
        (key, index) =>
          typeof key !== "string" ||
          key === "prototype" ||
          (key === "constructor" && path[index - 1] === "prototype") ||
          mutableEntries.includes(key),
      ),
  );

export const bindingObjectEscapedOutside = (
  binding: JavaScriptSemanticBindingState,
  except: t.Node | undefined,
): boolean =>
  binding.escapedPaths.some(
    (effect) => effect.path.length === 0 && effect.node !== except,
  );

export const bindingHasMemberWrites = (
  binding: JavaScriptSemanticBindingState,
): boolean => binding.memberWrites.length > 0;

export const bindingEffectsConfinedToReceiverCalls = (
  binding: JavaScriptSemanticBindingState,
  matchesCall: (node: t.Node) => boolean,
): boolean =>
  !bindingHasMemberWrites(binding) &&
  binding.escapedPaths.every(
    ({ node, path }) =>
      path.length === 0 && node !== undefined && matchesCall(node),
  );

export const bindingHasEscapesOutside = (
  binding: JavaScriptSemanticBindingState,
  except: t.Node | undefined,
): boolean => binding.escapedPaths.some((effect) => effect.node !== except);

export function* semanticMemberWriteNodes(
  binding: JavaScriptSemanticBindingState,
): Generator<t.Node | undefined> {
  for (const effect of binding.memberWrites) {
    yield effect.node;
    for (const source of effect.assignedSources ?? []) yield source.node;
  }
}

export function* semanticMemberWriteSources(
  binding: JavaScriptSemanticBindingState,
): Generator<NonNullable<AmbientEffect["assignedSources"]>[number]> {
  for (const effect of binding.memberWrites)
    yield* effect.assignedSources ?? [];
}

const storesReference = (effect: MemberWrite): boolean =>
  effect.assignedSources?.some(
    (source) =>
      primitiveOwnKeys(unwrapJavaScriptExpression(source.node).node) === null ||
      source.iterationSources !== undefined ||
      source.fallbackSources !== undefined ||
      source.requiredSources !== undefined,
  ) === true;

const referenceStores = new WeakMap<
  readonly MemberWrite[],
  { readonly stores: MemberWrite[]; classified: number }
>();

const bindingReferenceStores = (
  binding: JavaScriptSemanticBindingState,
): readonly MemberWrite[] => {
  const writes = binding.memberWrites;
  let index = referenceStores.get(writes);
  if (index === undefined) {
    index = { stores: [], classified: 0 };
    referenceStores.set(writes, index);
  }
  for (; index.classified < writes.length; index.classified += 1) {
    const effect = writes[index.classified]!;
    if (storesReference(effect)) index.stores.push(effect);
  }
  return index.stores;
};

export const semanticEscapedStorePaths = (
  binding: JavaScriptSemanticBindingState,
  path: JavaScriptSemanticPropertyPath,
): readonly JavaScriptSemanticPropertyPath[] => {
  const paths = new Map<string, JavaScriptSemanticPropertyPath>();
  for (const effect of bindingReferenceStores(binding))
    if (effect.path.length <= path.length) {
      if (semanticEffectPathMatches(effect.path, path))
        paths.set(JSON.stringify(path), path);
    } else if (
      path.length === 0 ||
      semanticEffectPathMatches(path, effect.path)
    )
      paths.set(JSON.stringify(effect.path), effect.path);
  return [...paths.values()];
};

export const semanticBindingStoresAtOrBelow = (
  binding: JavaScriptSemanticBindingState,
  path: JavaScriptSemanticPropertyPath,
): boolean =>
  bindingReferenceStores(binding).some(
    (effect) =>
      effect.path.length >= path.length &&
      (path.length === 0 || semanticEffectPathMatches(path, effect.path)),
  );

export function* semanticStoredSourcesReaching(
  binding: JavaScriptSemanticBindingState,
  path: JavaScriptSemanticPropertyPath,
): Generator<NonNullable<AmbientEffect["assignedSources"]>[number]> {
  for (const effect of bindingReferenceStores(binding))
    if (
      path.length === 0 ||
      semanticEffectPathMatches(effect.path, path) ||
      semanticEffectPathMatches(path, effect.path)
    )
      yield* effect.assignedSources ?? [];
}

const sameLiteralPrefix = (
  prefix: JavaScriptSemanticPropertyPath,
  path: SemanticAliasSelectionPath,
): boolean =>
  prefix.every(
    (key, index) =>
      key !== null &&
      typeof key !== "object" &&
      path[index] !== null &&
      typeof path[index] !== "object" &&
      String(key) === String(path[index]),
  );

export const semanticBindingHasMemberEffectBelow = (
  binding: JavaScriptSemanticBindingState,
  path: SemanticAliasSelectionPath,
  depth: number,
): boolean =>
  [binding.memberWrites, binding.escapedPaths].some((effects) =>
    semanticSomeEffectPathCandidate(
      effects,
      path,
      (effect) => effect.path.length > depth,
    ),
  );

export const semanticBindingMemberWritesObservedAt = (
  state: JavaScriptSemanticAnalysisState,
  binding: JavaScriptSemanticBindingState,
  path: SemanticAliasSelectionPath,
  read: {
    readonly at: (depth: number) => t.Node;
    readonly freshWithinActivation?: true;
    readonly capturedAt: ((depth: number) => t.Node | undefined) | undefined;
    readonly captured: readonly {
      readonly node: t.Node;
      readonly projection: unknown;
    }[];
  },
  freshReceiver: (
    root: t.Node,
    path: JavaScriptSemanticPropertyPath,
    state: JavaScriptSemanticAnalysisState,
  ) => boolean,
): {
  readonly writes: readonly MemberWrite[];
  readonly replaced: boolean;
  readonly superseded: (effect: MemberWrite) => boolean;
  readonly escapeMayPrecede: (
    include?: (effect: MemberWrite) => boolean,
  ) => boolean;
} => {
  const { at, capturedAt, captured } = read;
  type PrefixReplacement = MemberWrite & {
    readonly receiverIdentity: "definite";
    readonly node: t.AssignmentExpression;
  };
  const prefixReplacements =
    capturedAt === undefined
      ? []
      : binding.memberWrites.filter(
          (replacement): replacement is PrefixReplacement =>
            replacement.receiverIdentity === "definite" &&
            t.isAssignmentExpression(replacement.node, { operator: "=" }) &&
            replacement.path.length < path.length,
        );
  const targetsReplacedPrefix = (effect: MemberWrite): boolean =>
    prefixReplacements.some((replacement) => {
      const capture = capturedAt!(replacement.path.length);
      const receiverAt = effect.receiverAt ?? effect.node;
      return (
        capture !== undefined &&
        receiverAt !== undefined &&
        replacement.path.length < effect.path.length &&
        sameLiteralPrefix(replacement.path, effect.path) &&
        semanticTopLevelEffectFollowsCapture(
          capture,
          replacement.node,
          state.parentsByNode,
        ) &&
        semanticDefiniteEffectPrecedesReference(
          replacement.node,
          receiverAt,
          state.parentsByNode,
        ) &&
        freshReceiver(
          replacement.node.right,
          effect.path.slice(replacement.path.length, -1),
          state,
        )
      );
    });
  const followsFreshRead = (effect: MemberWrite) =>
    read.freshWithinActivation === true &&
    effect.node !== undefined &&
    semanticReadPrecedesEffectWithinActivation(
      at(effect.path.length),
      effect.node,
      state.parentsByNode,
    );
  const matches = (effect: MemberWrite) =>
    semanticEffectPathMatches(effect.path, path) &&
    (effect.receiverInitializers === undefined ||
      effect.receiverInitializers.length === 0 ||
      captured.length === 0 ||
      effect.receiverInitializers.some((receiver) =>
        captured.some(
          (source) =>
            source.node === receiver.node &&
            JSON.stringify(source.projection) ===
              JSON.stringify(receiver.projection),
        ),
      )) &&
    semanticEffectTiming(at(effect.path.length), effect.node, state) !==
      "after" &&
    !followsFreshRead(effect) &&
    !targetsReplacedPrefix(effect);
  const writes = semanticEffectPathCandidates(
    binding.memberWrites,
    path,
  ).filter(matches);
  let replacement: MemberWrite | undefined;
  for (const effect of writes) {
    if (
      effect.receiverIdentity === "definite" &&
      t.isAssignmentExpression(effect.node, { operator: "=" }) &&
      sameLiteralPrefix(effect.path, path) &&
      semanticDefiniteEffectPrecedesReference(
        effect.node,
        at(effect.path.length),
        state.parentsByNode,
      ) &&
      (replacement === undefined ||
        semanticDefiniteEffectPrecedesReference(
          replacement.node!,
          effect.node,
          state.parentsByNode,
        ) ||
        (replacement.node === effect.node &&
          (replacement.assignedSources?.[0]?.target?.start ?? -1) <
            (effect.assignedSources?.[0]?.target?.start ?? -1)))
    )
      replacement = effect;
  }
  const superseded = (effect: MemberWrite) =>
    replacement !== undefined &&
    effect.node !== undefined &&
    effect !== replacement &&
    ((read.freshWithinActivation &&
      semanticReadPrecedesEffectWithinActivation(
        effect.node,
        replacement.node!,
        state.parentsByNode,
      )) ||
      semanticEffectTiming(replacement.node!, effect.node, state) ===
        "before" ||
      (effect.node === replacement.node &&
        (effect.assignedSources?.[0]?.target?.start ?? -1) <
          (replacement.assignedSources?.[0]?.target?.start ?? -1)));
  return {
    writes,
    replaced: replacement !== undefined,
    superseded,
    escapeMayPrecede: (include) =>
      semanticSomeEffectPathCandidate(
        binding.escapedPaths,
        path,
        (effect) =>
          matches(effect) && !superseded(effect) && include?.(effect) !== false,
      ),
  };
};

const semanticBindingCanBeRebound = (
  binding: JavaScriptSemanticBindingState,
): boolean =>
  binding.mutable ||
  (binding.definitions.some(
    ({ kind }) => kind === "function" || kind === "class",
  ) &&
    binding.initializers.some(
      ({ node }) => t.isFunctionDeclaration(node) || t.isClassDeclaration(node),
    ));

export const opaqueCodeMayRebindBinding = (
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
  read?: t.Node,
): boolean =>
  (semanticBindingCanBeRebound(binding) &&
    semanticBindingMayHaveOpaqueEffect(binding, state, read)) ||
  (read !== undefined &&
    semanticOpaqueNameMayHaveChanged(read, state, binding));

const opaqueCodeMayReachBindingReference = (
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
  capturePoint: t.Node | undefined,
): boolean =>
  semanticBindingMayHaveOpaqueEffect(binding, state, capturePoint, "reference");

export const bindingHasUnmodeledMemberValues = (
  binding: JavaScriptSemanticBindingState,
  write: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (opaqueCodeMayReachBindingReference(binding, state, undefined))
    return true;
  if (
    binding.memberWrites.some((effect) => effect.assignedSources === undefined)
  )
    return true;
  const storeIsModeled = binding.memberWrites.some(
    (effect) => effect.node === write,
  );
  return binding.escapedPaths.some(
    (effect) => effect.node !== write || !storeIsModeled,
  );
};

const inactiveMemberWriteNodes = new WeakMap<
  JavaScriptSemanticAnalysisState,
  WeakSet<t.Node>
>();

export const retainSemanticInactiveMemberWrites = (
  state: JavaScriptSemanticAnalysisState,
  nodes: readonly t.Node[],
): void => {
  inactiveMemberWriteNodes.set(state, new WeakSet(nodes));
};

const observesCapturedWrite = (
  binding: JavaScriptSemanticBindingState,
  capture: t.Node | undefined,
  node: t.Node | undefined,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  node === undefined ||
  (inactiveMemberWriteNodes.get(state)?.has(node) !== true &&
    (capture === undefined ||
      !semanticBindingEffectFollowsCapture(
        binding,
        capture,
        node,
        state.parentsByNode,
      )));

const observesCapturedEscape = (
  binding: JavaScriptSemanticBindingState,
  capture: t.Node | undefined,
  node: t.Node | undefined,
  parents: JavaScriptSemanticAnalysisState["parentsByNode"],
): boolean =>
  capture === undefined ||
  !semanticEscapeFollowsCapture(binding, capture, node, parents);

export const capturedBindingPathMayHaveChanged = (
  binding: JavaScriptSemanticBindingState,
  path: readonly string[],
  capture: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  return (
    opaqueCodeMayReachBindingReference(binding, state, capture) ||
    semanticOpaqueGlobalMayHaveChanged(capture, state) ||
    semanticSomeEffectPathCandidate(
      binding.memberWrites,
      path,
      (effect) =>
        semanticEffectPathMatches(effect.path, path) &&
        observesCapturedWrite(binding, capture, effect.node, state),
    ) ||
    semanticSomeEffectPathCandidate(
      binding.escapedPaths,
      path,
      (effect) =>
        semanticEffectPathMatches(effect.path, path) &&
        observesCapturedEscape(
          binding,
          capture,
          effect.node,
          state.parentsByNode,
        ),
    )
  );
};

export const bindingPathOnlyEscapesAtLaterIteratorEffects = (
  binding: JavaScriptSemanticBindingState,
  path: readonly string[],
  read: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  let laterIterator = false;
  const matches = (effect: JavaScriptSemanticMemberEffect): boolean =>
    semanticEffectPathMatches(effect.path, path);
  if (
    semanticSomeEffectPathCandidate(binding.escapedPaths, path, (effect) => {
      if (!matches(effect)) return false;
      if (
        !isSemanticArrayPatternEffect(effect.node) ||
        semanticEffectTiming(read, effect.node, state) !== "after"
      )
        return true;
      laterIterator = true;
      return false;
    }) ||
    !laterIterator
  )
    return false;
  return (
    !opaqueCodeMayReachBindingReference(binding, state, read) &&
    !semanticOpaqueGlobalMayHaveChanged(read, state) &&
    !semanticSomeEffectPathCandidate(binding.memberWrites, path, matches)
  );
};

export const applySemanticBindingReferenceEffects = (
  value: JavaScriptSemanticValue,
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
  capturePoint: t.Node | undefined,
  beforeInvocation?: t.CallExpression | t.OptionalCallExpression,
): JavaScriptSemanticValue => {
  const beforeCall =
    beforeInvocation !== undefined &&
    semanticBindingPrecedesInvocation(
      binding,
      beforeInvocation,
      state.parentsByNode,
    );
  let projected = invalidateSemanticMutationPaths(
    value,
    binding.memberWrites
      .filter(({ node }) =>
        beforeCall && node !== undefined
          ? !semanticBindingEffectFollowsRead(
              binding,
              beforeInvocation!,
              node,
              state.parentsByNode,
            )
          : observesCapturedWrite(binding, capturePoint, node, state),
      )
      .map(({ path }) => path),
  );
  for (const escape of binding.escapedPaths) {
    if (projected.status !== "object" && projected.status !== "array") break;
    if (
      beforeCall &&
      (escape.node === beforeInvocation ||
        (escape.node !== undefined &&
          semanticBindingEffectFollowsRead(
            binding,
            beforeInvocation!,
            escape.node,
            state.parentsByNode,
          )))
    )
      continue;
    if (
      !observesCapturedEscape(
        binding,
        capturePoint,
        escape.node,
        state.parentsByNode,
      )
    )
      continue;
    projected = invalidateSemanticEscapedPath(projected, escape.path);
  }
  if (
    (projected.status === "object" || projected.status === "array") &&
    opaqueCodeMayReachBindingReference(binding, state, capturePoint)
  )
    projected = {
      status: "unknown",
      reason: "Direct eval may have mutated this object reference.",
    };
  return projected;
};

function* semanticOpaqueReferenceEffects(
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
): Generator<{
  readonly kind: "binding-write" | "escape";
  readonly node: t.CallExpression;
}> {
  if (semanticBindingCanBeRebound(binding))
    for (const node of semanticOpaqueBindingEffects(binding, state))
      yield { kind: "binding-write", node };
  for (const node of semanticOpaqueBindingEffects(binding, state, "reference"))
    yield { kind: "escape", node };
}

const activation = (
  scopeId: string,
  state: JavaScriptSemanticAnalysisState,
): string => {
  let scope = state.scopesById.get(scopeId);
  while (
    scope !== undefined &&
    scope.kind !== "function" &&
    scope.kind !== "program" &&
    scope.parentScopeId !== null
  )
    scope = state.scopesById.get(scope.parentScopeId);
  return scope?.scopeId ?? scopeId;
};

const strictEval = (
  site: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  for (
    let node: t.Node | undefined = site;
    node !== undefined;
    node = state.parentsByNode.get(node)
  ) {
    if (
      t.isClass(node) ||
      (t.isProgram(node) && javaScriptProgramStrictness(node) === "strict")
    )
      return true;
    const directives =
      t.isFunction(node) && t.isBlockStatement(node.body)
        ? node.body.directives
        : [];
    if (directives.some(({ value }) => value.value === "use strict"))
      return true;
  }
  return false;
};

export type SemanticAmbientRootPaths = (
  root: t.Node,
) => readonly (readonly (string | null)[])[];

const visitSemanticReferenceEffectsAtSite = (
  state: JavaScriptSemanticAnalysisState,
  ambientPaths: SemanticAmbientRootPaths,
  site: t.Node,
  referenceNode: t.Node,
  visit: (
    effect: JavaScriptSemanticReferenceEffectsAtSite["effects"][number],
    node: t.Node | undefined,
  ) => boolean,
  requestedPath?: JavaScriptSemanticPropertyPath,
  effectTiming: typeof semanticEffectTiming = semanticEffectTiming,
): Omit<JavaScriptSemanticReferenceEffectsAtSite, "effects"> => {
  const { root, path: inferredPath } = semanticReferenceRoot(referenceNode);
  const memberEffectsIndexed = state.memberMutationFactsComplete;
  if (!t.isIdentifier(root))
    return {
      bindingId: null,
      resolution: "unknown",
      memberEffectsIndexed,
    };
  const lookup = semanticBindingLookupAt(state, root, root.name);
  const binding = "binding" in lookup ? lookup.binding : undefined;
  const blocked = lookup.kind !== "binding" && lookup.kind !== "ambient";
  const resolution =
    lookup.kind === "binding" ? "resolved" : blocked ? "unknown" : "unbound";
  const path = requestedPath ?? inferredPath;
  const metadata: Omit<JavaScriptSemanticReferenceEffectsAtSite, "effects"> = {
    bindingId: binding?.bindingId ?? null,
    resolution,
    memberEffectsIndexed,
  };
  const retain = (
    kind: JavaScriptSemanticReferenceEffectsAtSite["effects"][number]["kind"],
    node: t.Node | undefined,
    effectPath?: JavaScriptSemanticPropertyPath,
  ): boolean => {
    if (effectPath !== undefined && !semanticPathsOverlap(path, effectPath))
      return true;
    return visit(
      {
        kind,
        ...(effectPath === undefined ? {} : { path: effectPath }),
        timing: effectTiming(site, node, state),
      },
      node,
    );
  };
  if (binding !== undefined) {
    for (const { kind, node } of semanticOpaqueReferenceEffects(binding, state))
      if (!retain(kind, node, kind === "escape" ? [] : undefined))
        return metadata;
    for (const node of state.bindingWrites.get(binding.bindingId) ?? [])
      if (!retain("binding-write", node)) return metadata;
    for (const effect of binding.memberWrites)
      if (!retain("member-write", effect.node, effect.path)) return metadata;
    for (const effect of binding.escapedPaths)
      if (!retain("escape", effect.node, effect.path)) return metadata;
  } else if (lookup.kind === "ambient" || lookup.kind === "uncertain-ambient") {
    for (const node of state.ambientBindingWrites.get(root.name) ?? [])
      if (!retain("ambient-write", node)) return metadata;
    const ambientRoots = ambientPaths(root);
    for (const ambientRoot of ambientRoots) {
      const selectedPath = [...ambientRoot, ...path];
      for (const [kind, effects] of [
        ["member-write", state.ambientWriteEffects],
        ["escape", state.ambientEscapeEffects],
      ] as const)
        for (const effect of effects)
          if (
            semanticPathsOverlap(selectedPath, effect.path) &&
            !retain(kind, effect.node, effect.path.slice(ambientRoot.length))
          )
            return metadata;
    }
  }
  return metadata;
};

export const semanticReferenceEffectsMayHaveChanged = (
  state: JavaScriptSemanticAnalysisState,
  ambientPaths: SemanticAmbientRootPaths,
  site: t.Node,
  referenceNode: t.Node,
  propertyPath?: JavaScriptSemanticPropertyPath,
): boolean => {
  let changed = false;
  const metadata = visitSemanticReferenceEffectsAtSite(
    state,
    ambientPaths,
    site,
    referenceNode,
    (effect) => {
      changed = effect.timing !== "after";
      return !changed;
    },
    propertyPath,
  );
  return metadata.resolution !== "resolved" || changed;
};

export const semanticReferenceChangedSinceDeclaration = (
  state: JavaScriptSemanticAnalysisState,
  ambientPaths: SemanticAmbientRootPaths,
  site: t.Node,
  referenceNode: t.Node,
  declaration: t.Node,
): boolean => {
  if (!state.memberMutationFactsComplete) return true;
  const inDeclaration = (node: t.Node | undefined): boolean => {
    for (
      let current = node;
      current !== undefined;
      current = state.parentsByNode.get(current)
    )
      if (current === declaration) return true;
    return false;
  };
  let changed = false;
  const metadata = visitSemanticReferenceEffectsAtSite(
    state,
    ambientPaths,
    site,
    referenceNode,
    (effect, node) => {
      if (inDeclaration(node)) return true;
      changed = effect.timing !== "after";
      return !changed;
    },
  );
  return metadata.resolution !== "resolved" || changed;
};

const moduleOriginBindingsCache = new WeakMap<
  JavaScriptSemanticAnalysisState,
  Map<string, readonly JavaScriptSemanticBindingState[]>
>();

const bindingsWithModuleOrigin = (
  state: JavaScriptSemanticAnalysisState,
  specifier: string,
): readonly JavaScriptSemanticBindingState[] => {
  let bySpecifier = moduleOriginBindingsCache.get(state);
  if (bySpecifier === undefined) {
    bySpecifier = new Map();
    const collected = new Map<string, JavaScriptSemanticBindingState[]>();
    for (const binding of state.bindingsById.values()) {
      for (const origin of binding.directOrigins) {
        let list = collected.get(origin.specifier);
        if (list === undefined) {
          list = [];
          collected.set(origin.specifier, list);
        }
        if (list.at(-1) !== binding) list.push(binding);
      }
    }
    for (const [key, list] of collected) bySpecifier.set(key, list);
    moduleOriginBindingsCache.set(state, bySpecifier);
  }
  return bySpecifier.get(specifier) ?? [];
};

export const requiredModuleMayHaveChangedAt = (
  state: JavaScriptSemanticAnalysisState,
  specifier: string,
  site: t.Node,
  isSafeEscape: (effect: {
    readonly node?: t.Node | undefined;
    readonly receiverEscape?: true | undefined;
  }) => boolean,
): boolean => {
  for (const effect of state.requiredModuleEffects.get(specifier) ?? []) {
    if (semanticEffectTiming(site, effect.node, state) === "after") continue;
    if (effect.kind === "write") return true;
    if (!isSafeEscape(effect)) return true;
  }
  for (const binding of bindingsWithModuleOrigin(state, specifier)) {
    for (const effect of semanticOpaqueReferenceEffects(binding, state)) {
      if (semanticEffectTiming(site, effect.node, state) !== "after")
        return true;
    }
    for (const writeNode of state.bindingWrites.get(binding.bindingId) ?? []) {
      if (semanticEffectTiming(site, writeNode, state) !== "after") return true;
    }
    for (const write of binding.memberWrites) {
      if (semanticEffectTiming(site, write.node, state) !== "after")
        return true;
    }
    for (const escape of binding.escapedPaths) {
      if (semanticEffectTiming(site, escape.node, state) === "after") continue;
      if (!isSafeEscape(escape)) return true;
    }
  }
  return (
    state.requiredModuleEffects.has(specifier) &&
    state.opaqueEffects.evalCalls.some(
      (evalCall) => semanticEffectTiming(site, evalCall, state) !== "after",
    )
  );
};

export const bindingMethodOrPrototypeMayHaveChangedAt = (
  binding: JavaScriptSemanticBindingState,
  method: string,
  site: t.Node,
  state: JavaScriptSemanticAnalysisState,
  isSafeEscape: (effect: JavaScriptSemanticMemberEffect) => boolean,
): boolean => {
  for (const effect of semanticOpaqueReferenceEffects(binding, state)) {
    if (semanticEffectTiming(site, effect.node, state) !== "after") return true;
  }
  for (const writeNode of state.bindingWrites.get(binding.bindingId) ?? []) {
    if (semanticEffectTiming(site, writeNode, state) !== "after") return true;
  }
  const watchedPaths = [[method], ["__proto__"], ["constructor"]] as const;
  for (const write of binding.memberWrites) {
    if (semanticEffectTiming(site, write.node, state) === "after") continue;
    if (watchedPaths.some((path) => semanticPathsOverlap(path, write.path)))
      return true;
  }
  for (const escape of binding.escapedPaths) {
    if (semanticEffectTiming(site, escape.node, state) === "after") continue;
    if (!watchedPaths.some((path) => semanticPathsOverlap(path, escape.path)))
      continue;
    if (!isSafeEscape(escape)) return true;
  }
  return false;
};

export const semanticReadMayObserveEffect = (
  state: JavaScriptSemanticAnalysisState,
  ambientPaths: SemanticAmbientRootPaths,
  read: t.Node,
  target: t.Node,
  path?: JavaScriptSemanticPropertyPath,
): boolean =>
  !state.memberMutationFactsComplete ||
  semanticReferenceEffectsMayHaveChanged(
    state,
    ambientPaths,
    read,
    target,
    path,
  );

export const semanticReferenceEffectsAtSite = (
  state: JavaScriptSemanticAnalysisState,
  ambientPaths: SemanticAmbientRootPaths,
  site: t.Node,
  referenceNode: t.Node,
  requestedPath?: JavaScriptSemanticPropertyPath,
  effectTiming: typeof semanticEffectTiming = semanticEffectTiming,
): JavaScriptSemanticReferenceEffectsAtSite => {
  const effects: JavaScriptSemanticReferenceEffectsAtSite["effects"][number][] =
    [];
  const metadata = visitSemanticReferenceEffectsAtSite(
    state,
    ambientPaths,
    site,
    referenceNode,
    (effect) => {
      effects.push(effect);
      return true;
    },
    requestedPath,
    effectTiming,
  );
  return { ...metadata, effects };
};

export const semanticReferenceRoot = (
  node: t.Node,
): { readonly root: t.Node; readonly path: JavaScriptSemanticPropertyPath } => {
  const path: (string | number | null)[] = [];
  let current = unwrapJavaScriptExpression(node).node;
  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    const key = semanticStaticPropertyKey(current.property, current.computed);
    path.push(key ?? null);
    current = unwrapJavaScriptExpression(current.object).node;
  }
  return { root: current, path: path.reverse() };
};

const semanticPathsOverlap = (
  left: JavaScriptSemanticPropertyPath,
  right: JavaScriptSemanticPropertyPath,
): boolean => {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const leftKey = left[index];
    const rightKey = right[index];
    if (leftKey === undefined || rightKey === undefined) return true;
    const leftMatchesRight =
      typeof rightKey === "string" || typeof rightKey === "number"
        ? semanticPropertyPathKeyMatches(leftKey, String(rightKey))
        : true;
    const rightMatchesLeft =
      typeof leftKey === "string" || typeof leftKey === "number"
        ? semanticPropertyPathKeyMatches(rightKey, String(leftKey))
        : true;
    if (!leftMatchesRight && !rightMatchesLeft) return false;
  }
  return true;
};
