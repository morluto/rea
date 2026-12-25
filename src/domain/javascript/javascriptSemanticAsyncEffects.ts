import * as t from "@babel/types";
import { knownCoverage } from "../coverageAccumulator.js";

import type {
  JavaScriptSemanticCallable,
  JavaScriptSemanticProjectedResultBinding,
  JavaScriptSemanticEventOperation,
  JavaScriptSemanticTimerOperation,
} from "./javascriptSemanticIr.js";
import { createSemanticThisReceiverKey } from "./javascriptSemanticThisReceivers.js";
import {
  semanticStaticPropertyName,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  resolveSemanticBindingState,
  semanticBindingLookupAt,
  semanticResolutionBlocked,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";
import {
  commonJsWrapperBindingDeclaration,
  semanticBindingAtRead,
} from "./javascriptSemanticMutationInitializers.js";
import {
  isIntrinsicGlobalReference,
  isUnmodifiedGlobalReference,
} from "./javascriptSemanticGlobalReference.js";
import {
  ambientPathMayHaveChanged,
  bindingMethodMayHaveChanged,
  bindingObjectEscapedOutside,
  opaqueCodeMayChangeGlobalRead,
  opaqueCodeMayRebindBinding,
  requiredModuleSurfaceTouched,
  semanticOpaqueGlobalMayHaveChanged,
} from "./javascriptSemanticEffectLog.js";
import {
  createGlobalReferenceReader,
  mappedCommonJsArgumentsMayChangeParameterAt,
} from "./javascriptSemanticAmbientWrites.js";
import { semanticGlobalCodeSites } from "./javascriptSemanticEffectRecord.js";
import { javaScriptRuntimeContext } from "./javascriptSourceParser.js";
import { range } from "./javascriptStaticAnalysisHelpers.js";
import {
  builtinDataEffectCallablePath,
  builtinDataEffectIdentity,
  dataEffectArgumentBindingId,
  dataEffectLiteralString,
  dataEffectMemberCallee,
  assignedSemanticResultBindings,
  scalarAssignedResultBinding,
  semanticProjectedBindingFacts,
  createDataEffectTraversalContext,
  traverseDataEffects,
} from "./javascriptSemanticDataEffectHelpers.js";

const EVENT_REGISTER_METHODS = [
  "on",
  "once",
  "addListener",
  "prependListener",
  "prependOnceListener",
] as const;
const EVENT_REMOVE_METHODS = [
  "off",
  "removeListener",
  "removeAllListeners",
] as const;
const EVENT_LISTENER_METHODS: readonly JavaScriptSemanticEventOperation["method"][] =
  [...EVENT_REGISTER_METHODS, "off", "removeListener"];
const EVENT_METHODS = [
  ...EVENT_REGISTER_METHODS,
  ...EVENT_REMOVE_METHODS,
  "emit",
] as const;
const TIMER_SCHEDULE_METHODS = [
  "setTimeout",
  "setInterval",
  "setImmediate",
] as const;
const TIMER_CANCEL_METHODS = [
  "clearTimeout",
  "clearInterval",
  "clearImmediate",
] as const;

const timerHandleFamily = (
  method: JavaScriptSemanticTimerOperation["method"],
): "timeout" | "immediate" =>
  method === "setImmediate" || method === "clearImmediate"
    ? "immediate"
    : "timeout";

interface AsyncEffectAnalysis {
  readonly eventOperations: readonly JavaScriptSemanticEventOperation[];
  readonly timerOperations: readonly JavaScriptSemanticTimerOperation[];
}

interface TimerCandidate {
  readonly builtinAuthority?: "candidate";
  readonly node: t.CallExpression | t.OptionalCallExpression;
  readonly method: JavaScriptSemanticTimerOperation["method"];
  readonly kind: JavaScriptSemanticTimerOperation["kind"];
  readonly ownerCallableId: string | null;
  readonly handleBindingId: string | null;
  readonly projectedResultBindings: readonly JavaScriptSemanticProjectedResultBinding[];
  readonly handleRead: {
    readonly origins: readonly t.Node[];
    readonly complete: boolean;
  } | null;
}

interface TimerCollectionInput {
  readonly node: t.CallExpression | t.OptionalCallExpression;
  readonly ownerCallableId: string | null;
  readonly state: JavaScriptSemanticAnalysisState;
  readonly output: TimerCandidate[];
  readonly delayConstructors: ReadonlyMap<
    string,
    ReturnType<typeof createGlobalReferenceReader>
  >;
  readonly ancestors: readonly t.Node[];
}

export const collectJavaScriptSemanticAsyncEffects = (
  program: t.Program,
  state: JavaScriptSemanticAnalysisState,
  callables: readonly JavaScriptSemanticCallable[],
): AsyncEffectAnalysis => {
  const events: JavaScriptSemanticEventOperation[] = [];
  const timers: TimerCandidate[] = [];
  const delayConstructors = new Map([
    ["Symbol", createGlobalReferenceReader(state, ["Symbol"])],
    ["BigInt", createGlobalReferenceReader(state, ["BigInt"])],
  ]);
  const context = createDataEffectTraversalContext(state, callables);
  const thisReceiverKey = createSemanticThisReceiverKey(state);
  traverseDataEffects(program, context, (node) => {
    if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
      const ownerCallableId = context.callableStack.at(-1) ?? null;
      collectEvent(node, ownerCallableId, state, events, thisReceiverKey);
      collectTimer({
        node,
        ownerCallableId,
        state,
        output: timers,
        delayConstructors,
        ancestors: context.ancestors,
      });
    }
  });
  return {
    eventOperations: events,
    timerOperations: resolveTimers(timers),
  };
};

