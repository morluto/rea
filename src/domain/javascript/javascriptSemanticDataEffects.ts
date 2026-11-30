import * as t from "@babel/types";
import { knownCoverage } from "../coverageAccumulator.js";
import {
  bindingAssignmentMayPrecede,
  bindingInitializersMayPrecede,
  ambientCapturedGlobalMemberMayObserveAt,
  bindingMethodMayHaveChanged,
  opaqueCodeMayChangeGlobalRead,
  prototypeMutationMayPrecede,
  semanticOpaqueGlobalMayHaveChanged,
} from "./javascriptSemanticEffectLog.js";

import type {
  JavaScriptSemanticBoundaryOperation,
  JavaScriptSemanticCallable,
  JavaScriptSemanticConfigurationOperation,
  JavaScriptSemanticRequestOperation,
} from "./javascriptSemanticIr.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import {
  javaScriptExpressionWrapperTarget,
  readExactJavaScriptLiteral,
  semanticStaticPropertyKey,
  semanticStaticPropertyName,
  staticObjectProperty,
  unwrapJavaScriptExpression,
  isObjectPrototypeSetter,
  objectDataPropertyValue,
  primitiveOwnKeys,
  staticJavaScriptTruthiness,
} from "./javascriptAstValues.js";
import {
  recordSemanticValueLimit,
  resolveSemanticBindingState,
  semanticResolutionBlocked,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";
import {
  semanticAwaitedInitializer,
  semanticBindingAtRead,
  semanticMemberEffectMayTargetInitializer,
} from "./javascriptSemanticMutationInitializers.js";
import {
  builtinDataEffectIdentity,
  semanticDefaultHttpProtocol,
  dataEffectArgumentBindingId as argumentBindingId,
  dataEffectLiteralString as literalString,
  dataEffectMemberCallee as memberCallee,
  semanticProcessObjectIdentity,
  outerDataEffectBinding as outerAssignedBinding,
  assignedSemanticResultBindings,
  semanticProjectedBindingFacts,
  traverseDataEffects as traverseWithContext,
  type DataEffectTraversalContext as TraversalContext,
} from "./javascriptSemanticDataEffectHelpers.js";
import {
  isIntrinsicGlobalReference,
  isUnmodifiedGlobalReference,
} from "./javascriptSemanticGlobalReference.js";
import { range } from "./javascriptStaticAnalysisHelpers.js";
import { semanticArrayIndex } from "./javascriptSemanticPropertyPaths.js";
import { semanticPrimitiveSet } from "./javascriptSemanticPrimitives.js";
import type { JavaScriptSemanticValue } from "./javascriptSemanticValueTypes.js";
import { hostRefusesJavaScriptRequest } from "./javascriptHostRequestRefusals.js";

interface DataEffectAnalysis {
  readonly configurationOperations: readonly JavaScriptSemanticConfigurationOperation[];
  readonly requestOperations: readonly JavaScriptSemanticRequestOperation[];
  readonly boundaryOperations: readonly JavaScriptSemanticBoundaryOperation[];
}

interface ConfigurationCandidate {
  readonly node: t.Node;
  readonly operation: JavaScriptSemanticConfigurationOperation;
}

interface RequestCandidate {
  readonly node: t.CallExpression | t.OptionalCallExpression | t.NewExpression;
  readonly operation: JavaScriptSemanticRequestOperation;
}

/** Recover configuration, request, and boundary candidates from inert syntax. */
export const collectJavaScriptSemanticDataEffects = (
  program: t.Program,
  state: JavaScriptSemanticAnalysisState,
  callables: readonly JavaScriptSemanticCallable[],
): DataEffectAnalysis => {
  const context: TraversalContext = {
    state,
    callableIds: new Set(callables.map(({ callableId }) => callableId)),
    callableStack: [],
    ancestors: [],
  };
  // Candidates that depend on no other collector share one traversal.
  const configurations = collectConfigurations(context);
  const candidateRequests = collectRequests(context);
  const boundaries = collectBoundaries(context);
  traverseWithContext(
    program,
    context,
    configurations.visit,
    candidateRequests.visit,
    boundaries.visit,
  );
  const configuration = configurations.output;
  // A fetch or WebSocket the host refuses to construct sends nothing.
  const requests = candidateRequests.output.filter(
    ({ node, operation }) =>
      !hostRefusesJavaScriptRequest(node, operation.method),
  );
  // Defaults and response consumers read the completed candidates above.
  const defaults = collectDefaults(context, configuration);
  const responseConsumers = collectResponseConsumers(context, requests);
  traverseWithContext(
    program,
    context,
    defaults.visit,
    responseConsumers.visit,
  );
  return {
    configurationOperations: [
      ...configuration.map(({ operation }) => operation),
      ...defaults.output,
    ],
    requestOperations: [
      ...requests.map(({ operation }) => operation),
      ...responseConsumers.output,
    ],
    boundaryOperations: boundaries.output,
  };
};

/** One collector's findings and the visitor that gathers them in source order. */
interface DataEffectCollector<Item> {
  readonly output: Item[];
  readonly visit: (node: t.Node) => void;
}

const collectConfigurations = (
  context: TraversalContext,
): DataEffectCollector<ConfigurationCandidate> => {
  const output: ConfigurationCandidate[] = [];
  const visit = (node: t.Node): void => {
    const details = configurationDetails(node, context);
    if (details === null) return;
    const operation: JavaScriptSemanticConfigurationOperation = {
      configId: `config:${details.kind}:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
      kind: details.kind,
      location: range(node),
      ownerCallableId: context.callableStack.at(-1) ?? null,
      resultBindingId: outerAssignedBinding(node, context),
      key: details.key,
      sourceConfigId: null,
      value: null,
      ...(details.builtinAuthority === undefined
        ? {}
        : { builtinAuthority: details.builtinAuthority }),
      resolution: details.resolution,
    };
    output.push({ node, operation });
  };
  return { output, visit };
};

const configurationDetails = (
  node: t.Node,
  context: TraversalContext,
): {
  readonly kind: "environment" | "argv" | "file";
  readonly key: string | null;
  readonly builtinAuthority?: "candidate";
  readonly resolution: "complete" | "partial";
} | null => {
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const processMember = processConfigurationMember(node, context.state);
    if (processMember !== null) return processMember;
  }
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
    return null;
  const fs = builtinDataEffectIdentity(node.callee, context.state, [
    "fs",
    "node:fs",
  ]);
  const fsMethod = fs?.path.length === 1 ? fs.path[0] : null;
  const promises =
    fsMethod === null
      ? builtinDataEffectIdentity(node.callee, context.state, [
          "fs/promises",
          "node:fs/promises",
        ])
      : null;
  const isFileRead =
    fsMethod === "readFile" ||
    fsMethod === "readFileSync" ||
    (fsMethod === null &&
      promises?.path.length === 1 &&
      promises.path[0] === "readFile");
  return isFileRead
    ? {
        kind: "file",
        key: literalString(node.arguments[0]),
        ...((fsMethod === null ? promises : fs)?.builtinAuthority ===
        "candidate"
          ? { builtinAuthority: "candidate" as const }
          : {}),
        resolution: knownCoverage(
          literalString(node.arguments[0]) !== null,
          "non-literal argument",
        ),
      }
    : null;
};

const processConfigurationMember = (
  node: t.MemberExpression | t.OptionalMemberExpression,
  state: JavaScriptSemanticAnalysisState,
): {
  readonly kind: "environment" | "argv";
  readonly key: string | null;
  readonly builtinAuthority?: "candidate";
  readonly resolution: "complete" | "partial";
} | null => {
  const object = node.object;
  if (!t.isMemberExpression(object) && !t.isOptionalMemberExpression(object))
    return null;
  const family = semanticStaticPropertyName(object.property, object.computed);
  if (family !== "env" && family !== "argv") return null;
  // `process.env[""]` names an exact (empty) key; only a dynamic key is unknown.
  const key = semanticStaticPropertyKey(node.property, node.computed);
  if (family === "argv" && key !== null && !isArrayIndexKey(key)) return null;
  const processIdentity = semanticProcessObjectIdentity(
    object.object,
    state,
    family,
    key,
  );
  if (processIdentity === null) return null;
  return {
    kind: family === "env" ? "environment" : "argv",
    key,
    ...(processIdentity.builtinAuthority === undefined
      ? {}
      : { builtinAuthority: processIdentity.builtinAuthority }),
    resolution: knownCoverage(key !== null, "dynamic configuration key"),
  };
};

const isArrayIndexKey = (key: string): boolean => {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index < 2 ** 32 - 1;
};

const collectDefaults = (
  context: TraversalContext,
  configurations: readonly ConfigurationCandidate[],
): DataEffectCollector<JavaScriptSemanticConfigurationOperation> => {
  const output: JavaScriptSemanticConfigurationOperation[] = [];
  const configurationsByNode = new Map(
    configurations.map((candidate) => [candidate.node, candidate]),
  );
  const visit = (node: t.Node): void => {
    if (
      !t.isLogicalExpression(node) ||
      (node.operator !== "??" && node.operator !== "||")
    )
      return;
    const source = unwrapJavaScriptExpression(node.left).node;
    const candidate = configurationsByNode.get(source);
    if (candidate === undefined) return;
    const literal = readExactJavaScriptLiteral(node.right);
    const value: JavaScriptSemanticValue = literal.found
      ? semanticPrimitiveSet([literal.value], context.state.precision)
      : { status: "unknown", reason: "Default is not an exact primitive." };
    recordSemanticValueLimit(context.state, value);
    output.push({
      configId: `config:default:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
      kind: "default",
      location: range(node.right),
      ownerCallableId: context.callableStack.at(-1) ?? null,
      resultBindingId: outerAssignedBinding(node, context),
      key: candidate.operation.key,
      ...(candidate.operation.builtinAuthority === undefined
        ? {}
        : { builtinAuthority: candidate.operation.builtinAuthority }),
      sourceConfigId: candidate.operation.configId,
      value: value.status === "literal" ? value.value : null,
      ...(value.status === "unknown" && value.resourceLimit !== undefined
        ? { valueResourceLimit: value.resourceLimit }
        : {}),
      resolution: knownCoverage(
        value.status === "literal",
        "non-literal value",
      ),
    });
  };
  return { output, visit };
};

