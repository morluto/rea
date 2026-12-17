import * as t from "@babel/types";
import { knownCoverage } from "../coverageAccumulator.js";

import type {
  JavaScriptSemanticCallable,
  JavaScriptSemanticProjectedResultBinding,
  JavaScriptSemanticChildProcessInteraction,
  JavaScriptSemanticChildProcessSpawn,
} from "./javascriptSemanticIr.js";
import { createSemanticCallableIdStack } from "./javascriptSemanticCallableStack.js";
import { rejectsSemanticEventListener } from "./javascriptSemanticAsyncEffects.js";
import {
  createSemanticExpressionShapeResolver,
  optionsAfterOptionalArgv,
  type JavaScriptExpressionShapeResolver,
} from "./javascriptSemanticExpressionShapes.js";
import {
  readExactJavaScriptLiteral,
  semanticStaticPropertyName,
  staticJavaScriptTruthiness,
  staticObjectCopyPropertyReader,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";
import {
  isUnshadowedGlobal,
  semanticBindingAtRead,
} from "./javascriptSemanticMutationInitializers.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { traverseJavaScriptValueAst } from "./javascriptSemanticTraversal.js";
import { range } from "./javascriptStaticAnalysisHelpers.js";
import {
  builtinDataEffectIdentity,
  dataEffectLiteralString,
  dataEffectMemberCallee,
  assignedSemanticResultBindings,
  scalarAssignedResultBinding,
  semanticProjectedBindingFacts,
  createDataEffectTraversalContext,
  traverseDataEffects,
} from "./javascriptSemanticDataEffectHelpers.js";

const CHILD_PROCESS_METHODS = ["spawn", "exec", "execFile", "fork"] as const;
const CHILD_LISTENER_METHODS = ["on", "once", "addListener"] as const;

interface ChildProcessAnalysis {
  readonly childProcessSpawns: readonly JavaScriptSemanticChildProcessSpawn[];
  readonly childProcessInteractions: readonly JavaScriptSemanticChildProcessInteraction[];
}

interface ChildSpawnArguments {
  readonly options: t.Node | undefined;
  readonly argvCount: number | null;
  readonly readOption: ReturnType<typeof staticObjectCopyPropertyReader>;
}

type ChildSpawnContext = JavaScriptExpressionShapeResolver & {
  readonly arguments: WeakMap<SpawnCandidate, ChildSpawnArguments>;
};

interface SpawnCandidate {
  readonly builtinAuthority?: "candidate";
  readonly node: t.CallExpression | t.OptionalCallExpression;
  readonly method: JavaScriptSemanticChildProcessSpawn["method"];
  readonly ownerCallableId: string | null;
  readonly resultBindingId: string | null;
  readonly projectedResultBindings: readonly JavaScriptSemanticProjectedResultBinding[];
}

interface ChildInteractionContext {
  readonly state: JavaScriptSemanticAnalysisState;
  readonly spawnByNode: WeakMap<t.Node, SpawnCandidate>;
  readonly spawnsByBinding: ReadonlyMap<string, readonly SpawnCandidate[]>;
}

export const collectJavaScriptSemanticChildProcesses = (
  program: t.Program,
  state: JavaScriptSemanticAnalysisState,
  callables: readonly JavaScriptSemanticCallable[],
): ChildProcessAnalysis => {
  const context: ChildSpawnContext = {
    ...createSemanticExpressionShapeResolver(state),
    arguments: new WeakMap(),
  };
  const candidates = collectSpawns(program, state, callables).filter(
    (candidate) =>
      !rejectsCommand(candidate, context) &&
      !forkRejectsStdioArray(candidate, context) &&
      !rejectsStdioLiteral(candidate, context) &&
      !rejectsProcessOptionLiteral(candidate, context) &&
      !rejectsValidatedOption(candidate, context, state) &&
      !rejectsOptionsShape(candidate, context, state) &&
      !rejectsCallback(candidate, context),
  );
  const childProcessSpawns = candidates.map((candidate) =>
    immutableSpawn(candidate, context, state),
  );
  return {
    childProcessSpawns,
    childProcessInteractions: collectInteractions(
      program,
      state,
      callables,
      candidates,
    ),
  };
};

const collectSpawns = (
  program: t.Program,
  state: JavaScriptSemanticAnalysisState,
  callables: readonly JavaScriptSemanticCallable[],
): SpawnCandidate[] => {
  const output: SpawnCandidate[] = [];
  const context = createDataEffectTraversalContext(state, callables);
  traverseDataEffects(program, context, (node) => {
    if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
      const identity = childProcessMethod(node.callee, state);
      if (identity !== null) {
        const { method, builtinAuthority } = identity;
        const projectedResultBindings = assignedSemanticResultBindings(
          node,
          context.ancestors,
          state,
        );
        output.push({
          node,
          method,
          ...(builtinAuthority === undefined ? {} : { builtinAuthority }),
          ownerCallableId: context.callableStack.at(-1) ?? null,
          resultBindingId: scalarAssignedResultBinding(projectedResultBindings),
          projectedResultBindings: semanticProjectedBindingFacts(
            projectedResultBindings.filter(
              ({ projectionPath }) => projectionPath.length > 0,
            ),
          ),
        });
      }
    }
  });
  return output;
};