const isNonCallableExpression = (value: t.Node): boolean =>
  t.isUnaryExpression(value) ||
  t.isStringLiteral(value) ||
  t.isNumericLiteral(value) ||
  t.isBigIntLiteral(value) ||
  t.isBooleanLiteral(value) ||
  t.isNullLiteral(value) ||
  t.isTemplateLiteral(value) ||
  t.isRegExpLiteral(value) ||
  t.isArrayExpression(value) ||
  t.isObjectExpression(value);

export const rejectsSemanticEventListener = (
  listener: t.Node | undefined,
): boolean =>
  listener === undefined ||
  (!t.isSpreadElement(listener) &&
    isNonCallableExpression(unwrapJavaScriptExpression(listener).node));

const NODE_EMITTER_FACTORIES = ["spawn", "exec", "execFile", "fork"] as const;

const nodeEventEmitterConstruction = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): t.Node | null => {
  const value = unwrapJavaScriptExpression(node).node;
  if (t.isCallExpression(value)) {
    const factory = builtinDataEffectCallablePath(value.callee, state, [
      "child_process",
      "node:child_process",
    ]);
    return factory !== null &&
      factory.length === 1 &&
      NODE_EMITTER_FACTORIES.some((name) => name === factory[0])
      ? value
      : null;
  }
  if (!t.isNewExpression(value)) return null;
  const path = builtinDataEffectCallablePath(value.callee, state, [
    "events",
    "node:events",
  ]);
  if (path === null) return null;
  if (path.length === 0) return value;
  if (path.length !== 1) return null;
  const selected = path[0];
  return selected === "EventEmitter" || selected === "default" ? value : null;
};

const nodeEventEmitterClassEscaped = (
  construction: t.NewExpression,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const { callee } = construction;
  if (!t.isIdentifier(callee)) return false;
  const binding = resolveSemanticBindingState(state, callee, callee.name);
  return (
    binding !== undefined && bindingObjectEscapedOutside(binding, construction)
  );
};

const provenNativeEventEmitterReceiver = (
  receiver: t.Expression | t.Super,
  method: string,
  call: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (semanticGlobalCodeSites(state).length > 0) return false;
  if (!t.isIdentifier(receiver)) return false;
  const binding = resolveSemanticBindingState(state, receiver, receiver.name);
  if (binding === undefined) return false;
  const initializer = semanticStableInitializer(binding, state);
  if (initializer === undefined || initializer.projection.length !== 0)
    return false;
  const construction = nodeEventEmitterConstruction(initializer.node, state);
  if (construction === null) return false;
  if (
    ambientPathMayHaveChanged(
      state,
      ["global", "Function", "prototype", "call"],
      "contents",
    )
  )
    return false;
  if (
    t.isNewExpression(construction) &&
    nodeEventEmitterClassEscaped(construction, state)
  )
    return false;
  if (
    requiredModuleSurfaceTouched(state, "events", [
      "EventEmitter",
      "default",
      "init",
    ])
  )
    return false;
  if (
    t.isCallExpression(construction) &&
    requiredModuleSurfaceTouched(state, "child_process", ["ChildProcess"])
  )
    return false;
  return !bindingMethodMayHaveChanged(binding, method, call, state, {
    fresh: true,
    inherited: true,
    definingPrototypeDepth: undefined,
    isolatedNativeCloses: false,
    targets: () => true,
  });
};

