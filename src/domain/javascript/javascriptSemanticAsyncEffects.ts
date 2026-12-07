import * as t from "@babel/types";
import { knownCoverage } from "../coverageAccumulator.js";

import type {
  JavaScriptSemanticCallable,
  JavaScriptSemanticProjectedResultBinding,
  JavaScriptSemanticEventOperation,
  JavaScriptSemanticTimerOperation,
} from "./javascriptSemanticIr.js";
import { createSemanticCallableIdStack } from "./javascriptSemanticCallableStack.js";
import { createSemanticThisReceiverKey } from "./javascriptSemanticThisReceivers.js";
import {
  readExactJavaScriptLiteral,
  semanticStaticPropertyName,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  resolveSemanticBindingState,
  semanticResolutionBlocked,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";
import { traverseJavaScriptValueAst } from "./javascriptSemanticTraversal.js";
import {
  isIntrinsicGlobalReference,
  isUnmodifiedGlobalReference,
} from "./javascriptSemanticGlobalReference.js";
import {
  ambientPathMayHaveChanged,
  bindingMethodMayHaveChanged,
  bindingObjectEscapedOutside,
  opaqueCodeMayChangeGlobalRead,
  requiredModuleSurfaceTouched,
} from "./javascriptSemanticEffectLog.js";
import { createGlobalReferenceReader } from "./javascriptSemanticAmbientWrites.js";
import { semanticGlobalCodeSites } from "./javascriptSemanticEffectRecord.js";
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
/**
 * Methods whose argument position 1 names a listener. `removeAllListeners`
 * takes only an optional event name, and `emit` passes its remaining
 * arguments as data to listeners that already exist.
 */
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

/**
 * Node keeps two timer handle families. `clearTimeout` and `clearInterval` are
 * aliases that act only on a `Timeout` from `setTimeout` or `setInterval`, and
 * `clearImmediate` acts only on an `Immediate` from `setImmediate`. Clearing
 * within a family always cancels. Clearing across the families is
 * runtime-dependent: `setImmediate` then `clearTimeout`/`clearInterval` never
 * cancels, but `setTimeout` then `clearImmediate` reports as cancelled on some
 * supported Node versions and fires on others. The analysis therefore treats a
 * cross-family clear as unresolved rather than as proof that the timer kept
 * running.
 */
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

/** Recover explicit EventEmitter and Node timer candidates from inert syntax. */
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
  const callableIds = new Set(callables.map(({ callableId }) => callableId));
  const callableStack = createSemanticCallableIdStack(callableIds);
  const thisReceiverKey = createSemanticThisReceiverKey(state);
  const ancestors: t.Node[] = [];
  traverseJavaScriptValueAst(program, state.erasedSyntaxNodes, {
    enter: (node, parent) => {
      callableStack.enter(node, parent);
      if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
        const ownerCallableId = callableStack.callables.at(-1) ?? null;
        collectEvent(node, ownerCallableId, state, events, thisReceiverKey);
        collectTimer({
          node,
          ownerCallableId,
          state,
          output: timers,
          delayConstructors,
          ancestors,
        });
      }
      ancestors.push(node);
    },
    exit: (node) => {
      ancestors.pop();
      callableStack.exit(node);
    },
  });
  return {
    eventOperations: events,
    timerOperations: resolveTimers(timers),
  };
};

/**
 * A listener must be a function, and Node throws `ERR_INVALID_ARG_TYPE` before
 * anything is registered or removed when it is not. An exactly readable literal
 * that cannot be a function is therefore not an event operation, while an
 * identifier, a call result or a spread may still supply one and keeps its
 * operation.
 *
 * A class expression passes Node's own `typeof` check, so it is kept.
 */
export const rejectsSemanticEventListener = (
  listener: t.Node | undefined,
): boolean => {
  if (listener === undefined) return true;
  if (t.isSpreadElement(listener)) return false;
  const value = unwrapJavaScriptExpression(listener).node;
  if (t.isFunctionExpression(value) || t.isArrowFunctionExpression(value))
    return false;
  if (t.isClassExpression(value)) return false;
  // A numeric literal is always a number, including the non-finite value Babel
  // stores for `1e999`, which the exact-value reader refuses to price.
  if (t.isNumericLiteral(value)) return true;
  // Every unary operator yields a primitive, and a primitive is never callable.
  return (
    t.isUnaryExpression(value) ||
    readExactJavaScriptLiteral(value).found ||
    t.isTemplateLiteral(value) ||
    t.isBigIntLiteral(value) ||
    t.isRegExpLiteral(value) ||
    t.isArrayExpression(value) ||
    t.isObjectExpression(value)
  );
};

/** Node builtin calls whose result is an `EventEmitter`. */
const NODE_EMITTER_FACTORIES = ["spawn", "exec", "execFile", "fork"] as const;

/**
 * The construction whose class resolves to Node's `EventEmitter`, or `null`
 * when the initializer is something else. A default import and the
 * `EventEmitter` member both name that class; only a proven host loader
 * establishes the builtin identity, because a bundled or shimmed `events`
 * module is not bound by Node's `checkListener`.
 */
