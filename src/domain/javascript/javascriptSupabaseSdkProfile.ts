import * as t from "@babel/types";

import { uniqueSorted } from "../canonicalOrdering.js";
import { parseRecordedTransportUrl } from "../recordedTransportUrl.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import {
  semanticFinalObjectProperty,
  semanticFinalObjectStringProperty,
  semanticStaticPropertyKey,
  stringValue,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";
import {
  calleeName,
  range,
  sourceSlice,
} from "./javascriptStaticAnalysisHelpers.js";
import type {
  JavaScriptClientSdkEndpoint,
  JavaScriptClientSdkScan,
  JavaScriptSdkBindingEvidence,
  JavaScriptSdkClientSummary,
  JavaScriptSdkDeferredCall,
  JavaScriptSdkHttpMethod,
} from "./javascriptClientSdkTypes.js";

export const SUPABASE_SDK_PROFILE = "supabase-js";

const SUPABASE_PACKAGES = [
  "@supabase/supabase-js",
  "@supabase/ssr",
  "@supabase/auth-helpers-nextjs",
  "@supabase/auth-helpers-react",
  "@supabase/auth-helpers-remix",
  "@supabase/auth-helpers-sveltekit",
  "@supabase/postgrest-js",
  "@supabase/functions-js",
  "@supabase/storage-js",
] as const;

const SUPABASE_EXPLICIT_FACTORIES: ReadonlySet<string> = new Set([
  "createBrowserClient",
  "createServerClient",
  "createClientComponentClient",
  "createRouteHandlerClient",
  "createServerComponentClient",
  "createMiddlewareClient",
  "SupabaseClient",
]);

const SUPABASE_SOURCE_MARKERS = [
  "@supabase/supabase-js",
  "@supabase/ssr",
  "supabase-js",
  "PostgrestClient",
  "FunctionsClient",
  "StorageClient",
  "GoTrueClient",
  "SupabaseClient",
  "/rest/v1/rpc",
  "X-Client-Info",
] as const;

const NON_CLIENT_GLOBALS: ReadonlySet<string> = new Set([
  "Array",
  "Object",
  "Buffer",
  "Uint8Array",
  "Int8Array",
  "Uint16Array",
  "Int16Array",
  "Uint32Array",
  "Int32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "Uint8ClampedArray",
  "Float16Array",
  "Set",
  "Map",
  "WeakMap",
  "WeakSet",
  "Promise",
  "String",
  "Number",
  "Boolean",
  "Symbol",
  "BigInt",
  "URL",
  "Date",
  "Math",
  "JSON",
  "Reflect",
  "Proxy",
  "console",
  "window",
  "self",
  "globalThis",
  "document",
  "navigator",
  "location",
  "history",
  "performance",
  "screen",
]);

const NON_FACTORY_CALLEES: ReadonlySet<string> = new Set([
  "fetch",
  "URL",
  "Request",
  "Response",
  "WebSocket",
  "EventSource",
  "sendBeacon",
  "open",
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "request",
]);

const POSTGREST_OPERATIONS: ReadonlySet<string> = new Set([
  "select",
  "insert",
  "update",
  "upsert",
  "delete",
]);

const POSTGREST_COLUMN_FILTERS: ReadonlySet<string> = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "like",
  "ilike",
  "is",
  "in",
  "contains",
  "containedBy",
  "rangeGt",
  "rangeGte",
  "rangeLt",
  "rangeLte",
  "rangeAdjacent",
  "overlaps",
  "textSearch",
  "filter",
  "not",
  "order",
]);

const POSTGREST_CHAIN_MODIFIERS: ReadonlySet<string> = new Set([
  ...POSTGREST_OPERATIONS,
  ...POSTGREST_COLUMN_FILTERS,
  "match",
  "or",
  "limit",
  "range",
  "single",
  "maybeSingle",
  "csv",
  "returns",
  "throwOnError",
  "abortSignal",
  "overrideTypes",
  "explain",
  "rollback",
  "geojson",
]);

const STORAGE_METHOD_SPECS: Readonly<
  Record<
    string,
    {
      readonly method: JavaScriptSdkHttpMethod;
      readonly pathFor: (bucket: string, objectPath?: string) => string;
      readonly optionsArgIndex: number;
      readonly pathArgIndex?: number;
    }
  >
> = {
  upload: {
    method: "POST",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/${bucket}`
        : `/storage/v1/object/${bucket}/${objectPath}`,
    optionsArgIndex: 2,
    pathArgIndex: 0,
  },
  update: {
    method: "PUT",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/${bucket}`
        : `/storage/v1/object/${bucket}/${objectPath}`,
    optionsArgIndex: 2,
    pathArgIndex: 0,
  },
  download: {
    method: "GET",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/${bucket}`
        : `/storage/v1/object/${bucket}/${objectPath}`,
    optionsArgIndex: 1,
    pathArgIndex: 0,
  },
  getPublicUrl: {
    method: "GET",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/public/${bucket}`
        : `/storage/v1/object/public/${bucket}/${objectPath}`,
    optionsArgIndex: 1,
    pathArgIndex: 0,
  },
  list: {
    method: "POST",
    pathFor: (bucket) => `/storage/v1/object/list/${bucket}`,
    optionsArgIndex: 1,
  },
  remove: {
    method: "DELETE",
    pathFor: (bucket) => `/storage/v1/object/${bucket}`,
    optionsArgIndex: 1,
  },
  createSignedUrl: {
    method: "POST",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/sign/${bucket}`
        : `/storage/v1/object/sign/${bucket}/${objectPath}`,
    optionsArgIndex: 2,
    pathArgIndex: 0,
  },
  createSignedUrls: {
    method: "POST",
    pathFor: (bucket) => `/storage/v1/object/sign/${bucket}`,
    optionsArgIndex: 2,
  },
  createSignedUploadUrl: {
    method: "POST",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/upload/sign/${bucket}`
        : `/storage/v1/object/upload/sign/${bucket}/${objectPath}`,
    optionsArgIndex: 1,
    pathArgIndex: 0,
  },
  uploadToSignedUrl: {
    method: "PUT",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/upload/sign/${bucket}`
        : `/storage/v1/object/upload/sign/${bucket}/${objectPath}`,
    optionsArgIndex: 3,
    pathArgIndex: 0,
  },
  move: {
    method: "POST",
    pathFor: () => "/storage/v1/object/move",
    optionsArgIndex: 2,
  },
  copy: {
    method: "POST",
    pathFor: () => "/storage/v1/object/copy",
    optionsArgIndex: 2,
  },
  info: {
    method: "GET",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/info/authenticated/${bucket}`
        : `/storage/v1/object/info/authenticated/${bucket}/${objectPath}`,
    optionsArgIndex: 1,
    pathArgIndex: 0,
  },
  exists: {
    method: "HEAD",
    pathFor: (bucket, objectPath) =>
      objectPath === undefined
        ? `/storage/v1/object/${bucket}`
        : `/storage/v1/object/${bucket}/${objectPath}`,
    optionsArgIndex: 1,
    pathArgIndex: 0,
  },
};