const collectEvent = (
  node: t.CallExpression | t.OptionalCallExpression,
  ownerCallableId: string | null,
  state: JavaScriptSemanticAnalysisState,
  output: JavaScriptSemanticEventOperation[],
  thisReceiverKey: (node: t.ThisExpression) => string,
): void => {
  const member = dataEffectMemberCallee(node);
  if (member === null) return;
  const method = EVENT_METHODS.find(
    (candidate) =>
      candidate ===
      semanticStaticPropertyName(member.property, member.computed),
  );
  if (method === undefined) return;
  const kind = eventKind(method);
  const eventArgument = node.arguments[0];
  const listenerMethod = EVENT_LISTENER_METHODS.includes(method);
  const listenerArgument = listenerMethod ? node.arguments[1] : undefined;
  if (
    listenerMethod &&
    listenerArgument === undefined &&
    !node.arguments.some((argument) => t.isSpreadElement(argument)) &&
    provenNativeEventEmitterReceiver(member.object, method, node, state)
  )
    return;
  if (
    EVENT_LISTENER_METHODS.includes(method) &&
    !t.isSpreadElement(eventArgument) &&
    listenerArgument !== undefined &&
    rejectsSemanticEventListener(listenerArgument)
  )
    return;
  const emitter = emitterIdentity(member.object, state, thisReceiverKey);
  const eventName = dataEffectLiteralString(eventArgument);
  output.push({
    eventId: `event:${kind}:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
    kind,
    method,
    location: range(node),
    ownerCallableId,
    emitterKey: emitter.key,
    emitterBindingId: emitter.bindingId,
    eventName,
    listenerBindingId: dataEffectArgumentBindingId(listenerArgument, state),
    listenerLocation: t.isNode(listenerArgument)
      ? range(listenerArgument)
      : null,
    resolution:
      eventName === null
        ? "unresolved"
        : knownCoverage(emitter.complete, "emitter binding resolution partial"),
  });
};

const eventKind = (
  method: JavaScriptSemanticEventOperation["method"],
): JavaScriptSemanticEventOperation["kind"] => {
  if (EVENT_REGISTER_METHODS.some((candidate) => candidate === method))
    return "register";
  if (EVENT_REMOVE_METHODS.some((candidate) => candidate === method))
    return "remove";
  return "dispatch";
};

const emitterIdentity = (
  node: t.Expression | t.Super,
  state: JavaScriptSemanticAnalysisState,
  thisReceiverKey: (node: t.ThisExpression) => string,
): {
  readonly key: string;
  readonly bindingId: string | null;
  readonly complete: boolean;
} => {
  if (t.isIdentifier(node)) {
    const binding = resolveSemanticBindingState(state, node, node.name);
    if (binding !== undefined) {
      const read = semanticBindingAtRead(binding, node, state);
      const origins = [
        ...read.binding.initializers,
        ...read.binding.referenceInitializers,
      ];
      const replaced = binding.definitions.some(
        ({ kind }) => kind === "assignment",
      );
      const origin = origins.length === 1 ? origins[0] : undefined;
      const complete =
        !replaced ||
        (read.status === "ordered" &&
          read.hasDefiniteInitializer &&
          origin !== undefined);
      return {
        key: !replaced
          ? `binding:${binding.bindingId}`
          : complete
            ? `binding:${binding.bindingId}:origin:${origin?.node.start ?? -1}:${origin?.node.end ?? -1}`
            : `expression:${node.start ?? -1}:${node.end ?? -1}`,
        bindingId: binding.bindingId,
        complete,
      };
    }
    return {
      key: `global:${node.name}`,
      bindingId: null,
      complete: !semanticResolutionBlocked(state, node, node.name),
    };
  }
  if (t.isThisExpression(node)) {
    return {
      key: thisReceiverKey(node),
      bindingId: null,
      complete: false,
    };
  }
  return {
    key: `expression:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
    bindingId: null,
    complete: false,
  };
};

const nodeBuiltinTimerMethod = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticTimerOperation["method"] | null => {
  const identity = builtinDataEffectIdentity(callee, state, [
    "timers",
    "node:timers",
  ]);
  return admittedTimerMethod(
    identity?.path.length === 1 ? (identity.path[0] ?? "") : "",
  );
};

const schedulesWithNonFunctionCallback = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
    return false;
  const argument = node.arguments[0];
  if (argument === undefined) return true;
  if (t.isSpreadElement(argument)) return false;
  let value = unwrapJavaScriptExpression(argument).node;
  const seen = new Set<string>();
  for (;;) {
    if (isNonCallableExpression(value)) return true;
    if (
      t.isIdentifier(value) &&
      ["undefined", "NaN", "Infinity"].includes(value.name) &&
      isIntrinsicGlobalReference(value, state, value.name)
    )
      return true;
    if (!t.isIdentifier(value)) return false;
    const lookup = semanticBindingLookupAt(
      state,
      value,
      value.name,
      "lexical-read",
    );
    if (lookup.kind !== "binding") return false;
    const { binding } = lookup;
    if (
      seen.has(binding.bindingId) ||
      opaqueCodeMayRebindBinding(binding, state, value)
    )
      return false;
    seen.add(binding.bindingId);
    const initializer = semanticStableInitializer(binding, state);
    if (initializer === undefined || initializer.projection.length !== 0)
      return false;
    if (
      state.scopesById.get(binding.scopeId)?.kind === "program" &&
      javaScriptRuntimeContext(state.program) === "unknown" &&
      (binding.declarationKinds.has("var") ||
        (!binding.declarationKinds.has("const") &&
          semanticOpaqueGlobalMayHaveChanged(value, state)))
    )
      return false;
    if (
      commonJsWrapperBindingDeclaration(value, value.name, state) !==
        undefined &&
      mappedCommonJsArgumentsMayChangeParameterAt(state, value, value.name)
    )
      return false;
    const read = semanticBindingAtRead(binding, value, state);
    if (
      !read.hasDefiniteInitializer ||
      read.binding.initializers[0] !== initializer ||
      read.binding.referenceInitializers.length !== 0
    )
      return false;
    value = unwrapJavaScriptExpression(initializer.node).node;
  }
};