const nodeEventEmitterConstruction = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): t.Node | null => {
  const value = unwrapJavaScriptExpression(node).node;
  // Node's own factories return a `ChildProcess`, which inherits the listener
  // methods and their `checkListener` contract. The analyzer already proves
  // these calls, so the receiver does not have to be a constructor call.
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

/**
 * Whether the class reference a construction uses was handed to another call,
 * which may replace a member of it before this receiver exists. Building the
 * receiver is not such an escape.
 */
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

/**
 * Whether the receiver is a value this module constructs from Node's
 * `EventEmitter` and still calls the native listener method. Only that class
 * validates the listener argument with `checkListener`; other EventEmitter-style
 * APIs define one-argument forms, such as Socket.IO's `socket.off("x")`, which
 * removes every listener for the event. Any receiver whose selected method may
 * have been replaced keeps its operation as an unresolved candidate.
 */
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
  // Node allocates through `EventEmitter.init.call(this, opts)`. The inherited
  // call slot is shared by every function, so replacing it changes the
  // allocation even when no `events` binding was written or exposed.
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
  // The events module is shared by every receiver built from it, so a write to
  // any of its members, or an escape of its prototype object, replaces what the
  // method call selects.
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
  // Passing the instance to another call lets that call replace the method
  // first. Writing the selected method or replacing the receiver's own prototype
  // selects a different contract the same way. A call that runs after this one
  // cannot change whether it threw.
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
  // A listener method called without a listener argument passes `undefined` to
  // Node's `checkListener`, which throws before it registers or removes
  // anything. Only a spread argument can still reach that position, and only a
  // receiver proven to be Node's `EventEmitter` is held to that contract.
  if (
    listenerMethod &&
    listenerArgument === undefined &&
    !node.arguments.some((argument) => t.isSpreadElement(argument)) &&
    provenNativeEventEmitterReceiver(member.object, method, node, state)
  )
    return;
  // A leading spread shifts the runtime argument positions, so argument 1 is not
  // provably the listener: `e.on(...["x", fn], 1)` registers `fn` and ignores the
  // trailing `1`.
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
    // Lexical receiver ownership does not establish one runtime instance.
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

/**
 * A timer associated with the Node `timers` module, either proven or
 * conditional, rather than a bare global. Browser and Electron renderer sources
 * reach this analysis without a Node/browser distinction, and there `setTimeout("refresh()", 0)` is a real
 * timer: the string is evaluated by the host. Node's callback rule therefore
 * applies when interpreting the call as `node:timers`, where that form
 * cannot create a Node timer even if the module identity is conditional.
 */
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

/**
 * A schedule imported from Node's `timers` module requires a function in
 * argument 0. Node validates it before creating a handle, so a provable literal
 * that is not a function throws ERR_INVALID_ARG_TYPE synchronously and no timer
 * exists. Only literals the analyzer can read exactly are decided; an identifier
 * or call may still be a function at runtime.
 */
const schedulesWithNonFunctionCallback = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
    return false;
  const argument = node.arguments[0];
  // No argument at all cannot be a function. A spread may still expand to one.
  if (argument === undefined) return true;
  if (t.isSpreadElement(argument)) return false;
  const value = unwrapJavaScriptExpression(argument).node;
  if (t.isFunctionExpression(value) || t.isArrowFunctionExpression(value))
    return false;
  if (
    t.isStringLiteral(value) ||
    t.isNumericLiteral(value) ||
    t.isBigIntLiteral(value) ||
    t.isBooleanLiteral(value) ||
    t.isNullLiteral(value) ||
    t.isTemplateLiteral(value) ||
    t.isArrayExpression(value) ||
    t.isObjectExpression(value)
  )
    return true;
  // `undefined`, `NaN` and `Infinity` are unmodified globals, and none is a
  // function. A shadowed binding may still hold one, so only the global counts.
  if (
    t.isIdentifier(value) &&
    ["undefined", "NaN", "Infinity"].includes(value.name) &&
    isIntrinsicGlobalReference(value, state, value.name)
  )
    return true;
  // A class passes Node's own typeof check; invoking it is a separate failure,
  // so the schedule itself still happens. Every other unary operator (including
  // `void`, `!`, `~`, `typeof` and `delete`) yields a primitive, never a
  // function.
  return t.isUnaryExpression(value);
};

// Node converts timeout and interval delays to numbers before creating a handle.
// BigInt and Symbol values throw there. A spread can shift the delay slot, and
// shadowed or replaced constructors cannot establish the argument's type.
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
          // A const handle has the same value inside a later closure even
          // when the source positions belong to different function bodies.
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
    // Unordered reads retain possible initializers as candidate edges. Only an
    // ordered or immutable read can establish one complete cancellation link.
    const linked =
      candidate.handleRead?.origins.flatMap((origin) => {
        const schedule = schedules.get(origin);
        // A handle always clears its own family. Clearing across families is
        // runtime-dependent, so it establishes no link in either direction.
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
  // An overflowing literal such as 1e999 parses to Infinity, which JSON
  // Evidence cannot carry; keep that delay unknown like any other.
  return t.isNumericLiteral(delay) && Number.isFinite(delay.value)
    ? delay.value
    : null;
};

const timerId = (candidate: TimerCandidate): string =>
  `timer:${candidate.kind}:${String(candidate.node.start ?? -1)}:${String(candidate.node.end ?? -1)}`;