const immutableSpawn = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticChildProcessSpawn => {
  const args = spawnArguments(candidate, context);
  const command = dataEffectLiteralString(candidate.node.arguments[0]);
  return {
    ...(candidate.builtinAuthority === undefined
      ? {}
      : { builtinAuthority: candidate.builtinAuthority }),
    processId: spawnId(candidate),
    method: candidate.method,
    location: range(candidate.node),
    ownerCallableId: candidate.ownerCallableId,
    resultBindingId: candidate.resultBindingId,
    projectedResultBindings: candidate.projectedResultBindings,
    command,
    argvCount: args.argvCount,
    environmentSupplied: environmentSupplied(args.readOption, context, state),
    stdioMode: stdioMode(args, candidate.method, context),
    resolution: knownCoverage(
      command !== null,
      "dynamic child-process command",
    ),
  };
};

const collectInteractions = (
  program: t.Program,
  state: JavaScriptSemanticAnalysisState,
  callables: readonly JavaScriptSemanticCallable[],
  spawns: readonly SpawnCandidate[],
): JavaScriptSemanticChildProcessInteraction[] => {
  const output: JavaScriptSemanticChildProcessInteraction[] = [];
  const callableIds = new Set(callables.map(({ callableId }) => callableId));
  const callableStack = createSemanticCallableIdStack(callableIds);
  const spawnByNode = new WeakMap<t.Node, SpawnCandidate>();
  const spawnsByBinding = new Map<string, SpawnCandidate[]>();
  for (const spawn of spawns) {
    spawnByNode.set(spawn.node, spawn);
    const ids = [
      ...(spawn.resultBindingId === null ? [] : [spawn.resultBindingId]),
      ...spawn.projectedResultBindings.map(({ bindingId }) => bindingId),
    ];
    for (const id of ids) {
      const existing = spawnsByBinding.get(id) ?? [];
      existing.push(spawn);
      spawnsByBinding.set(id, existing);
    }
  }
  const context: ChildInteractionContext = {
    state,
    spawnByNode,
    spawnsByBinding,
  };
  traverseJavaScriptValueAst(program, state.erasedSyntaxNodes, {
    enter: (node, parent) => {
      callableStack.enter(node, parent);
      if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
        return;
      const interaction = childInteraction(
        node,
        callableStack.callables.at(-1) ?? null,
        context,
      );
      if (interaction === null) return;
      output.push(interaction);
    },
    exit: (node) => callableStack.exit(node),
  });
  return output;
};