const VALID_IDENTIFIER_TARGET = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;
const VALID_FUNCTION_TARGET = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const VALID_BUCKET_TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

interface ClientBindingFact {
  readonly explicitFactory: boolean;
  readonly origin: string | null;
}

type CallNode = t.CallExpression | t.OptionalCallExpression;

const isCallNode = (node: t.Node | null | undefined): node is CallNode =>
  node !== null &&
  node !== undefined &&
  (t.isCallExpression(node) || t.isOptionalCallExpression(node));

const isMemberNode = (
  node: t.Node | null | undefined,
): node is t.MemberExpression | t.OptionalMemberExpression =>
  node !== null &&
  node !== undefined &&
  (t.isMemberExpression(node) || t.isOptionalMemberExpression(node));

const isMinifiedName = (name: string): boolean => name.length <= 2;

const isSupabasePackage = (specifier: string): boolean =>
  SUPABASE_PACKAGES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
  );

const isRelativeModuleSpecifier = (specifier: string): boolean =>
  specifier.startsWith(".") || specifier.startsWith("/");

const isExternalForeignBinding = (
  binding: JavaScriptSemanticBindingState | undefined,
): boolean =>
  binding !== undefined &&
  binding.runtimeImport &&
  binding.directOrigins.length > 0 &&
  !binding.directOrigins.some(
    (origin) =>
      isSupabasePackage(origin.specifier) ||
      isRelativeModuleSpecifier(origin.specifier),
  );

