import * as t from "@babel/types";
import { knownCoverage } from "../coverageAccumulator.js";
import {
  bindingAssignmentMayPrecede,
  bindingInitializersMayPrecede,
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
} from "./javascriptAstValues.js";
import {
  recordSemanticValueLimit,
  resolveSemanticBindingState,
  semanticResolutionBlocked,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";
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
import { isUnmodifiedGlobalReference } from "./javascriptSemanticGlobalReference.js";
import { range } from "./javascriptStaticAnalysisHelpers.js";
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

/**
 * Whether an options literal carries a `method` Node refuses at the call site.
 *
 * `http`/`https` validate `options.method` before the request exists, so a literal outside the
 * token class throws `ERR_INVALID_HTTP_TOKEN` and no request is created. Measured on Node
 * 24.22.1: `{method: "BAD METHOD"}` throws, while `{method: "GET"}` and `{method: ""}`
 * construct a request.
 *
 * Only the options-only overload is decided here. Every other shape is left to the caller's
 * default of keeping the request, because each can put something else in slot 0:
 *
 * - A callable is the callback, and slot 1 is then unread:
 *   `http.request(() => {}, {method: "BAD METHOD"})` builds a GET.
 * - A falsy `https` head keeps the default options:
 *   `https.request(null, {method: "BAD METHOD"})` builds a GET.
 * - The `(url, options)` overload validates a later object, which this reader does not select.
 *
 * A literal with a getter or a spread is skipped too, because `Object.assign` may not copy the
 * syntactic value: `{get x() { this.method = "GET"; }, method: "BAD METHOD"}` builds a request.
 */
const rejectsHttpMethodLiteral = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  method: JavaScriptSemanticRequestOperation["method"],
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  // `fetch` and `WebSocket` are host globals that do not validate a token.
  if (method !== "get" && method !== "request") return false;
  const first = node.arguments[0];
  if (first === undefined || t.isSpreadElement(first)) return false;
  const firstValue = unwrapJavaScriptExpression(first).node;
  // The `(url, options)` overload validates the second argument. A string, a template or a
  // \`new URL\` proves that overload; anything else leaves slot 1 unselected.
  const urlTarget =
    t.isStringLiteral(firstValue) ||
    t.isTemplateLiteral(firstValue) ||
    (t.isNewExpression(firstValue) &&
      isUnmodifiedGlobalReference(firstValue.callee, state, "URL"));
  const second = node.arguments[1];
  const options = t.isObjectExpression(firstValue)
    ? firstValue
    : urlTarget && second !== undefined && !t.isSpreadElement(second)
      ? unwrapJavaScriptExpression(second).node
      : undefined;
  if (options === undefined || !t.isObjectExpression(options)) return false;
  // A getter or a spread can replace the member before Node reads it.
  if (
    options.properties.some(
      (property) =>
        t.isSpreadElement(property) ||
        (t.isObjectMethod(property) && property.kind !== "method"),
    )
  )
    return false;
  const lookup = staticObjectProperty(options, "method");
  if (lookup.status !== "explicit") return false;
  const literal = readExactJavaScriptLiteral(lookup.value);
  if (!literal.found || typeof literal.value !== "string") return false;
  return !HTTP_TOKEN.test(literal.value);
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
    if (rejectsHttpMethodLiteral(node, method, context.state)) return;
    // The same call validates its path, so an unescaped character throws before any
    // request exists.
    if (rejectsHttpPathLiteral(node, method, context.state)) return;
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
  let source = unwrapJavaScriptExpression(initializer.node).node;
  while (t.isAwaitExpression(source))
    source = unwrapJavaScriptExpression(source.argument).node;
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
      endpoint: soleWrite ? (uniqueRequest?.operation.endpoint ?? null) : null,
      fields: [],
      resolution: knownCoverage(
        soleWrite && !otherKinds,
        "ambiguous or multi-kind request write",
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

/**
 * The characters Node refuses in an `http.request` path.
 *
 * `checkInvalidHeaderChar` is not what runs here; the path goes through
 * `validatePath`/`ERR_UNESCAPED_CHARACTERS`. Measured on Node 24.22.1, the accepted range is
 * exactly `U+0021`-`U+00FF`: every ASCII code point was enumerated inside a literal path and
 * `0x00`-`0x20` are refused, and probing the upper bound refuses `U+0100` onward while
 * `U+007f`, `U+00a0`, `U+00e9` and `U+00ff` are accepted. So this is a closed range rather
 * than a list of known-bad characters, and it is Latin-1 rather than ASCII. A space is
 * refused: `path: "/a b"` throws while `"/a%20b"` connects. `U+0100` and above are refused,
 * so `path: "/aĀb"` throws too.
 */
const UNESCAPED_PATH_CHARACTER = /[^\u0021-\u00ff]/u;

/**
 * Whether a literal `options.path` makes `http.request` throw before any request exists.
 *
 * `http` and `https` validate the path before the request is built, so a literal carrying a
 * refused character throws `ERR_UNESCAPED_CHARACTERS` from the call itself. Measured on Node
 * 24.22.1, an empty path is accepted because Node treats `""` as "not given" and falls back
 * to `/`.
 */
/**
 * Whether a getter is copied before the last write of `member`.
 *
 * `Object.assign` walks a source in enumeration order, which is not source order: an
 * ECMAScript array index comes first, ascending, and a redefined key keeps its first insertion
 * position while its descriptor comes from the last write. A getter that enumerates before the
 * member therefore runs before the value is copied, so the syntactic value is not the runtime
 * one.
 */
/** Whether an object-literal entry is a getter accessor. */
const isGetterEntry = (entry: t.ObjectProperty | t.ObjectMethod): boolean =>
  t.isObjectMethod(entry) && entry.kind === "get";

const optionGetterPrecedesMember = (
  options: t.ObjectExpression,
  member: string,
): boolean => {
  const firstIndex = new Map<string, number>();
  const lastDescriptor = new Map<
    string,
    { readonly node: t.ObjectProperty | t.ObjectMethod }
  >();
  // An object literal merges `get x` and `set x` into one accessor descriptor, so a later
  // `set` entry does not remove the getter. Measured on Node 24.22.1,
  // `{get agent() { this.path = "/ok"; }, path: "/a b", set agent(_) {}}` constructs a request
  // because the getter still runs before `path` is copied.
  // A data entry replaces the descriptor, so the key is no longer a getter. A setter merges
  // with an existing getter instead of replacing it. Measured on Node 24.22.1,
  // `{get agent() {...}, path: "/a b", agent: null}` throws while the same literal with
  // `set agent(_) {}` in place of `agent: null` constructs a request.
  const recordAccessor = (
    entry: t.ObjectProperty | t.ObjectMethod,
    name: string,
  ): void => {
    if (isGetterEntry(entry)) getterKeys.add(name);
    else if (t.isObjectProperty(entry)) getterKeys.delete(name);
  };
  const getterKeys = new Set<string>();
  // Each key takes its own position, including the keys a spread contributes: giving every
  // spread member the spread's outer index loses the order a later redefinition keeps.
  // Measured on Node 24.22.1,
  // `http.request({...{agent: null, path: "/a b"}, get agent() { this.path = "/ok"; return false; }})`
  // constructs a request, because `agent` keeps the position the spread gave it.
  let position = 0;
  for (const property of options.properties) {
    if (t.isSpreadElement(property)) {
      // An object-literal spread contributes its own keys at this position, so it is walked
      // rather than treated as opaque. Measured on Node 24.22.1,
      // `http.request({...{host: "h"}, path: "/a b"})` throws `ERR_UNESCAPED_CHARACTERS`
      // because the spread materializes `host` as a data property and leaves no getter.
      const spread = unwrapJavaScriptExpression(property.argument).node;
      if (!t.isObjectExpression(spread)) return true;
      // A getter anywhere inside the spread still runs during the copy.
      if (
        spread.properties.some(
          (entry) => !t.isSpreadElement(entry) && isGetterEntry(entry),
        )
      )
        return true;
      for (const entry of spread.properties) {
        if (t.isSpreadElement(entry)) return true;
        const name = semanticStaticPropertyKey(entry.key, entry.computed);
        if (name === null) return true;
        // A `__proto__` entry in the spread source creates no own enumerable key, so it
        // contributes no member and must not record an accessor that would erase the
        // outer getter's fact. The outer loop applies the same owning predicate.
        if (isObjectPrototypeSetter(entry, name)) continue;
        if (!firstIndex.has(name)) firstIndex.set(name, position);
        lastDescriptor.set(name, { node: entry });
        recordAccessor(entry, name);
        position += 1;
      }
      continue;
    }
    const name = semanticStaticPropertyKey(property.key, property.computed);
    if (
      t.isObjectMethod(property) &&
      property.kind !== "method" &&
      property.computed &&
      !t.isStringLiteral(property.key)
    )
      return true;
    if (
      t.isObjectProperty(property) &&
      !property.computed &&
      (t.isIdentifier(property.key, { name: "__proto__" }) ||
        t.isStringLiteral(property.key, { value: "__proto__" }))
    )
      continue;
    // An unknown computed key may occupy any of the positions a later getter needs,
    // so the ordering is uncertain rather than the key absent: skipping it loses the
    // getter's place. Measured on Node 24.22.1,
    // `const key = "agent"; http.request({ [key]: null, path: "/a b", get agent() { this.path = "/ok"; return undefined; } })`
    // constructs a request with `/ok`, because the getter runs where the computed key
    // sits. The spread branch above already answers `true` for the same reason.
    if (name === null) return true;
    if (!firstIndex.has(name)) firstIndex.set(name, position);
    lastDescriptor.set(name, { node: property });
    recordAccessor(property, name);
    position += 1;
  }
  const orderOf = (name: string): readonly [number, number] => {
    const position = firstIndex.get(name) ?? Number.MAX_SAFE_INTEGER;
    const key = Number(name);
    return Number.isInteger(key) &&
      String(key) === name &&
      key >= 0 &&
      key < 2 ** 32 - 1
      ? [0, key]
      : [1, position];
  };
  const before = (
    left: readonly [number, number],
    right: readonly [number, number],
  ): boolean =>
    left[0] !== right[0] ? left[0] < right[0] : left[1] < right[1];
  let memberOrder: readonly [number, number] | undefined;
  let getterOrder: readonly [number, number] | undefined;
  for (const name of lastDescriptor.keys()) {
    const order = orderOf(name);
    if (
      getterKeys.has(name) &&
      (getterOrder === undefined || before(order, getterOrder))
    )
      getterOrder = order;
    if (name === member) memberOrder = order;
  }
  return (
    getterOrder !== undefined &&
    (memberOrder === undefined || before(getterOrder, memberOrder))
  );
};

const rejectsHttpPathLiteral = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  method: JavaScriptSemanticRequestOperation["method"],
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (method !== "get" && method !== "request") return false;
  const first = node.arguments[0];
  if (first === undefined) return false;
  const firstValue = unwrapJavaScriptExpression(first).node;
  // A non-object first argument is the options slot only for the `(url, options)`
  // overload. Measured on Node 24.22.1, `http.request(() => {}, {path: "/a b"})` builds a
  // request to `/` because `ClientRequest` reads the function as the callback and
  // replaces options with defaults, so the second object is never read. Only a string,
  // template or `new URL` target proves that overload.
  // `new URL` only proves the overload while \`URL\` is the untouched global. Measured on
  // Node 24.22.1, \`const URL = Function; http.request(new URL(), {path: "/a b"})\` treats the
  // function as the callback and builds the default \`/\` request, so the second object is
  // never read.
  const urlTarget =
    t.isStringLiteral(firstValue) ||
    t.isTemplateLiteral(firstValue) ||
    (t.isNewExpression(firstValue) &&
      isUnmodifiedGlobalReference(firstValue.callee, state, "URL"));
  const optionsIndex = t.isObjectExpression(firstValue)
    ? 0
    : urlTarget
      ? 1
      : -1;
  if (optionsIndex < 0) return false;
  // Only a spread at or before the options slot can move it. Measured on Node 24.22.1,
  // `http.request({path: "/a b"}, ...callbacks)` still throws ERR_UNESCAPED_CHARACTERS,
  // because expanding a later argument cannot change the object Node already picked.
  for (let index = 0; index <= optionsIndex; index++)
    if (
      index < node.arguments.length &&
      t.isSpreadElement(node.arguments[index]!)
    )
      return false;
  const options =
    optionsIndex === 0
      ? firstValue
      : unwrapJavaScriptExpression(node.arguments[1] ?? first).node;
  if (!t.isObjectExpression(options)) return false;
  // `ClientRequest` copies the options with `Object.assign`, so a getter enumerated before
  // `path` runs first and can rewrite the value that is then validated. Measured on Node
  // 24.22.1, `{get agent() { this.path = "/ok"; return undefined; }, path: "/a b"}` builds
  // a request while the same getter after `path` throws `ERR_UNESCAPED_CHARACTERS`.
  if (optionGetterPrecedesMember(options, "path")) return false;
  const lookup = staticObjectProperty(options, "path");
  if (lookup.status !== "explicit") return false;
  const literal = readExactJavaScriptLiteral(lookup.value);
  if (!literal.found || typeof literal.value !== "string") return false;
  return UNESCAPED_PATH_CHARACTER.test(literal.value);
};
const requestEndpoint = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
): string | null =>
  t.isObjectExpression(node.arguments[0])
    ? null
    : literalString(node.arguments[0]);