const childInteraction = (
  node: t.CallExpression | t.OptionalCallExpression,
  ownerCallableId: string | null,
  context: ChildInteractionContext,
): JavaScriptSemanticChildProcessInteraction | null => {
  const { state } = context;
  const member = dataEffectMemberCallee(node);
  if (member === null) return null;
  const method = semanticStaticPropertyName(member.property, member.computed);
  const classification = classifyInteraction(method, node.arguments[0]);
  if (classification === null) return null;
  if (
    classification.kind === "listener" &&
    rejectsSemanticEventListener(node.arguments[1])
  )
    return null;
  const binding = objectBinding(member.object, state);
  const { candidates: linked, complete } = resolveChildCandidates(
    member.object,
    context,
  );
  if (linked.length === 0) return null;
  const { kind, interactionMethod, eventName } = classification;
  const listener = node.arguments[1];
  return {
    ...(linked.some((candidate) => candidate.builtinAuthority === "candidate")
      ? { builtinAuthority: "candidate" as const }
      : {}),
    interactionId: `child:${kind}:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
    kind,
    method: interactionMethod,
    location: range(node),
    ownerCallableId,
    processBindingId: binding?.bindingId ?? null,
    linkedProcessIds: linked
      .map((candidate) => spawnId(candidate))
      .sort(compareUnicodeCodePoints),
    eventName: kind === "listener" ? eventName : null,
    signalName:
      kind === "signal" ? killSignalName(node.arguments, state) : null,
    listenerLocation:
      kind === "listener" && t.isNode(listener) ? range(listener) : null,
    resolution: knownCoverage(
      complete &&
        linked.every((candidate) => candidate.builtinAuthority !== "candidate"),
      "incomplete or candidate child-process link",
    ),
  };
};

const killSignalName = (
  args: t.CallExpression["arguments"],
  state: JavaScriptSemanticAnalysisState,
): string | null => {
  const signal = firstRuntimeArgument(args);
  if (signal === "unknown") return null;
  if (signal === "none" || signal === "undefined") return "SIGTERM";
  const expression = immutableAliasValue(signal, state);
  if (
    t.isUnaryExpression(expression, { operator: "void" }) ||
    isUnshadowedGlobal(expression, state, "undefined")
  )
    return "SIGTERM";
  return t.isExpression(expression)
    ? dataEffectLiteralString(expression)
    : null;
};

const firstRuntimeArgument = (
  args: readonly (t.Node | null)[],
): t.Expression | "none" | "undefined" | "unknown" => {
  for (const arg of args) {
    if (arg === null) return "undefined";
    if (!t.isSpreadElement(arg)) return t.isExpression(arg) ? arg : "unknown";
    const spread = unwrapJavaScriptExpression(arg.argument).node;
    if (!t.isArrayExpression(spread)) return "unknown";
    const element = firstRuntimeArgument(spread.elements);
    if (element !== "none") return element;
  }
  return "none";
};

const immutableAliasValue = (
  node: t.Expression,
  state: JavaScriptSemanticAnalysisState,
): t.Node => {
  const seen = new Set<string>();
  let expression: t.Node = unwrapJavaScriptExpression(node).node;
  while (t.isIdentifier(expression)) {
    const binding = resolveSemanticBindingState(
      state,
      expression,
      expression.name,
    );
    if (binding === undefined || binding.mutable || seen.has(binding.bindingId))
      return expression;
    seen.add(binding.bindingId);
    const initializer = semanticStableInitializer(binding, state);
    if (initializer === undefined || initializer.projection.length > 0)
      return expression;
    expression = unwrapJavaScriptExpression(initializer.node).node;
  }
  return expression;
};

const classifyInteraction = (
  method: string,
  argument:
    | t.Expression
    | t.SpreadElement
    | t.JSXNamespacedName
    | t.ArgumentPlaceholder
    | undefined,
): {
  readonly kind: JavaScriptSemanticChildProcessInteraction["kind"];
  readonly interactionMethod: JavaScriptSemanticChildProcessInteraction["method"];
  readonly eventName: "exit" | "error" | null;
} | null => {
  if (method === "kill")
    return { kind: "signal", interactionMethod: "kill", eventName: null };
  const listenerMethod = CHILD_LISTENER_METHODS.find(
    (candidate) => candidate === method,
  );
  const eventName = dataEffectLiteralString(argument);
  return listenerMethod !== undefined &&
    (eventName === "exit" || eventName === "error")
    ? { kind: "listener", interactionMethod: listenerMethod, eventName }
    : null;
};

const childProcessMethod = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
): {
  readonly method: JavaScriptSemanticChildProcessSpawn["method"];
  readonly builtinAuthority?: "candidate";
} | null => {
  const identity = builtinDataEffectIdentity(callee, state, [
    "child_process",
    "node:child_process",
  ]);
  const method =
    identity?.path.length === 1
      ? CHILD_PROCESS_METHODS.find(
          (candidate) => candidate === identity.path[0],
        )
      : undefined;
  return method === undefined
    ? null
    : {
        method,
        ...(identity?.builtinAuthority === undefined
          ? {}
          : { builtinAuthority: identity.builtinAuthority }),
      };
};

const resolveChildCandidates = (
  node: t.Node,
  context: ChildInteractionContext,
): {
  readonly candidates: readonly SpawnCandidate[];
  readonly complete: boolean;
} => {
  const { state, spawnByNode, spawnsByBinding } = context;
  const candidates = new Set<SpawnCandidate>();
  const fallback = new Set<SpawnCandidate>();
  const pending = [node];
  const visited = new Set<t.Node>();
  let complete = true;
  while (pending.length > 0) {
    const current = unwrapJavaScriptExpression(pending.pop()!).node;
    if (visited.has(current)) {
      complete = false;
      continue;
    }
    visited.add(current);
    if (t.isAwaitExpression(current)) {
      pending.push(current.argument);
      continue;
    }
    const direct = spawnByNode.get(current);
    if (direct !== undefined) {
      candidates.add(direct);
      continue;
    }
    const binding = t.isIdentifier(current)
      ? resolveSemanticBindingState(state, current, current.name)
      : undefined;
    if (binding === undefined) {
      complete = false;
      continue;
    }
    for (const candidate of spawnsByBinding.get(binding.bindingId) ?? [])
      fallback.add(candidate);
    const snapshot = semanticBindingAtRead(binding, current, state);
    const selected = snapshot.binding;
    const initializers = [
      ...selected.initializers,
      ...selected.referenceInitializers,
    ];
    if (initializers.length !== 1 || selected.referenceInitializers.length > 0)
      complete = false;
    const stable = semanticStableInitializer(binding, state);
    for (const initializer of initializers) {
      if (state.conditionallySkippedExpressions.has(initializer.node))
        complete = false;
      if (initializer.projection.length > 0) {
        complete = false;
        continue;
      }
      if (
        !(stable === initializer && !binding.declarationKinds.has("var")) &&
        snapshot.status !== "ordered"
      )
        complete = false;
      pending.push(initializer.node);
    }
  }
  if (!complete) for (const candidate of fallback) candidates.add(candidate);
  return {
    candidates: [...candidates],
    complete: complete && candidates.size === 1,
  };
};
const spawnArguments = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
): ChildSpawnArguments => {
  const cached = context.arguments.get(candidate);
  if (cached !== undefined) return cached;
  const args = candidate.node.arguments;
  const second = args[1] && unwrapJavaScriptExpression(args[1]).node;
  const argv =
    candidate.method !== "exec" && t.isArrayExpression(second)
      ? second
      : undefined;
  const options = t.isSpreadElement(args[0])
    ? args[0]
    : candidate.method === "exec"
      ? second
      : optionsAfterOptionalArgv(args, context);
  const result: ChildSpawnArguments = {
    options,
    argvCount:
      !t.isSpreadElement(args[0]) &&
      argv !== undefined &&
      !argv.elements.some((element) => t.isSpreadElement(element))
        ? argv.elements.length
        : null,
    readOption: staticObjectCopyPropertyReader(options, context.isNullish),
  };
  context.arguments.set(candidate, result);
  return result;
};

const environmentSupplied = (
  readOption: ChildSpawnArguments["readOption"],
  context: ChildSpawnContext,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const lookup = readOption("env");
  if (lookup.status !== "explicit") return false;
  const value = unwrapJavaScriptExpression(lookup.value).node;
  if (context.isNullish(value)) return false;
  if (
    t.isIdentifier(value, { name: "NaN" }) &&
    isUnshadowedGlobal(value, state, "NaN")
  )
    return false;
  return staticJavaScriptTruthiness(value) !== false;
};

const STREAM_STDIO_MODES = new Set([
  "pipe",
  "overlapped",
  "inherit",
  "ignore",
] as const);

const rejectsStdioString = (
  value: string,
  method: JavaScriptSemanticChildProcessSpawn["method"],
): boolean =>
  (STREAM_STDIO_MODES as ReadonlySet<string>).has(value)
    ? false
    : method === "fork" || value !== "";

const stdioMode = (
  { options, readOption }: ChildSpawnArguments,
  method: JavaScriptSemanticChildProcessSpawn["method"],
  context: ChildSpawnContext,
): string => {
  if (method === "exec" || method === "execFile") return "default";
  if (options === undefined) return "default";
  const expression = unwrapJavaScriptExpression(options).node;
  if (context.isNullish(expression)) return "default";
  const lookup = readOption("stdio");
  if (lookup.status === "missing")
    return unsetStdioMode(readOption, method, context);
  if (lookup.status !== "explicit") return "dynamic";
  const value = unwrapJavaScriptExpression(lookup.value).node;
  if (context.isNullish(value))
    return unsetStdioMode(readOption, method, context);
  if (t.isStringLiteral(value)) return value.value;
  if (t.isArrayExpression(value)) return "array";
  if (method === "fork" && staticJavaScriptTruthiness(value) !== undefined)
    return unsetStdioMode(readOption, method, context);
  return "dynamic";
};

const rejectsStdioLiteral = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
): boolean => {
  if (candidate.method === "exec" || candidate.method === "execFile")
    return false;
  const { readOption } = spawnArguments(candidate, context);
  const lookup = readOption("stdio");
  if (lookup.status !== "explicit") return false;
  const literal = readExactJavaScriptLiteral(lookup.value);
  if (!literal.found || typeof literal.value !== "string") return false;
  return rejectsStdioString(literal.value, candidate.method);
};

const forkRejectsStdioArray = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
): boolean => {
  if (candidate.method !== "fork") return false;
  const { readOption } = spawnArguments(candidate, context);
  const lookup = readOption("stdio");
  if (lookup.status !== "explicit") return false;
  const value = unwrapJavaScriptExpression(lookup.value).node;
  if (!t.isArrayExpression(value)) return false;
  const literals = value.elements.map((element) =>
    element === null || t.isSpreadElement(element)
      ? undefined
      : readExactJavaScriptLiteral(element),
  );
  if (literals.some((literal) => literal === undefined || !literal.found))
    return false;
  const ipcCount = literals.filter(
    (literal) =>
      literal !== undefined && literal.found && literal.value === "ipc",
  ).length;
  return ipcCount !== 1;
};

const rejectsProcessOptionLiteral = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
): boolean => {
  const { readOption } = spawnArguments(candidate, context);
  for (const member of ["cwd", "argv0"] as const) {
    const lookup = readOption(member);
    if (lookup.status !== "explicit") continue;
    const value = unwrapJavaScriptExpression(lookup.value).node;
    if (context.isNullish(value)) continue;
    const literal = readExactJavaScriptLiteral(value);
    if (literal.found) {
      if (typeof literal.value === "string") continue;
      return true;
    }
    if (t.isStringLiteral(value)) continue;
    if (member === "cwd" && t.isNewExpression(value)) continue;
    if (
      t.isObjectExpression(value) ||
      t.isArrayExpression(value) ||
      t.isBooleanLiteral(value) ||
      t.isBigIntLiteral(value) ||
      t.isRegExpLiteral(value) ||
      t.isArrowFunctionExpression(value) ||
      t.isFunctionExpression(value) ||
      t.isClassExpression(value) ||
      t.isNewExpression(value)
    )
      return true;
  }
  return false;
};

const rejectsOptionsShape = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (candidate.method === "exec") return false;
  const { options } = spawnArguments(candidate, context);
  if (options === undefined) return false;
  const value = unwrapJavaScriptExpression(options).node;
  if (context.isArray(value)) return true;
  if (
    candidate.method !== "execFile" &&
    (t.isFunctionExpression(value) ||
      t.isArrowFunctionExpression(value) ||
      t.isClassExpression(value))
  )
    return true;
  const literal = readExactJavaScriptLiteral(value);
  if (literal.found)
    return !(candidate.method !== "spawn" && literal.value === null);
  if (
    t.isIdentifier(value) &&
    (value.name === "NaN" || value.name === "Infinity") &&
    isUnshadowedGlobal(value, state, value.name)
  )
    return true;
  return isUnpricedPrimitiveLiteral(value);
};

const rejectsCommand = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
): boolean => {
  const [first] = candidate.node.arguments;
  if (first === undefined) return true;
  if (t.isSpreadElement(first)) return false;
  const value = unwrapJavaScriptExpression(first).node;
  if (context.isNullish(value)) return true;
  const literal = readExactJavaScriptLiteral(value);
  if (literal.found) {
    if (typeof literal.value !== "string") return true;
    if (literal.value.includes("\u0000")) return true;
    return literal.value === "" && candidate.method !== "fork";
  }
  if (isUnpricedPrimitiveLiteral(value)) return true;
  if (candidate.method === "fork")
    return (
      context.isArray(value) ||
      t.isArrowFunctionExpression(value) ||
      t.isFunctionExpression(value) ||
      t.isRegExpLiteral(value)
    );
  return isObjectValuedSyntax(value, context);
};

const isObjectValuedSyntax = (
  value: t.Node,
  context: ChildSpawnContext,
): boolean =>
  context.isArray(value) ||
  t.isObjectExpression(value) ||
  t.isArrowFunctionExpression(value) ||
  t.isFunctionExpression(value) ||
  t.isClassExpression(value) ||
  t.isRegExpLiteral(value) ||
  t.isNewExpression(value);

type ChildOptionValue =
  | { readonly kind: "nullish" }
  | { readonly kind: "null" }
  | { readonly kind: "primitive"; readonly value: unknown }
  | { readonly kind: "bigint" | "object" | "unknown" };

const childOptionValue = (
  node: t.Node,
  context: ChildSpawnContext,
  state: JavaScriptSemanticAnalysisState,
): ChildOptionValue => {
  const value = unwrapJavaScriptExpression(node).node;
  const literal = readExactJavaScriptLiteral(value);
  if (literal.found)
    return literal.value === null
      ? { kind: "null" }
      : { kind: "primitive", value: literal.value };
  if (context.isNullish(value)) return { kind: "nullish" };
  if (
    t.isIdentifier(value) &&
    (value.name === "NaN" || value.name === "Infinity") &&
    isUnshadowedGlobal(value, state, value.name)
  )
    return { kind: "primitive", value: Number(value.name) };
  if (t.isNumericLiteral(value))
    return { kind: "primitive", value: value.value };
  if (
    t.isUnaryExpression(value) &&
    (value.operator === "-" || value.operator === "+")
  ) {
    const operand = unwrapJavaScriptExpression(value.argument).node;
    if (t.isNumericLiteral(operand))
      return {
        kind: "primitive",
        value: value.operator === "-" ? -operand.value : operand.value,
      };
    if (t.isBigIntLiteral(operand)) return { kind: "bigint" };
  }
  if (t.isBigIntLiteral(value)) return { kind: "bigint" };
  if (isObjectValuedSyntax(value, context)) return { kind: "object" };
  return { kind: "unknown" };
};

const provenOtherThan =
  (accepts: (value: unknown) => boolean) =>
  (option: ChildOptionValue): boolean =>
    option.kind === "bigint" ||
    option.kind === "object" ||
    (option.kind === "primitive" && !accepts(option.value));

const ALL_SPAWN_METHODS = ["spawn", "execFile", "exec", "fork"] as const;
const isBoolean = (value: unknown) => typeof value === "boolean";

const VALIDATED_CHILD_OPTIONS: readonly {
  readonly member: string;
  readonly methods: readonly JavaScriptSemanticChildProcessSpawn["method"][];
  readonly rejects: (option: ChildOptionValue) => boolean;
}[] = [
  {
    member: "timeout",
    methods: ALL_SPAWN_METHODS,
    rejects: provenOtherThan(
      (value) =>
        typeof value === "number" && Number.isInteger(value) && value >= 0,
    ),
  },
  ...(["detached", "windowsHide", "windowsVerbatimArguments"] as const).map(
    (member) => ({
      member,
      methods: ["spawn", "fork"] as const,
      rejects: provenOtherThan(isBoolean),
    }),
  ),
  {
    member: "serialization",
    methods: ["spawn", "fork"],
    rejects: (option) =>
      option.kind === "null" ||
      provenOtherThan((value) => value === "json" || value === "advanced")(
        option,
      ),
  },
  {
    member: "shell",
    methods: ["spawn", "execFile"],
    rejects: provenOtherThan(
      (value) => isBoolean(value) || typeof value === "string",
    ),
  },
  {
    member: "maxBuffer",
    methods: ["execFile", "exec"],
    rejects: provenOtherThan(
      (value) => typeof value === "number" && value >= 0,
    ),
  },
];

const rejectsValidatedOption = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const { readOption } = spawnArguments(candidate, context);
  return VALIDATED_CHILD_OPTIONS.some(({ member, methods, rejects }) => {
    if (!methods.includes(candidate.method)) return false;
    const lookup = readOption(member);
    return (
      lookup.status === "explicit" &&
      rejects(childOptionValue(lookup.value, context, state))
    );
  });
};

const rejectsCallback = (
  candidate: SpawnCandidate,
  context: ChildSpawnContext,
): boolean => {
  if (candidate.method !== "exec" && candidate.method !== "execFile")
    return false;
  const args = candidate.node.arguments;
  if (args.slice(0, 4).some((argument) => t.isSpreadElement(argument)))
    return false;
  const second = args[1] && unwrapJavaScriptExpression(args[1]).node;
  const third = args[2] && unwrapJavaScriptExpression(args[2]).node;
  let callback: t.Node | undefined;
  if (candidate.method === "exec") {
    if (
      second !== undefined &&
      !context.isNullish(second) &&
      !rejectsSemanticEventListener(second)
    )
      return false;
    callback = third;
  } else if (t.isObjectExpression(second) || t.isRegExpLiteral(second)) {
    callback = third;
  } else if (
    second === undefined ||
    context.isArray(second) ||
    context.isNullish(second)
  ) {
    if (
      third !== undefined &&
      !context.isNullish(third) &&
      !rejectsSemanticEventListener(third)
    )
      return false;
    callback = args[3];
  } else {
    return false;
  }
  return (
    callback !== undefined &&
    !context.isNullish(callback) &&
    rejectsSemanticEventListener(callback)
  );
};
/**
 * The exact-value reader deliberately refuses to price a BigInt, a non-finite
 * numeric literal such as `1e400`, and a negated numeric literal such as `-0`.
 * All are primitive literals, so Node's options check rejects them the same way;
 * read the shape directly here rather than widening the shared reader.
 *
 * `void <expr>` is the exception: it evaluates to `undefined`, which is the one
 * options value Node accepts in place of an object, so it must not be dropped.
 */
const isUnpricedPrimitiveLiteral = (value: t.Node): boolean => {
  if (t.isNumericLiteral(value) || t.isBigIntLiteral(value)) return true;
  if (!t.isUnaryExpression(value)) return false;
  if (value.operator === "void") return false;
  if (value.operator === "!" || value.operator === "~") return true;
  if (value.operator !== "+" && value.operator !== "-") return false;
  const argument = unwrapJavaScriptExpression(value.argument).node;
  return t.isNumericLiteral(argument) || t.isBigIntLiteral(argument);
};

const unsetStdioMode = (
  readOption: ChildSpawnArguments["readOption"],
  method: JavaScriptSemanticChildProcessSpawn["method"],
  context: ChildSpawnContext,
): string => {
  if (method !== "fork") return "default";
  const silent = readOption("silent");
  if (silent.status === "missing") return "default";
  if (silent.status !== "explicit") return "dynamic";
  const value = unwrapJavaScriptExpression(silent.value).node;
  if (context.isNullish(value)) return "default";
  const truthy = staticJavaScriptTruthiness(value);
  if (truthy === undefined) return "dynamic";
  return truthy ? "pipe" : "default";
};

const objectBinding = (
  node: t.Expression | t.Super,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticBindingState | undefined =>
  t.isIdentifier(node)
    ? resolveSemanticBindingState(state, node, node.name)
    : undefined;

const spawnId = (candidate: SpawnCandidate): string =>
  `child:spawn:${String(candidate.node.start ?? -1)}:${String(candidate.node.end ?? -1)}`;