/** Extract a clean HTTP(S) origin without credentials, path, or query. */
const extractHttpOrigin = (raw: string): string | undefined => {
  if (!/^https?:\/\//iu.test(raw)) return undefined;
  const parsed = parseRecordedTransportUrl(raw);
  if (parsed.origin === null || parsed.credentials !== null) return undefined;
  return parsed.origin;
};

/** Recognize a hosted Supabase project URL (excluding marketing/docs domains). */
const isHostedSupabaseOrigin = (origin: string): boolean => {
  try {
    const { hostname } = new URL(origin);
    return (
      /^[a-z0-9-]+\.supabase\.(?:co|in|red)$/iu.test(hostname) &&
      !hostname.startsWith("docs.") &&
      !hostname.startsWith("www.")
    );
  } catch {
    return false;
  }
};

const looksLikeSupabaseKey = (value: string | undefined): boolean =>
  value !== undefined &&
  (value.startsWith("eyJ") ||
    value.startsWith("sb_publishable_") ||
    value.startsWith("sb_secret_"));

const resolveLiteralString = (
  node: t.Node | null | undefined,
  index: JavaScriptBindingIndex,
  seen = new Set<string>(),
): string | undefined => {
  if (node === null || node === undefined) return undefined;
  const unwrapped = unwrapJavaScriptExpression(node).node;
  const literal = stringValue(unwrapped);
  if (literal !== undefined) return literal;
  if (!t.isIdentifier(unwrapped)) return undefined;
  const binding = resolveSemanticBindingState(
    index.bindings,
    unwrapped,
    unwrapped.name,
  );
  if (binding === undefined || seen.has(binding.bindingId)) return undefined;
  seen.add(binding.bindingId);
  const init = semanticStableInitializer(binding, index.bindings);
  if (init === undefined || init.projection.length !== 0) return undefined;
  return resolveLiteralString(init.node, index, seen);
};

const objectLiteralKeys = (node: t.Node | null | undefined): string[] => {
  if (node === null || node === undefined) return [];
  const unwrapped = unwrapJavaScriptExpression(node).node;
  if (!t.isObjectExpression(unwrapped)) return [];
  const keys: string[] = [];
  for (const property of unwrapped.properties) {
    if (!t.isObjectProperty(property) && !t.isObjectMethod(property)) continue;
    const key = semanticStaticPropertyKey(property.key, property.computed);
    if (key !== null) keys.push(key);
  }
  return keys;
};

const payloadKeys = (node: t.Node | null | undefined): string[] => {
  if (node === null || node === undefined) return [];
  const unwrapped = unwrapJavaScriptExpression(node).node;
  if (t.isObjectExpression(unwrapped)) return objectLiteralKeys(unwrapped);
  if (t.isArrayExpression(unwrapped)) {
    const keys: string[] = [];
    for (const element of unwrapped.elements) {
      if (element !== null && t.isNode(element) && !t.isSpreadElement(element))
        keys.push(...objectLiteralKeys(element));
    }
    return keys;
  }
  return [];
};

const resolveObjectExpression = (
  node: t.Node | null | undefined,
  index: JavaScriptBindingIndex,
  seen = new Set<string>(),
): t.ObjectExpression | undefined => {
  if (node === null || node === undefined) return undefined;
  const unwrapped = unwrapJavaScriptExpression(node).node;
  if (t.isObjectExpression(unwrapped)) return unwrapped;
  if (!t.isIdentifier(unwrapped)) return undefined;
  const binding = resolveSemanticBindingState(
    index.bindings,
    unwrapped,
    unwrapped.name,
  );
  if (binding === undefined || seen.has(binding.bindingId)) return undefined;
  seen.add(binding.bindingId);
  const init = semanticStableInitializer(binding, index.bindings);
  if (init === undefined || init.projection.length !== 0) return undefined;
  return resolveObjectExpression(init.node, index, seen);
};

const isExplicitNullish = (node: t.Node): boolean =>
  t.isNullLiteral(node) || (t.isIdentifier(node) && node.name === "undefined");

const hasDynamicObjectProperties = (obj: t.ObjectExpression): boolean =>
  obj.properties.some(
    (property) =>
      t.isSpreadElement(property) ||
      ((t.isObjectProperty(property) || t.isObjectMethod(property)) &&
        semanticStaticPropertyKey(property.key, property.computed) === null),
  );

const resolveLiteralBoolean = (
  node: t.Node | null | undefined,
  index: JavaScriptBindingIndex,
  seen = new Set<string>(),
): boolean | undefined => {
  if (node === null || node === undefined) return undefined;
  const unwrapped = unwrapJavaScriptExpression(node).node;
  if (t.isBooleanLiteral(unwrapped)) return unwrapped.value;
  if (!t.isIdentifier(unwrapped)) return undefined;
  const binding = resolveSemanticBindingState(
    index.bindings,
    unwrapped,
    unwrapped.name,
  );
  if (binding === undefined || seen.has(binding.bindingId)) return undefined;
  seen.add(binding.bindingId);
  const init = semanticStableInitializer(binding, index.bindings);
  if (init === undefined || init.projection.length !== 0) return undefined;
  return resolveLiteralBoolean(init.node, index, seen);
};

const resolveBooleanOption = (
  optionsObj: t.ObjectExpression,
  key: string,
  hasDynamic: boolean,
  index: JavaScriptBindingIndex,
):
  | { readonly known: true; readonly value: boolean | undefined }
  | { readonly known: false } => {
  const valueNode = semanticFinalObjectProperty(optionsObj, key);
  if (valueNode === undefined) {
    return hasDynamic ? { known: false } : { known: true, value: undefined };
  }
  const unwrapped = unwrapJavaScriptExpression(valueNode).node;
  if (isExplicitNullish(unwrapped)) return { known: true, value: undefined };
  const literal = resolveLiteralBoolean(unwrapped, index);
  return literal === undefined
    ? { known: false }
    : { known: true, value: literal };
};

const resolveSelectMethod = (
  optionsNode: t.Node | undefined,
  index: JavaScriptBindingIndex,
): JavaScriptSdkHttpMethod | undefined => {
  if (optionsNode === undefined) return "GET";
  if (isExplicitNullish(unwrapJavaScriptExpression(optionsNode).node))
    return "GET";
  const optionsObj = resolveObjectExpression(optionsNode, index);
  if (optionsObj === undefined) return undefined;
  const head = resolveBooleanOption(
    optionsObj,
    "head",
    hasDynamicObjectProperties(optionsObj),
    index,
  );
  if (!head.known) return undefined;
  return head.value === true ? "HEAD" : "GET";
};

const resolveRpcMethod = (
  optionsNode: t.Node | undefined,
  index: JavaScriptBindingIndex,
): JavaScriptSdkHttpMethod | undefined => {
  if (optionsNode === undefined) return "POST";
  if (isExplicitNullish(unwrapJavaScriptExpression(optionsNode).node))
    return "POST";
  const optionsObj = resolveObjectExpression(optionsNode, index);
  if (optionsObj === undefined) return undefined;
  const hasDynamic = hasDynamicObjectProperties(optionsObj);
  const head = resolveBooleanOption(optionsObj, "head", hasDynamic, index);
  const get = resolveBooleanOption(optionsObj, "get", hasDynamic, index);
  if (head.known && head.value === true) return "HEAD";
  if (!head.known) return undefined;
  if (get.known && get.value === true) return "GET";
  if (!get.known) return undefined;
  return "POST";
};

const resolveInvokeMethod = (
  optionsNode: t.Node | undefined,
  index: JavaScriptBindingIndex,
): JavaScriptSdkHttpMethod | undefined => {
  if (optionsNode === undefined) return "POST";
  if (isExplicitNullish(unwrapJavaScriptExpression(optionsNode).node))
    return "POST";
  const optionsObj = resolveObjectExpression(optionsNode, index);
  if (optionsObj === undefined) return undefined;
  const hasDynamic = hasDynamicObjectProperties(optionsObj);
  const methodProp = semanticFinalObjectProperty(optionsObj, "method");
  if (methodProp === undefined) return hasDynamic ? undefined : "POST";
  const unwrapped = unwrapJavaScriptExpression(methodProp).node;
  if (isExplicitNullish(unwrapped)) return "POST";
  const literal = resolveLiteralString(unwrapped, index)?.toUpperCase();
  if (literal !== undefined && HTTP_METHODS.has(literal))
    return literal as JavaScriptSdkHttpMethod;
  return undefined;
};

const extractInvokeBodyKeys = (
  optionsNode: t.Node | undefined,
  index: JavaScriptBindingIndex,
): string[] => {
  const options = resolveObjectExpression(optionsNode, index);
  if (options === undefined) return [];
  const body = semanticFinalObjectProperty(options, "body");
  if (body === undefined) return [];
  const resolvedBody = resolveObjectExpression(body, index);
  if (resolvedBody !== undefined) return objectLiteralKeys(resolvedBody);
  const unwrapped = unwrapJavaScriptExpression(body).node;
  if (
    isCallNode(unwrapped) &&
    calleeName(unwrapped.callee) === "JSON.stringify"
  ) {
    const argObj = resolveObjectExpression(unwrapped.arguments[0], index);
    return objectLiteralKeys(argObj ?? unwrapped.arguments[0]);
  }
  return [];
};

const normalizeObjectPath = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const stripped = raw.replace(/^\/+/u, "");
  if (
    stripped.length === 0 ||
    /\s/u.test(stripped) ||
    stripped.includes("?") ||
    stripped.includes("#") ||
    stripped.includes("..")
  )
    return undefined;
  return stripped;
};