const schedulesWithInvalidDelay = (
  node: t.CallExpression | t.OptionalCallExpression,
  state: JavaScriptSemanticAnalysisState,
  delayConstructors: TimerCollectionInput["delayConstructors"],
): boolean => {
  if (
    node.arguments.slice(0, 2).some((argument) => t.isSpreadElement(argument))
  )
    return false;
  const argument = node.arguments[1];
  if (argument === undefined) return false;
  const value = unwrapJavaScriptExpression(argument).node;
  if (t.isBigIntLiteral(value)) return true;
  if (
    t.isUnaryExpression(value) &&
    ["+", "-", "~"].includes(value.operator) &&
    t.isBigIntLiteral(unwrapJavaScriptExpression(value.argument).node)
  )
    return true;
  return (
    t.isCallExpression(value) &&
    t.isIdentifier(value.callee) &&
    delayConstructors.get(value.callee.name)?.(value.callee).status ===
      "unmodified" &&
    !opaqueCodeMayChangeGlobalRead(value.callee, state, value.callee.name)
  );
};

const collectTimer = (input: TimerCollectionInput): void => {
  const { node, ownerCallableId, state, output, ancestors } = input;
  const identity = timerMethod(node.callee, state);
  if (identity === null) return;
  const { method, builtinAuthority } = identity;
  if (
    TIMER_SCHEDULE_METHODS.some((candidate) => candidate === method) &&
    nodeBuiltinTimerMethod(node.callee, state) !== null &&
    (schedulesWithNonFunctionCallback(node, state) ||
      ((method === "setTimeout" || method === "setInterval") &&
        schedulesWithInvalidDelay(node, state, input.delayConstructors)))
  )
    return;
  const kind = TIMER_SCHEDULE_METHODS.some((candidate) => candidate === method)
    ? "schedule"
    : "cancel";
  const projectedResultBindings = assignedSemanticResultBindings(
    node,
    ancestors,
    state,
  );
  const handle =
    kind === "cancel" && t.isIdentifier(node.arguments[0])
      ? resolveSemanticBindingState(
          state,
          node.arguments[0],
          node.arguments[0].name,
        )
      : undefined;
  const handleRead =
    handle === undefined || !t.isIdentifier(node.arguments[0])
      ? null
      : (() => {
          const snapshot = semanticBindingAtRead(
            handle,
            node.arguments[0],
            state,
          );
          const stableClosureCapture =
            !handle.mutable &&
            handle.initializers.length === 1 &&
            handle.referenceInitializers.length === 0;
          const origins = [
            ...snapshot.binding.initializers,
            ...snapshot.binding.referenceInitializers,
          ];
          return {
            origins: origins.map(({ node: origin }) => origin),
            complete: snapshot.status === "ordered" || stableClosureCapture,
          };
        })();
  output.push({
    node,
    method,
    ...(builtinAuthority === undefined ? {} : { builtinAuthority }),
    kind,
    ownerCallableId,
    handleBindingId:
      kind === "schedule"
        ? scalarAssignedResultBinding(projectedResultBindings)
        : dataEffectArgumentBindingId(node.arguments[0], state),
    projectedResultBindings:
      kind === "schedule"
        ? semanticProjectedBindingFacts(
            projectedResultBindings.filter(
              ({ projectionPath }) => projectionPath.length > 0,
            ),
          )
        : [],
    handleRead,
  });
};