/**
 * RFC 9110 `token` characters, the class `checkIsHttpToken` enforces.
 *
 * An empty string passes: Node accepts `method: ""` and falls back to a GET.
 */
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]*$/u;

/** Reject only the method value Node can be shown to copy. */
const rejectsHttpMethodLiteral = (
  options: HttpOptionsView | undefined,
): boolean => {
  if (options === undefined || optionGetterPrecedesMember(options, "method"))
    return false;
  const literal = httpOptionLiteral(options, "method");
  return (
    literal.known &&
    typeof literal.value === "string" &&
    !HTTP_TOKEN.test(literal.value)
  );
};

const collectRequests = (
  context: TraversalContext,
): DataEffectCollector<RequestCandidate> => {
  const output: RequestCandidate[] = [];
  const visit = (node: t.Node): void => {
    if (
      !t.isCallExpression(node) &&
      !t.isOptionalCallExpression(node) &&
      !t.isNewExpression(node)
    )
      return;
    const identity = requestMethod(node, context.state);
    if (identity === null) return;
    const method = identity.method;
    const endpoint = requestEndpoint(node);
    // An options object may replace both protocol and agent. A callback cannot.
    const options = node.arguments[1];
    if (
      endpoint !== null &&
      URL.canParse(endpoint) &&
      (method === "get" || method === "request") &&
      (options === undefined ||
        t.isFunctionExpression(options) ||
        t.isArrowFunctionExpression(options))
    ) {
      const protocol = semanticDefaultHttpProtocol(node.callee, context.state);
      if (protocol !== undefined && new URL(endpoint).protocol !== protocol)
        return;
    }
    // `http.get`/`http.request` parse a string target with `new URL` before the
    // request exists, so a literal that is not an absolute URL throws
    // `ERR_INVALID_URL` synchronously — an options object cannot rescue it.
    // `fetch` and `WebSocket` are host globals a browser resolves against the
    // document URL, so their spellings stay as reported.
    if (
      endpoint !== null &&
      (method === "get" || method === "request") &&
      !URL.canParse(endpoint)
    )
      return;
    // `http`/`https` validate `options.method` before the request exists, so a literal
    // outside the token class throws from the call itself.
    const optionsView = httpRequestOptions(node, method, context.state);
    if (rejectsHttpMethodLiteral(optionsView)) return;
    // The same call validates its path, so an unescaped character throws before any
    // request exists.
    if (rejectsHttpPathLiteral(optionsView)) return;
    output.push({
      node,
      operation: {
        requestId: `request:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
        kind: "request",
        method,
        ...(identity.builtinAuthority === undefined
          ? {}
          : { builtinAuthority: identity.builtinAuthority }),
        location: range(node),
        ownerCallableId: context.callableStack.at(-1) ?? null,
        resultBindingId: outerAssignedBinding(node, context),
        projectedResultBindings: semanticProjectedBindingFacts(
          assignedSemanticResultBindings(
            node,
            context.ancestors,
            context.state,
          ).filter(({ projectionPath }) => projectionPath.length > 0),
        ),
        linkedRequestIds: [],
        endpoint,
        fields: requestFields(node, method, context.state),
        resolution: knownCoverage(
          endpoint !== null,
          "dynamic request endpoint",
        ),
      },
    });
  };
  return { output, visit };
};

/**
 * Any other write (assignment, update, loop or destructuring target) can
 * replace the response before this read. A sole write that can be skipped or
 * runs after the read leaves an incoming value possible.
 */
const soleWriteReachesRead = (
  binding: JavaScriptSemanticBindingState | undefined,
  read: t.Node,
  context: TraversalContext,
  request: t.Node | undefined,
): boolean => {
  if (binding === undefined || request === undefined) return false;
  const snapshot = semanticBindingAtRead(binding, read, context.state);
  const initializers = bindingInitializersMayPrecede(
    context.state,
    snapshot.binding,
    read,
  );
  const [initializer] = initializers;
  if (initializers.length !== 1 || initializer === undefined) return false;
  // The result itself must be this request. Containing a request in a branch
  // or child allocation does not prove the entire initializer is its response.
  const source = semanticAwaitedInitializer(initializer.node).value;
  return (
    source === request &&
    !bindingAssignmentMayPrecede(context.state, snapshot.binding, read) &&
    (semanticStableInitializer(binding, context.state) !== undefined ||
      snapshot.hasDefiniteInitializer)
  );
};

/**
 * Only `fetch` resolves to a `Response`, and only once its promise settles.
 * `http.request`/`http.get` return a `ClientRequest` and `new WebSocket` a
 * socket, neither of which has `json`/`text`/`arrayBuffer`; an un-awaited
 * `fetch` returns a `Promise`. In all of those the call throws at the call site
 * instead of reading a body, so it is not a response consumer at all.
 */
const settlesToResponse = (
  request: RequestCandidate,
  context: TraversalContext,
): boolean => {
  if (request.operation.method !== "fetch") return false;
  let node: t.Node = request.node;
  for (;;) {
    const parent = context.state.parentsByNode.get(node);
    if (parent === undefined) return false;
    if (t.isAwaitExpression(parent)) return true;
    if (javaScriptExpressionWrapperTarget(parent) !== node) return false;
    node = parent;
  }
};

const collectResponseConsumers = (
  context: TraversalContext,
  requests: readonly RequestCandidate[],
): DataEffectCollector<JavaScriptSemanticRequestOperation> => {
  const requestsByBinding = new Map<string, RequestCandidate[]>();
  for (const request of requests) {
    const bindingIds = [
      ...(request.operation.resultBindingId === null
        ? []
        : [request.operation.resultBindingId]),
      ...request.operation.projectedResultBindings.map(
        ({ bindingId }) => bindingId,
      ),
    ];
    for (const bindingId of bindingIds) {
      const existing = requestsByBinding.get(bindingId) ?? [];
      existing.push(request);
      requestsByBinding.set(bindingId, existing);
    }
  }
  const output: JavaScriptSemanticRequestOperation[] = [];
  const visit = (node: t.Node): void => {
    if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) return;
    const member = memberCallee(node);
    if (member === null || !t.isIdentifier(member.object)) return;
    const method = semanticStaticPropertyName(member.property, member.computed);
    if (method !== "json" && method !== "text" && method !== "arrayBuffer")
      return;
    const binding = resolveSemanticBindingState(
      context.state,
      member.object,
      member.object.name,
    );
    const candidates =
      binding === undefined
        ? []
        : (requestsByBinding.get(binding.bindingId) ?? []);
    // A body reader only exists on a settled fetch Response. Requests of any
    // other kind throw at this call site instead, so they link nothing; if no
    // candidate survives, the call is not a response consumer at all.
    const linked = candidates.filter((request) =>
      settlesToResponse(request, context),
    );
    if (linked.length === 0) return;
    // A binding that also receives a request kind without a body reader leaves
    // this reader a candidate, not a proven consumer of the fetch response.
    const otherKinds = candidates.length !== linked.length;
    // A consumer of exactly one request through its own result binding
    // reads that request's response, so it keeps the request's endpoint.
    const uniqueRequest =
      linked.length === 1 &&
      !linked[0]?.operation.projectedResultBindings.some(
        ({ bindingId }) => bindingId === binding?.bindingId,
      )
        ? linked[0]
        : undefined;
    const soleWrite = soleWriteReachesRead(
      binding,
      member.object,
      context,
      uniqueRequest?.node,
    );
    const methodMayHaveChanged =
      binding !== undefined &&
      (bindingMethodMayHaveChanged(binding, method, member, context.state, {
        fresh: soleWrite,
        inherited: true,
        definingPrototypeDepth: undefined,
        isolatedNativeCloses: false,
        targets: (effect) =>
          uniqueRequest === undefined ||
          semanticMemberEffectMayTargetInitializer(
            binding,
            effect,
            context.state,
            (initializer) =>
              semanticAwaitedInitializer(initializer).value ===
              uniqueRequest.node,
          ),
      }) ||
        ambientCapturedGlobalMemberMayObserveAt(
          context.state,
          uniqueRequest?.node ?? member,
          member,
          "Response",
          ["prototype", method],
        ) ||
        opaqueCodeMayChangeGlobalRead(
          uniqueRequest?.node ?? member,
          context.state,
          "Response",
          member,
        ));
    output.push({
      requestId: `response:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
      kind: "response-consumer",
      method,
      location: range(node),
      ownerCallableId: context.callableStack.at(-1) ?? null,
      resultBindingId: outerAssignedBinding(node, context),
      projectedResultBindings: semanticProjectedBindingFacts(
        assignedSemanticResultBindings(
          node,
          context.ancestors,
          context.state,
        ).filter(({ projectionPath }) => projectionPath.length > 0),
      ),
      linkedRequestIds: linked
        .map(({ operation }) => operation.requestId)
        .sort(compareUnicodeCodePoints),
      endpoint:
        soleWrite && !methodMayHaveChanged
          ? (uniqueRequest?.operation.endpoint ?? null)
          : null,
      fields: [],
      resolution: knownCoverage(
        soleWrite && !otherKinds && !methodMayHaveChanged,
        methodMayHaveChanged
          ? "response reader identity is uncertain"
          : "ambiguous or multi-kind request write",
      ),
    });
  };
  return { output, visit };
};

const collectBoundaries = (
  context: TraversalContext,
): DataEffectCollector<JavaScriptSemanticBoundaryOperation> => {
  const output: JavaScriptSemanticBoundaryOperation[] = [];
  const visit = (node: t.Node): void => {
    if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) return;
    const details = boundaryDetails(node, context.state);
    if (details === null) return;
    output.push({
      boundaryId: `boundary:${details.kind}:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
      kind: details.kind,
      method: details.method,
      location: range(node),
      ownerCallableId: context.callableStack.at(-1) ?? null,
      sourceBindingId: argumentBindingId(node.arguments[0], context.state),
      resultBindingId: outerAssignedBinding(node, context),
      resolution: details.resolution,
    });
  };
  return { output, visit };
};

const boundaryDetails = (
  node: t.CallExpression | t.OptionalCallExpression,
  state: JavaScriptSemanticAnalysisState,
): {
  readonly kind: JavaScriptSemanticBoundaryOperation["kind"];
  readonly method: string;
  readonly resolution: "complete" | "partial";
} | null => {
  if (t.isIdentifier(node.callee)) {
    const name = node.callee.name;
    const unbound =
      resolveSemanticBindingState(state, node.callee, name) === undefined &&
      !semanticResolutionBlocked(state, node.callee, name);
    if (
      unbound &&
      ["String", "Number", "Boolean", "parseInt", "parseFloat"].includes(
        name,
      ) &&
      isUnmodifiedGlobalReference(node.callee, state, name)
    )
      return { kind: "coerce", method: name, resolution: "complete" };
  }
  const member = memberCallee(node);
  if (member === null) return null;
  const method = semanticStaticPropertyName(member.property, member.computed);
  if (
    method === "parse" &&
    t.isIdentifier(member.object, { name: "JSON" }) &&
    resolveSemanticBindingState(state, member.object, "JSON") === undefined &&
    !semanticResolutionBlocked(state, member.object, "JSON") &&
    isUnmodifiedGlobalReference(node.callee, state, ["JSON", "parse"])
  )
    return { kind: "parse", method: "JSON.parse", resolution: "complete" };
  if (method === "parse" || method === "safeParse")
    return { kind: "parse", method, resolution: "partial" };
  if (method === "validate" || method === "assert" || method === "is")
    return { kind: "validate", method, resolution: "partial" };
  return null;
};

const requestMethod = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  state: JavaScriptSemanticAnalysisState,
): {
  readonly method: JavaScriptSemanticRequestOperation["method"];
  readonly builtinAuthority?: "candidate";
} | null => {
  if (t.isIdentifier(node.callee)) {
    const name = node.callee.name;
    const unbound =
      resolveSemanticBindingState(state, node.callee, name) === undefined &&
      !semanticResolutionBlocked(state, node.callee, name);
    const global = t.isNewExpression(node) ? "WebSocket" : "fetch";
    if (
      unbound &&
      name === global &&
      isUnmodifiedGlobalReference(node.callee, state, name)
    )
      return { method: global };
  }
  const identity = builtinDataEffectIdentity(node.callee, state, [
    "http",
    "https",
    "node:http",
    "node:https",
  ]);
  const method = identity?.path.length === 1 ? identity.path[0] : null;
  return method === "request" || method === "get"
    ? {
        method,
        ...(identity?.builtinAuthority === undefined
          ? {}
          : { builtinAuthority: identity.builtinAuthority }),
      }
    : null;
};

const requestFields = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  method: JavaScriptSemanticRequestOperation["method"],
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticRequestOperation["fields"] => {
  const candidate =
    method === "fetch" || method === "WebSocket"
      ? node.arguments[1]
      : t.isObjectExpression(node.arguments[0])
        ? node.arguments[0]
        : node.arguments[1];
  if (!t.isObjectExpression(candidate)) return [];
  return candidate.properties.flatMap((property) => {
    if (!t.isObjectProperty(property)) return [];
    // `{[key]: 1}` sends no knowable field name; reporting `key` would invent
    // a request field that may not exist.
    const name = semanticStaticPropertyKey(property.key, property.computed);
    if (name === null) return [];
    return [
      {
        name,
        sourceBindingId: t.isIdentifier(property.value)
          ? (resolveSemanticBindingState(
              state,
              property.value,
              property.value.name,
            )?.bindingId ?? null)
          : null,
      },
    ];
  });
};

/** Node's ClientRequest accepts only U+0021 through U+00FF in a path. */
const UNESCAPED_PATH_CHARACTER = /[^\u0021-\u00ff]/u;

interface HttpOptionProperty {
  readonly position: number;
  readonly getter: boolean;
  /** Undefined represents a getterless setter or its copied value. */
  readonly value: t.Node | undefined;
}
interface HttpOptionsView {
  readonly properties: ReadonlyMap<string, HttpOptionProperty>;
  readonly unknownPrototype: boolean;
}

/**
 * Read the options object's own descriptors once. The outer object and its
 * one-level literal spreads retain insertion order, but spread copies values
 * into data properties. Nested or unknown spreads stay unresolved.
 */
const httpOptionsView = (
  object: t.ObjectExpression,
  inheritedReadsMayChange: boolean,
): HttpOptionsView | undefined => {
  const frame = (object: t.ObjectExpression) => ({
    object,
    next: 0,
    position: 0,
    unknownPrototype: inheritedReadsMayChange,
    properties: new Map<string, HttpOptionProperty>(),
  });
  const pending = [frame(object)];
  const record = (
    target: (typeof pending)[number],
    name: string,
    getter: boolean,
    value: t.Node | undefined,
  ): void => {
    target.properties.set(name, {
      position: target.properties.get(name)?.position ?? target.position,
      getter,
      value,
    });
    target.position += 1;
  };
  while (pending.length > 0) {
    const current = pending[pending.length - 1]!;
    const property = current.object.properties[current.next++];
    if (property === undefined) {
      pending.pop();
      const parent = pending[pending.length - 1];
      if (parent === undefined) return current;
      // Only an effective getter executes when the completed source is copied.
      if ([...current.properties.values()].some((entry) => entry.getter))
        return undefined;
      for (const [name, entry] of current.properties)
        record(parent, name, false, entry.value);
      continue;
    }
    if (t.isSpreadElement(property)) {
      const source = unwrapJavaScriptExpression(property.argument).node;
      if (pending.length > 1 || !t.isObjectExpression(source)) return undefined;
      pending.push(frame(source));
      continue;
    }
    const name = semanticStaticPropertyKey(property.key, property.computed);
    if (name === null) return undefined;
    if (isObjectPrototypeSetter(property, name)) {
      if (!t.isObjectProperty(property)) return undefined;
      const value = unwrapJavaScriptExpression(property.value).node;
      if (t.isNullLiteral(value)) current.unknownPrototype = false;
      else if (primitiveOwnKeys(value) === null)
        current.unknownPrototype = true;
      continue;
    }
    if (t.isObjectMethod(property) && property.kind !== "method") {
      const getter =
        property.kind === "get" ||
        current.properties.get(name)?.getter === true;
      record(current, name, getter, undefined);
    } else record(current, name, false, objectDataPropertyValue(property));
  }
  return undefined;
};

const httpOptionNode = (
  options: HttpOptionsView,
  name: string,
): { readonly node: t.Node | undefined } | undefined => {
  const property = options.properties.get(name);
  if (property === undefined)
    return options.unknownPrototype ? undefined : { node: undefined };
  return property.getter ? undefined : { node: property.value };
};

const httpOptionLiteral = (
  options: HttpOptionsView,
  name: string,
):
  | { readonly known: false }
  | { readonly known: true; readonly value: unknown } => {
  const value = httpOptionNode(options, name);
  if (value === undefined) return { known: false };
  if (value.node === undefined) return { known: true, value: undefined };
  const literal = readExactJavaScriptLiteral(value.node);
  return literal.found
    ? { known: true, value: literal.value }
    : { known: false };
};

/** Node probes href/protocol/auth/path before copying an object argument. */
const httpObjectIsUrl = (options: HttpOptionsView): boolean | undefined => {
  for (const name of ["href", "protocol"]) {
    const value = httpOptionNode(options, name);
    if (value === undefined) return undefined;
    if (value.node === undefined) return false;
    const truthy = staticJavaScriptTruthiness(value.node);
    if (truthy === undefined) return undefined;
    if (!truthy) return false;
  }
  for (const name of ["auth", "path"]) {
    const value = httpOptionLiteral(options, name);
    if (!value.known) return undefined;
    if (value.value !== undefined) return false;
  }
  return true;
};

/** Select the Node overload before either validator interprets its fields. */
const httpRequestOptions = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  method: JavaScriptSemanticRequestOperation["method"],
  state: JavaScriptSemanticAnalysisState,
): HttpOptionsView | undefined => {
  if (method !== "get" && method !== "request") return undefined;
  const first = node.arguments[0];
  if (first === undefined || t.isSpreadElement(first)) return undefined;
  const input = unwrapJavaScriptExpression(first).node;
  const inheritedReadsMayChange =
    prototypeMutationMayPrecede(state, "Object", node) ||
    semanticOpaqueGlobalMayHaveChanged(node, state);
  // HTTPS first copies into an ordinary object, then ClientRequest probes it.
  if (
    inheritedReadsMayChange &&
    semanticDefaultHttpProtocol(node.callee, state) !== "http:"
  )
    return undefined;
  if (t.isObjectExpression(input)) {
    const view = httpOptionsView(input, inheritedReadsMayChange);
    if (view === undefined) return undefined;
    const url = httpObjectIsUrl(view);
    if (url === undefined) return undefined;
    if (!url) return view;
    // urlToHttpOptions reads more fields and copies the URL before argument 1.
    if (
      view.unknownPrototype ||
      [...view.properties.values()].some((p) => p.getter)
    )
      return undefined;
  } else if (
    !t.isStringLiteral(input) &&
    !t.isTemplateLiteral(input) &&
    !(
      t.isNewExpression(input) &&
      isIntrinsicGlobalReference(input.callee, state, "URL", input)
    )
  )
    return undefined;
  const second = node.arguments[1];
  if (second === undefined || t.isSpreadElement(second)) return undefined;
  const options = unwrapJavaScriptExpression(second).node;
  return t.isObjectExpression(options)
    ? httpOptionsView(options, inheritedReadsMayChange)
    : undefined;
};

/** A copied key keeps its insertion position; array indices enumerate first. */
const optionGetterPrecedesMember = (
  options: HttpOptionsView,
  member: string,
): boolean => {
  const orderOf = (
    name: string,
    property: HttpOptionProperty,
  ): readonly [number, number] => {
    const index = semanticArrayIndex(name);
    return index === null ? [1, property.position] : [0, index];
  };
  const before = (
    left: readonly [number, number],
    right: readonly [number, number],
  ) => (left[0] !== right[0] ? left[0] < right[0] : left[1] < right[1]);
  const target = options.properties.get(member);
  const targetOrder =
    target === undefined ? undefined : orderOf(member, target);
  return [...options.properties].some(
    ([name, property]) =>
      property.getter &&
      (targetOrder === undefined ||
        before(orderOf(name, property), targetOrder)),
  );
};

/** A known invalid copied path is refused before Node constructs a request. */
const rejectsHttpPathLiteral = (
  options: HttpOptionsView | undefined,
): boolean => {
  if (options === undefined || optionGetterPrecedesMember(options, "path"))
    return false;
  const literal = httpOptionLiteral(options, "path");
  return (
    literal.known &&
    typeof literal.value === "string" &&
    UNESCAPED_PATH_CHARACTER.test(literal.value)
  );
};
const requestEndpoint = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
): string | null =>
  t.isObjectExpression(node.arguments[0])
    ? null
    : literalString(node.arguments[0]);