const receiverName = (node: t.Node): string | undefined => {
  const unwrapped = unwrapJavaScriptExpression(node).node;
  if (t.isIdentifier(unwrapped)) return unwrapped.name;
  if (isMemberNode(unwrapped)) {
    const name = calleeName(unwrapped);
    return name.length > 0 ? name : undefined;
  }
  return undefined;
};

const isExcludedGlobalReceiver = (
  node: t.Node,
  index: JavaScriptBindingIndex,
): boolean => {
  const unwrapped = unwrapJavaScriptExpression(node).node;
  return (
    t.isIdentifier(unwrapped) &&
    NON_CLIENT_GLOBALS.has(unwrapped.name) &&
    index.bindingForReferenceAt(unwrapped) === undefined
  );
};

interface ChainStep {
  readonly call: CallNode;
  readonly method: string;
}

/** Collect a fluent method call chain from innermost call outward. */
const collectCallChain = (
  outermost: CallNode,
): { readonly root: t.Node; readonly steps: readonly ChainStep[] } => {
  const reversed: ChainStep[] = [];
  let current: t.Node = outermost;
  while (isCallNode(current)) {
    const callee: t.Node = unwrapJavaScriptExpression(current.callee).node;
    if (!isMemberNode(callee)) break;
    const method = semanticStaticPropertyKey(callee.property, callee.computed);
    if (method === null) break;
    reversed.push({ call: current, method });
    current = unwrapJavaScriptExpression(callee.object).node;
  }
  return { root: current, steps: reversed.reverse() };
};

const PROMISE_TERMINATORS: ReadonlySet<string> = new Set([
  "then",
  "catch",
  "finally",
]);

/** Whether `node` is the object of an enclosing chained call (`node.next(...)`), stopping before Promise `.then/.catch/.finally`. */
const isInnerChainedCall = (
  node: CallNode,
  parents: { get(node: t.Node): t.Node | undefined },
): boolean => {
  let current: t.Node = node;
  let parent = parents.get(current);
  while (
    parent !== undefined &&
    unwrapJavaScriptExpression(parent).node === current
  ) {
    current = parent;
    parent = parents.get(current);
  }
  if (!isMemberNode(parent) || parent.object !== current) return false;
  const call = parents.get(parent);
  if (!isCallNode(call) || call.callee !== parent) return false;
  const nextMethod = semanticStaticPropertyKey(
    parent.property,
    parent.computed,
  );
  return nextMethod === null || !PROMISE_TERMINATORS.has(nextMethod);
};

/** Inspect whether a call/new expression constructs a Supabase client. */
const classifyClientFactoryCall = (
  node: t.Node,
  index: JavaScriptBindingIndex,
  foreignBindings: ReadonlySet<string>,
): ClientBindingFact | undefined => {
  const unwrapped = unwrapJavaScriptExpression(node).node;
  if (!isCallNode(unwrapped) && !t.isNewExpression(unwrapped)) return undefined;
  const name = calleeName(unwrapped.callee);
  const shortName = name.slice(name.lastIndexOf(".") + 1);
  if (NON_FACTORY_CALLEES.has(shortName)) return undefined;

  // Reject factories whose callee or root object belongs to a foreign package.
  const calleeNode = unwrapJavaScriptExpression(unwrapped.callee).node;
  const calleeRoot = isMemberNode(calleeNode)
    ? unwrapJavaScriptExpression(calleeNode.object).node
    : calleeNode;
  const calleeBinding = t.isIdentifier(calleeRoot)
    ? resolveSemanticBindingState(index.bindings, calleeRoot, calleeRoot.name)
    : undefined;
  if (
    calleeBinding !== undefined &&
    (foreignBindings.has(calleeBinding.bindingId) ||
      isExternalForeignBinding(calleeBinding))
  )
    return undefined;

  const firstArg = resolveLiteralString(unwrapped.arguments[0], index);
  const secondArg = resolveLiteralString(unwrapped.arguments[1], index);
  const literalOrigin =
    firstArg === undefined ? undefined : extractHttpOrigin(firstArg);
  const hostedOrigin =
    literalOrigin !== undefined && isHostedSupabaseOrigin(literalOrigin);

  const importedFromSupabase =
    calleeBinding?.directOrigins.some((origin) =>
      isSupabasePackage(origin.specifier),
    ) === true;

  if (importedFromSupabase || SUPABASE_EXPLICIT_FACTORIES.has(shortName)) {
    return { explicitFactory: true, origin: literalOrigin ?? null };
  }
  if (shortName === "createClient") {
    if (hostedOrigin || looksLikeSupabaseKey(secondArg))
      return { explicitFactory: true, origin: literalOrigin ?? null };
    return undefined;
  }
  // Minified factory call: Ve("https://<ref>.supabase.co", "eyJ...")
  if (
    hostedOrigin &&
    (unwrapped.arguments.length >= 2 || looksLikeSupabaseKey(secondArg))
  ) {
    return { explicitFactory: false, origin: literalOrigin };
  }
  return undefined;
};

interface ReceiverResolution {
  readonly binding?: JavaScriptSemanticBindingState;
  readonly client?: ClientBindingFact;
  readonly foreign?: boolean;
  readonly importSpecifier?: string;
  readonly importedName?: string;
  readonly name?: string;
  readonly mentionsSupabase: boolean;
}