const resolveTimers = (
  candidates: readonly TimerCandidate[],
): JavaScriptSemanticTimerOperation[] => {
  const schedules = new Map<t.Node, TimerCandidate>(
    candidates
      .filter(({ kind }) => kind === "schedule")
      .map((candidate) => [candidate.node, candidate] as const),
  );
  return candidates.map((candidate) => {
    const linked =
      candidate.handleRead?.origins.flatMap((origin) => {
        const schedule = schedules.get(origin);
        if (
          schedule === undefined ||
          timerHandleFamily(schedule.method) !==
            timerHandleFamily(candidate.method)
        )
          return [];
        return [schedule];
      }) ?? [];
    const incompleteOrigins =
      candidate.handleRead !== null &&
      candidate.handleRead.origins.length !== linked.length;
    return {
      ...(candidate.builtinAuthority === "candidate" ||
      linked.some((item) => item.builtinAuthority === "candidate")
        ? { builtinAuthority: "candidate" as const }
        : {}),
      timerId: timerId(candidate),
      kind: candidate.kind,
      method: candidate.method,
      location: range(candidate.node),
      ownerCallableId: candidate.ownerCallableId,
      handleBindingId: candidate.handleBindingId,
      projectedResultBindings: candidate.projectedResultBindings,
      linkedTimerId:
        linked.length === 1 && linked[0] !== undefined
          ? timerId(linked[0])
          : null,
      delayMilliseconds: timerDelay(candidate),
      resolution:
        candidate.kind === "schedule"
          ? knownCoverage(true)
          : linked.length === 0
            ? "unresolved"
            : knownCoverage(
                linked.length === 1 &&
                  Boolean(candidate.handleRead?.complete) &&
                  !incompleteOrigins &&
                  !linked[0]?.projectedResultBindings.some(
                    ({ bindingId }) => bindingId === candidate.handleBindingId,
                  ),
                "timer handle cancellation resolution partial",
              ),
    };
  });
};

const timerMethod = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
): {
  readonly method: JavaScriptSemanticTimerOperation["method"];
  readonly builtinAuthority?: "candidate";
} | null => {
  if (t.isIdentifier(callee)) {
    const binding = resolveSemanticBindingState(state, callee, callee.name);
    if (binding === undefined) {
      const method = admittedTimerMethod(callee.name);
      if (method === null) return null;
      return semanticResolutionBlocked(state, callee, callee.name) ||
        !isUnmodifiedGlobalReference(callee, state, callee.name)
        ? null
        : { method };
    }
  }
  const identity = builtinDataEffectIdentity(callee, state, [
    "timers",
    "node:timers",
  ]);
  const method = admittedTimerMethod(
    identity?.path.length === 1 ? (identity.path[0] ?? "") : "",
  );
  return method === null
    ? null
    : {
        method,
        ...(identity?.builtinAuthority === undefined
          ? {}
          : { builtinAuthority: identity.builtinAuthority }),
      };
};
const admittedTimerMethod = (
  value: string,
): JavaScriptSemanticTimerOperation["method"] | null =>
  [...TIMER_SCHEDULE_METHODS, ...TIMER_CANCEL_METHODS].find(
    (candidate) => candidate === value,
  ) ?? null;

const timerDelay = (candidate: TimerCandidate): number | null => {
  if (candidate.kind !== "schedule" || candidate.method === "setImmediate")
    return null;
  const delay = candidate.node.arguments[1];
  return t.isNumericLiteral(delay) && Number.isFinite(delay.value)
    ? delay.value
    : null;
};

const timerId = (candidate: TimerCandidate): string =>
  `timer:${candidate.kind}:${String(candidate.node.start ?? -1)}:${String(candidate.node.end ?? -1)}`;
