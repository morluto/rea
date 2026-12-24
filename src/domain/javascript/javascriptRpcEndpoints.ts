import * as t from "@babel/types";

import {
  unwrapJavaScriptExpression,
  semanticStaticPropertyKey,
  semanticFinalObjectStringProperty,
} from "./javascriptAstValues.js";
import { calleeName } from "./javascriptStaticAnalysisHelpers.js";
import {
  semanticStableInitializer,
  type JavaScriptBindingIndex,
} from "./javascriptSemanticState.js";
import { createJavaScriptGraphqlScan } from "./javascriptGraphqlOperations.js";
import { completeSemanticSteps } from "./javascriptSemanticTraversal.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";

import type {
  JavaScriptRpcEndpoint,
  JavaScriptRpcScan,
} from "./javascriptRpcEndpoint.js";

const TRPC_HOOK_METHODS: ReadonlySet<string> = new Set([
  "useQuery",
  "useSuspenseQuery",
  "useInfiniteQuery",
  "useSuspenseInfiniteQuery",
  "usePrefetchQuery",
  "usePrefetchInfiniteQuery",
  "useMutation",
  "useSubscription",
  "queryOptions",
  "infiniteQueryOptions",
  "mutationOptions",
  "subscriptionOptions",
]);

const TRPC_REQUEST_METHODS: ReadonlySet<string> = new Set(["query", "mutate"]);
const TRPC_SUBSCRIPTION_CALLBACKS: ReadonlySet<string> = new Set([
  "onStarted",
  "onData",
  "onError",
  "onStopped",
  "onComplete",
  "onConnectionStateChange",
]);
const TRPC_CLIENT_FACTORIES: ReadonlySet<string> = new Set([
  "createTRPCClient",
  "createTRPCProxyClient",
]);
const TRPC_URL_FACTORIES: ReadonlySet<string> = new Set([
  "httpLink",
  "httpBatchLink",
  "httpBatchStreamLink",
  "unstable_httpBatchStreamLink",
  "httpSubscriptionLink",
  "unstable_httpSubscriptionLink",
  "createWSClient",
]);
const TRPC_SOURCE_MARKERS = ["TRPCClientError", "trpc-accept", "/trpc"];

const BROWSER_GLOBAL_NAMES: ReadonlySet<string> = new Set([
  "window",
  "self",
  "globalThis",
  "document",
  "navigator",
  "location",
  "history",
  "console",
  "performance",
  "screen",
  "top",
  "parent",
  "frames",
]);

const PROCEDURE_SEGMENT = /^[A-Za-z_$][\w$]*$/u;

interface MemberPath {
  readonly root: t.Node;
  readonly properties: readonly string[];
}

const memberPath = (callee: t.Node): MemberPath | undefined => {
  const reversed: string[] = [];
  let current: t.Node = callee;
  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    const property = semanticStaticPropertyKey(
      current.property,
      current.computed,
    );
    if (property === null || !PROCEDURE_SEGMENT.test(property))
      return undefined;
    reversed.push(property);
    current = current.object;
  }
  return { root: current, properties: reversed.reverse() };
};

const objectKeys = (node: t.Node | undefined): readonly string[] =>
  t.isObjectExpression(node)
    ? node.properties.flatMap((property) => {
        if (!t.isObjectProperty(property) && !t.isObjectMethod(property))
          return [];
        const key = semanticStaticPropertyKey(property.key, property.computed);
        return key === null ? [] : [key];
      })
    : [];

export const isJavaScriptRpcClientFactory = (node: t.Node): boolean => {
  const call = unwrapJavaScriptExpression(node).node;
  return (
    (t.isCallExpression(call) || t.isOptionalCallExpression(call)) &&
    TRPC_CLIENT_FACTORIES.has(calleeName(call.callee).split(".").pop() ?? "")
  );
};

const trpcLinkUrl = (
  node: t.CallExpression | t.OptionalCallExpression,
  index: JavaScriptBindingIndex,
): JavaScriptRpcEndpoint | undefined => {
  const name = calleeName(node.callee);
  const factory = name.slice(name.lastIndexOf(".") + 1);
  if (!TRPC_URL_FACTORIES.has(factory)) return undefined;
  const options = node.arguments[0];
  if (options === undefined) return undefined;
  const resolved = unwrapJavaScriptExpression(options).node;
  let object: t.ObjectExpression | undefined;
  if (t.isObjectExpression(resolved)) object = resolved;
  else if (t.isIdentifier(resolved)) {
    const binding = index.bindingForReferenceAt(resolved);
    if (
      binding === undefined ||
      binding.mutable ||
      binding.declarationKinds.size !== 1 ||
      !binding.declarationKinds.has("const")
    )
      return undefined;
    const initializer = semanticStableInitializer(binding, index.bindings);
    if (initializer === undefined || initializer.projection.length !== 0)
      return undefined;
    completeSemanticSteps(index.indexMemberMutationFactsSteps());
    const effects = index.effectsForReferenceAt(node, resolved);
    if (
      !semanticBindingAtRead(binding, resolved, index.bindings)
        .hasDefiniteInitializer ||
      !effects.memberEffectsIndexed ||
      effects.effects.some(
        ({ kind, timing }) =>
          timing !== "after" && (kind === "escape" || kind === "member-write"),
      )
    )
      return undefined;
    const initializerNode = unwrapJavaScriptExpression(initializer.node).node;
    if (!t.isObjectExpression(initializerNode)) return undefined;
    object = initializerNode;
  } else return undefined;
  const url = semanticFinalObjectStringProperty(object, "url");
  return url === undefined
    ? undefined
    : { value: url, mechanism: `trpc:link:${factory}` };
};

export const createJavaScriptRpcScan = (
  source: string,
  clientRoots: ReadonlySet<t.Node>,
  index: JavaScriptBindingIndex,
): JavaScriptRpcScan => {
  let marker: boolean | undefined;
  const hasMarker = (): boolean =>
    (marker ??= TRPC_SOURCE_MARKERS.some((value) => source.includes(value)));
  const graphql = createJavaScriptGraphqlScan(index);

  const procedure = (
    node: t.CallExpression | t.OptionalCallExpression,
  ): JavaScriptRpcEndpoint | undefined => {
    const path = memberPath(node.callee);
    if (path === undefined || t.isThisExpression(path.root)) return undefined;
    const bound = clientRoots.has(path.root);
    if (
      t.isIdentifier(path.root) &&
      BROWSER_GLOBAL_NAMES.has(path.root.name) &&
      index.bindingForReferenceAt(path.root) === undefined
    )
      return undefined;
    const method = path.properties[path.properties.length - 1];
    const segments = path.properties.slice(0, -1);
    const first = segments[0];
    if (method === undefined || first === undefined) return undefined;
    if (!bound && segments.includes("endpoints")) return undefined;
    const recognized = TRPC_HOOK_METHODS.has(method)
      ? true
      : TRPC_REQUEST_METHODS.has(method)
        ? bound || (segments.length >= 2 && hasMarker())
        : method === "subscribe" &&
          (bound || hasMarker()) &&
          objectKeys(node.arguments[1]).some((key) =>
            TRPC_SUBSCRIPTION_CALLBACKS.has(key),
          );
    return recognized
      ? { value: segments.join("."), mechanism: `trpc:procedure:${method}` }
      : undefined;
  };

  return {
    inspect: (node) => {
      if (t.isCallExpression(node) || t.isOptionalCallExpression(node))
        return trpcLinkUrl(node, index) ?? procedure(node);
      return graphql.inspect(node);
    },
    finish: graphql.finish,
  };
};