/** Build the supabase-js client SDK profile scanner for one parsed source. */
export const createSupabaseSdkScan = (
  source: string,
  index: JavaScriptBindingIndex,
): JavaScriptClientSdkScan => {
  const hasSourceMarker = SUPABASE_SOURCE_MARKERS.some((marker) =>
    source.includes(marker),
  );
  const discoveredOrigins = new Set<string>();
  const foreignBindings = new Set<string>();
  const clientBindings = new Map<string, ClientBindingFact>();
  const exportedClients = new Map<string, string | null>();
  const rawCalls: CallNode[] = [];

  for (const binding of index.bindings.bindingsById.values()) {
    if (isExternalForeignBinding(binding))
      foreignBindings.add(binding.bindingId);
  }
  for (let pass = 0; pass < 3; pass += 1) {
    for (const binding of index.bindings.bindingsById.values()) {
      if (foreignBindings.has(binding.bindingId)) continue;
      const init = semanticStableInitializer(binding, index.bindings);
      if (init === undefined || init.projection.length !== 0) continue;
      const unwrapped = unwrapJavaScriptExpression(init.node).node;
      if (t.isIdentifier(unwrapped)) {
        const target = resolveSemanticBindingState(
          index.bindings,
          unwrapped,
          unwrapped.name,
        );
        if (target !== undefined && foreignBindings.has(target.bindingId))
          foreignBindings.add(binding.bindingId);
        continue;
      }
      if (isCallNode(unwrapped) || t.isNewExpression(unwrapped)) {
        const calleeNode = unwrapJavaScriptExpression(unwrapped.callee).node;
        const calleeRoot = isMemberNode(calleeNode)
          ? unwrapJavaScriptExpression(calleeNode.object).node
          : calleeNode;
        if (t.isIdentifier(calleeRoot)) {
          const calleeBinding = resolveSemanticBindingState(
            index.bindings,
            calleeRoot,
            calleeRoot.name,
          );
          if (
            calleeBinding !== undefined &&
            foreignBindings.has(calleeBinding.bindingId)
          )
            foreignBindings.add(binding.bindingId);
        }
      }
    }
  }

  const registerClientBinding = (
    bindingId: string,
    fact: ClientBindingFact,
  ): void => {
    const existing = clientBindings.get(bindingId);
    if (existing !== undefined) {
      clientBindings.set(bindingId, {
        explicitFactory: existing.explicitFactory || fact.explicitFactory,
        origin: existing.origin ?? fact.origin,
      });
    } else {
      clientBindings.set(bindingId, fact);
    }
    if (fact.origin !== null) discoveredOrigins.add(fact.origin);
  };

  // Pre-index client bindings from semantic binding initializers.
  for (const binding of index.bindings.bindingsById.values()) {
    if (foreignBindings.has(binding.bindingId)) continue;
    const init = semanticStableInitializer(binding, index.bindings);
    if (init === undefined || init.projection.length !== 0) continue;
    const factory = classifyClientFactoryCall(
      init.node,
      index,
      foreignBindings,
    );
    if (factory !== undefined)
      registerClientBinding(binding.bindingId, factory);
  }
  // Propagate simple local aliases (const db = supabase).
  for (let pass = 0; pass < 3; pass += 1) {
    for (const binding of index.bindings.bindingsById.values()) {
      if (
        foreignBindings.has(binding.bindingId) ||
        clientBindings.has(binding.bindingId)
      )
        continue;
      const init = semanticStableInitializer(binding, index.bindings);
      if (init === undefined || init.projection.length !== 0) continue;
      const target = unwrapJavaScriptExpression(init.node).node;
      if (!t.isIdentifier(target)) continue;
      const targetBinding = resolveSemanticBindingState(
        index.bindings,
        target,
        target.name,
      );
      if (targetBinding === undefined) continue;
      const fact = clientBindings.get(targetBinding.bindingId);
      if (fact !== undefined) registerClientBinding(binding.bindingId, fact);
    }
  }

  const recordExport = (name: string, origin: string | null): void => {
    const existing = exportedClients.get(name);
    if (existing === undefined || existing === null)
      exportedClients.set(name, origin);
  };

  const resolveBindingClient = (
    node: t.Node,
  ): ClientBindingFact | undefined => {
    const unwrapped = unwrapJavaScriptExpression(node).node;
    const direct = classifyClientFactoryCall(unwrapped, index, foreignBindings);
    if (direct !== undefined) return direct;
    if (!t.isIdentifier(unwrapped)) return undefined;
    const binding = resolveSemanticBindingState(
      index.bindings,
      unwrapped,
      unwrapped.name,
    );
    return binding === undefined
      ? undefined
      : clientBindings.get(binding.bindingId);
  };

  const inspectExports = (node: t.Node): void => {
    if (t.isExportNamedDeclaration(node)) {
      if (t.isVariableDeclaration(node.declaration)) {
        for (const declarator of node.declaration.declarations) {
          if (!t.isIdentifier(declarator.id)) continue;
          const fact = resolveBindingClient(declarator.id);
          if (fact !== undefined) recordExport(declarator.id.name, fact.origin);
        }
      }
      for (const spec of node.specifiers) {
        if (!t.isExportSpecifier(spec)) continue;
        const fact = resolveBindingClient(spec.local);
        if (fact === undefined) continue;
        const exported = t.isIdentifier(spec.exported)
          ? spec.exported.name
          : spec.exported.value;
        recordExport(exported, fact.origin);
      }
      return;
    }
    if (t.isExportDefaultDeclaration(node)) {
      const fact = resolveBindingClient(node.declaration);
      if (fact !== undefined) recordExport("default", fact.origin);
      return;
    }
    if (t.isAssignmentExpression(node) && node.operator === "=") {
      const left = unwrapJavaScriptExpression(node.left).node;
      if (!isMemberNode(left)) return;
      const leftName = calleeName(left);
      const fact = resolveBindingClient(node.right);
      if (fact === undefined) return;
      if (leftName === "module.exports") recordExport("default", fact.origin);
      else if (leftName.startsWith("exports."))
        recordExport(leftName.slice("exports.".length), fact.origin);
      else if (leftName.startsWith("module.exports."))
        recordExport(leftName.slice("module.exports.".length), fact.origin);
    }
  };

  const isForeignNode = (node: t.Node): boolean => {
    const unwrapped = unwrapJavaScriptExpression(node).node;
    if (t.isIdentifier(unwrapped)) {
      const binding = resolveSemanticBindingState(
        index.bindings,
        unwrapped,
        unwrapped.name,
      );
      return (
        binding !== undefined &&
        (foreignBindings.has(binding.bindingId) ||
          isExternalForeignBinding(binding))
      );
    }
    if (isCallNode(unwrapped) || t.isNewExpression(unwrapped)) {
      const calleeNode = unwrapJavaScriptExpression(unwrapped.callee).node;
      const calleeRoot = isMemberNode(calleeNode)
        ? unwrapJavaScriptExpression(calleeNode.object).node
        : calleeNode;
      if (t.isIdentifier(calleeRoot)) {
        const calleeBinding = resolveSemanticBindingState(
          index.bindings,
          calleeRoot,
          calleeRoot.name,
        );
        return (
          calleeBinding !== undefined &&
          (foreignBindings.has(calleeBinding.bindingId) ||
            isExternalForeignBinding(calleeBinding))
        );
      }
    }
    return false;
  };

  const resolveReceiver = (node: t.Node): ReceiverResolution => {
    const unwrapped = unwrapJavaScriptExpression(node).node;
    const name = receiverName(unwrapped);
    if (isForeignNode(unwrapped)) {
      return {
        foreign: true,
        ...(name === undefined ? {} : { name }),
        mentionsSupabase: false,
      };
    }
    const mentionsSupabase =
      name !== undefined && name.toLowerCase().includes("supabase");
    const directFactory = classifyClientFactoryCall(
      unwrapped,
      index,
      foreignBindings,
    );
    if (directFactory !== undefined) {
      return {
        client: directFactory,
        ...(name === undefined ? {} : { name }),
        mentionsSupabase,
      };
    }
    if (!t.isIdentifier(unwrapped)) {
      return {
        ...(name === undefined ? {} : { name }),
        mentionsSupabase,
      };
    }
    const binding = resolveSemanticBindingState(
      index.bindings,
      unwrapped,
      unwrapped.name,
    );
    const client =
      binding === undefined ? undefined : clientBindings.get(binding.bindingId);
    const origin = binding?.directOrigins[0];
    const importSpecifier =
      origin !== undefined && binding?.runtimeImport === true
        ? origin.specifier
        : undefined;
    const importedName =
      importSpecifier !== undefined && origin !== undefined
        ? (origin.importedPath[0] ?? "*")
        : undefined;
    return {
      ...(binding === undefined ? {} : { binding }),
      ...(client === undefined ? {} : { client }),
      ...(importSpecifier === undefined ? {} : { importSpecifier }),
      ...(importedName === undefined ? {} : { importedName }),
      ...(name === undefined ? {} : { name }),
      mentionsSupabase,
    };
  };

  return {
    inspect: (node) => {
      inspectExports(node);
      if (t.isStringLiteral(node)) {
        const origin = extractHttpOrigin(node.value);
        if (origin !== undefined && isHostedSupabaseOrigin(origin))
          discoveredOrigins.add(origin);
        return;
      }
      if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
        const raw = node.quasis[0]?.value.cooked;
        if (typeof raw === "string") {
          const origin = extractHttpOrigin(raw);
          if (origin !== undefined && isHostedSupabaseOrigin(origin))
            discoveredOrigins.add(origin);
        }
        return;
      }
      if (isCallNode(node)) {
        // Also collect literal origins from standalone createClient(...) calls.
        const factory = classifyClientFactoryCall(node, index, foreignBindings);
        if (factory !== undefined && factory.origin !== null)
          discoveredOrigins.add(factory.origin);
        if (!isInnerChainedCall(node, index.bindings.parentsByNode))
          rawCalls.push(node);
      }
    },
    finish: () => {
      const uniqueOrigin =
        discoveredOrigins.size === 1 ? [...discoveredOrigins][0]! : null;
      const corroboratedReceivers = new Set<string>();
      const endpoints: JavaScriptClientSdkEndpoint[] = [];
      const pendingCalls: {
        readonly call: CallNode;
        readonly path: string;
        readonly mechanism: string;
        readonly targetName: string;
        readonly method: JavaScriptSdkHttpMethod | undefined;
        readonly argumentKeys: readonly string[];
        readonly receiver: ReceiverResolution;
      }[] = [];

      const receiverKey = (resolution: ReceiverResolution): string | null =>
        resolution.binding?.bindingId ?? resolution.name ?? null;

      const buildEvidence = (
        resolution: ReceiverResolution,
        origin: string | null,
        basisOverride?: JavaScriptSdkBindingEvidence["basis"],
      ): JavaScriptSdkBindingEvidence => {
        const hasFactory = resolution.client !== undefined;
        const factoryExplicit = resolution.client?.explicitFactory === true;
        const minified =
          resolution.name !== undefined && isMinifiedName(resolution.name);
        const state: "observed" | "inferred" =
          factoryExplicit && !minified ? "observed" : "inferred";
        const basis: JavaScriptSdkBindingEvidence["basis"] =
          basisOverride ??
          (hasFactory
            ? "client-factory-binding"
            : resolution.importSpecifier !== undefined
              ? "imported-client-binding"
              : "sdk-call-shape");
        const originSource: JavaScriptSdkBindingEvidence["origin_source"] =
          resolution.client?.origin !== null &&
          resolution.client?.origin !== undefined
            ? "literal-factory"
            : origin !== null
              ? "bundle-literal"
              : "unknown";
        return {
          state,
          basis,
          ...(resolution.name === undefined
            ? {}
            : { receiver: resolution.name }),
          ...(resolution.importSpecifier === undefined
            ? {}
            : { import_specifier: resolution.importSpecifier }),
          ...(resolution.importedName === undefined
            ? {}
            : { imported_name: resolution.importedName }),
          origin_source: originSource,
        };
      };

      const withOrigin = (
        path: string,
        resolution: ReceiverResolution,
      ): { readonly value: string; readonly origin: string | null } => {
        // When a local factory exists, keep its resolved origin (including explicit null)
        // instead of falling back to another client's literal project URL.
        const origin =
          resolution.client !== undefined
            ? resolution.client.origin
            : uniqueOrigin;
        return {
          value: origin === null ? path : `${origin}${path}`,
          origin,
        };
      };

      const markCorroborated = (resolution: ReceiverResolution): void => {
        const key = receiverKey(resolution);
        if (key !== null) corroboratedReceivers.add(key);
      };

      const hasLocalReceiverEvidence = (
        resolution: ReceiverResolution,
      ): boolean => {
        const key = receiverKey(resolution);
        return (
          resolution.client !== undefined ||
          resolution.mentionsSupabase ||
          (resolution.importSpecifier !== undefined &&
            isSupabasePackage(resolution.importSpecifier)) ||
          (key !== null && corroboratedReceivers.has(key))
        );
      };

      for (const outermost of rawCalls) {
        const { root, steps } = collectCallChain(outermost);
        if (steps.length === 0) continue;
        if (isExcludedGlobalReceiver(root, index)) continue;

        // Pattern 1: client.functions.invoke("<name>", { body, method })
        const firstStep = steps[0]!;
        if (firstStep.method === "invoke") {
          const unwrappedRoot = unwrapJavaScriptExpression(root).node;
          if (
            isMemberNode(unwrappedRoot) &&
            semanticStaticPropertyKey(
              unwrappedRoot.property,
              unwrappedRoot.computed,
            ) === "functions"
          ) {
            const clientRoot = unwrapJavaScriptExpression(
              unwrappedRoot.object,
            ).node;
            if (!isExcludedGlobalReceiver(clientRoot, index)) {
              const fnName = resolveLiteralString(
                firstStep.call.arguments[0],
                index,
              );
              if (fnName !== undefined && VALID_FUNCTION_TARGET.test(fnName)) {
                const resolution = resolveReceiver(clientRoot);
                if (!resolution.foreign) {
                  markCorroborated(resolution);
                  const opts = firstStep.call.arguments[1];
                  const method = resolveInvokeMethod(opts, index);
                  const argumentKeys = uniqueSorted(
                    extractInvokeBodyKeys(opts, index),
                  );
                  const { value, origin } = withOrigin(
                    `/functions/v1/${fnName}`,
                    resolution,
                  );
                  endpoints.push({
                    node: firstStep.call,
                    value,
                    mechanism: `sdk:${SUPABASE_SDK_PROFILE}:functions.invoke`,
                    sdk_profile: SUPABASE_SDK_PROFILE,
                    ...(method === undefined ? {} : { method }),
                    target_name: fnName,
                    ...(argumentKeys.length === 0
                      ? {}
                      : { argument_keys: argumentKeys }),
                    binding_evidence: buildEvidence(resolution, origin),
                  });
                }
              }
            }
            continue;
          }
        }

        // Pattern 2: client.storage.from("<bucket>").<storageMethod>(...)
        if (firstStep.method === "from") {
          const unwrappedRoot = unwrapJavaScriptExpression(root).node;
          if (
            isMemberNode(unwrappedRoot) &&
            semanticStaticPropertyKey(
              unwrappedRoot.property,
              unwrappedRoot.computed,
            ) === "storage"
          ) {
            const clientRoot = unwrapJavaScriptExpression(
              unwrappedRoot.object,
            ).node;
            if (!isExcludedGlobalReceiver(clientRoot, index)) {
              const bucket = resolveLiteralString(
                firstStep.call.arguments[0],
                index,
              );
              if (bucket !== undefined && VALID_BUCKET_TARGET.test(bucket)) {
                const resolution = resolveReceiver(clientRoot);
                if (!resolution.foreign) {
                  const opStep = steps[1];
                  const spec =
                    opStep === undefined
                      ? undefined
                      : STORAGE_METHOD_SPECS[opStep.method];
                  if (
                    spec !== undefined ||
                    hasLocalReceiverEvidence(resolution)
                  ) {
                    markCorroborated(resolution);
                    let path: string;
                    let isPartial = false;
                    if (spec === undefined) {
                      path = `/storage/v1/object/${bucket}`;
                      isPartial = true;
                    } else if (spec.pathArgIndex !== undefined) {
                      const pathArgNode =
                        opStep?.call.arguments[spec.pathArgIndex];
                      const rawObjectPath = resolveLiteralString(
                        pathArgNode,
                        index,
                      );
                      const objectPath = normalizeObjectPath(rawObjectPath);
                      if (objectPath !== undefined) {
                        path = spec.pathFor(bucket, objectPath);
                      } else {
                        const rawExpr =
                          pathArgNode !== undefined && t.isNode(pathArgNode)
                            ? sourceSlice(source, pathArgNode).trim()
                            : "";
                        const placeholder =
                          rawExpr.length > 0 ? `\${${rawExpr}}` : "${path}";
                        path = spec.pathFor(bucket, placeholder);
                        isPartial = true;
                      }
                    } else {
                      path = spec.pathFor(bucket);
                    }
                    const resolvedOpts =
                      spec !== undefined && opStep !== undefined
                        ? resolveObjectExpression(
                            opStep.call.arguments[spec.optionsArgIndex],
                            index,
                          )
                        : undefined;
                    const optKeys = uniqueSorted(
                      objectLiteralKeys(resolvedOpts),
                    );
                    const { value, origin } = withOrigin(path, resolution);
                    endpoints.push({
                      node: opStep?.call ?? firstStep.call,
                      value,
                      mechanism: `sdk:${SUPABASE_SDK_PROFILE}:storage.${opStep !== undefined && spec !== undefined ? opStep.method : "from"}`,
                      sdk_profile: SUPABASE_SDK_PROFILE,
                      ...(isPartial ? { resolution: "partial" as const } : {}),
                      ...(spec === undefined ? {} : { method: spec.method }),
                      target_name: bucket,
                      ...(optKeys.length === 0
                        ? {}
                        : { argument_keys: optKeys }),
                      binding_evidence: buildEvidence(resolution, origin),
                    });
                  }
                }
              }
            }
            continue;
          }
        }

        // Optional leading .schema("<schema>")
        const offset = firstStep.method === "schema" ? 1 : 0;
        const entry = steps[offset];
        if (entry === undefined) continue;
        const resolution = resolveReceiver(root);
        if (resolution.foreign) continue;

        // Pattern 3: client[.schema(...)].from("<table>").select/.insert/.update/.upsert/.delete(...)
        if (entry.method === "from") {
          const table = resolveLiteralString(entry.call.arguments[0], index);
          if (table === undefined || !VALID_IDENTIFIER_TARGET.test(table))
            continue;
          const tail = steps.slice(offset + 1);
          let primaryOp:
            | "select"
            | "insert"
            | "update"
            | "upsert"
            | "delete"
            | undefined;
          let method: JavaScriptSdkHttpMethod | undefined;
          const keys: string[] = [];
          let validChain = true;
          for (const step of tail) {
            if (!POSTGREST_CHAIN_MODIFIERS.has(step.method)) {
              validChain = false;
              break;
            }
            if (
              step.method === "insert" ||
              step.method === "upsert" ||
              step.method === "update" ||
              step.method === "delete"
            ) {
              if (primaryOp === undefined || primaryOp === "select") {
                primaryOp = step.method;
                method =
                  step.method === "update"
                    ? "PATCH"
                    : step.method === "delete"
                      ? "DELETE"
                      : "POST";
              }
              if (step.method !== "delete") {
                const payloadArg = step.call.arguments[0];
                keys.push(
                  ...payloadKeys(
                    resolveObjectExpression(payloadArg, index) ?? payloadArg,
                  ),
                );
              }
            } else if (step.method === "select") {
              if (primaryOp === undefined) {
                primaryOp = "select";
                method = resolveSelectMethod(step.call.arguments[1], index);
              }
            } else if (POSTGREST_COLUMN_FILTERS.has(step.method)) {
              const col = resolveLiteralString(step.call.arguments[0], index);
              if (col !== undefined && VALID_IDENTIFIER_TARGET.test(col))
                keys.push(col);
            } else if (step.method === "match") {
              const matchArg = step.call.arguments[0];
              keys.push(
                ...objectLiteralKeys(
                  resolveObjectExpression(matchArg, index) ?? matchArg,
                ),
              );
            }
          }
          if (!validChain || primaryOp === undefined) continue;
          const mechanism = `sdk:${SUPABASE_SDK_PROFILE}:from.${primaryOp}`;
          const sortedKeys = uniqueSorted(keys);
          if (hasLocalReceiverEvidence(resolution)) {
            markCorroborated(resolution);
            const { value, origin } = withOrigin(
              `/rest/v1/${table}`,
              resolution,
            );
            endpoints.push({
              node: outermost,
              value,
              mechanism,
              sdk_profile: SUPABASE_SDK_PROFILE,
              ...(method === undefined ? {} : { method }),
              target_name: table,
              ...(sortedKeys.length === 0 ? {} : { argument_keys: sortedKeys }),
              binding_evidence: buildEvidence(resolution, origin),
            });
          } else {
            pendingCalls.push({
              call: outermost,
              path: `/rest/v1/${table}`,
              mechanism,
              targetName: table,
              method,
              argumentKeys: sortedKeys,
              receiver: resolution,
            });
          }
          continue;
        }

        // Pattern 4: client[.schema(...)].rpc("<fn>", { ... }, { get?, head? })
        if (entry.method === "rpc") {
          const fnName = resolveLiteralString(entry.call.arguments[0], index);
          if (fnName === undefined || !VALID_IDENTIFIER_TARGET.test(fnName))
            continue;
          const tail = steps.slice(offset + 1);
          if (!tail.every((step) => POSTGREST_CHAIN_MODIFIERS.has(step.method)))
            continue;
          const method = resolveRpcMethod(entry.call.arguments[2], index);
          const argsArg = entry.call.arguments[1];
          const argumentKeys = uniqueSorted(
            objectLiteralKeys(
              resolveObjectExpression(argsArg, index) ?? argsArg,
            ),
          );
          pendingCalls.push({
            call: outermost,
            path: `/rest/v1/rpc/${fnName}`,
            mechanism: `sdk:${SUPABASE_SDK_PROFILE}:rpc`,
            targetName: fnName,
            method,
            argumentKeys,
            receiver: resolution,
          });
        }
      }

      const deferredCalls: JavaScriptSdkDeferredCall[] = [];
      for (const pending of pendingCalls) {
        if (hasLocalReceiverEvidence(pending.receiver)) {
          const { value, origin } = withOrigin(pending.path, pending.receiver);
          endpoints.push({
            node: pending.call,
            value,
            mechanism: pending.mechanism,
            sdk_profile: SUPABASE_SDK_PROFILE,
            ...(pending.method === undefined ? {} : { method: pending.method }),
            target_name: pending.targetName,
            ...(pending.argumentKeys.length === 0
              ? {}
              : { argument_keys: pending.argumentKeys }),
            binding_evidence: buildEvidence(pending.receiver, origin),
          });
        } else {
          deferredCalls.push({
            profile: SUPABASE_SDK_PROFILE,
            value: pending.path,
            mechanism: pending.mechanism,
            ...(pending.method === undefined ? {} : { method: pending.method }),
            target_name: pending.targetName,
            ...(pending.argumentKeys.length === 0
              ? {}
              : { argument_keys: pending.argumentKeys }),
            ...(pending.receiver.name === undefined
              ? {}
              : { receiver: pending.receiver.name }),
            ...(pending.receiver.importSpecifier === undefined
              ? {}
              : { import_specifier: pending.receiver.importSpecifier }),
            ...(pending.receiver.importedName === undefined
              ? {}
              : { imported_name: pending.receiver.importedName }),
            module_key: null,
            offset: pending.call.start ?? 0,
            location: range(pending.call),
          });
        }
      }

      const clientSummaries: JavaScriptSdkClientSummary[] =
        clientBindings.size > 0 ||
        discoveredOrigins.size > 0 ||
        exportedClients.size > 0 ||
        endpoints.length > 0
          ? [
              {
                profile: SUPABASE_SDK_PROFILE,
                origins: uniqueSorted([...discoveredOrigins]),
                exported_clients: [...exportedClients.entries()]
                  .sort(([left], [right]) =>
                    compareUnicodeCodePoints(left, right),
                  )
                  .map(([export_name, origin]) => ({ export_name, origin })),
                has_sdk_marker:
                  hasSourceMarker ||
                  clientBindings.size > 0 ||
                  discoveredOrigins.size > 0 ||
                  exportedClients.size > 0 ||
                  endpoints.length > 0,
              },
            ]
          : [];

      return { endpoints, clientSummaries, deferredCalls };
    },
  };
};
