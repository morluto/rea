import * as t from "@babel/types";

import { uniqueSorted } from "../canonicalOrdering.js";
import {
  completeSemanticSteps,
  javaScriptBindingIdentifiers,
} from "./javascriptSemanticTraversal.js";
import { opaqueCodeMayRebindBinding } from "./javascriptSemanticEffectLog.js";
import { createSemanticReturnedReferences } from "./javascriptSemanticReturnedReferences.js";
import {
  semanticCallableResultExpressions,
  semanticCallableResultKind,
} from "./javascriptSemanticCallableResults.js";

import {
  evaluateSemanticExpressionBeforeInvocation,
  semanticValueDefinitelyNullish,
} from "./javascriptSemanticValues.js";
import { semanticSlotAtPath } from "./javascriptSemanticSlots.js";
import type { JavaScriptSemanticValue } from "./javascriptSemanticValueTypes.js";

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

interface StorageMethodSpec {
  readonly method: JavaScriptSdkHttpMethod;
  readonly pathFor: (bucket: string, objectPath?: string) => string;
  readonly optionsArgIndex: number;
  readonly pathArgIndex?: number;
}

const STORAGE_METHOD_SPECS: ReadonlyMap<string, StorageMethodSpec> = new Map<
  string,
  StorageMethodSpec
>([
  [
    "upload",
    {
      method: "POST",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/${bucket}`
          : `/storage/v1/object/${bucket}/${objectPath}`,
      optionsArgIndex: 2,
      pathArgIndex: 0,
    },
  ],
  [
    "update",
    {
      method: "PUT",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/${bucket}`
          : `/storage/v1/object/${bucket}/${objectPath}`,
      optionsArgIndex: 2,
      pathArgIndex: 0,
    },
  ],
  [
    "download",
    {
      method: "GET",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/${bucket}`
          : `/storage/v1/object/${bucket}/${objectPath}`,
      optionsArgIndex: 1,
      pathArgIndex: 0,
    },
  ],
  [
    "getPublicUrl",
    {
      method: "GET",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/public/${bucket}`
          : `/storage/v1/object/public/${bucket}/${objectPath}`,
      optionsArgIndex: 1,
      pathArgIndex: 0,
    },
  ],
  [
    "list",
    {
      method: "POST",
      pathFor: (bucket) => `/storage/v1/object/list/${bucket}`,
      optionsArgIndex: 1,
    },
  ],
  [
    "remove",
    {
      method: "DELETE",
      pathFor: (bucket) => `/storage/v1/object/${bucket}`,
      optionsArgIndex: 1,
    },
  ],
  [
    "createSignedUrl",
    {
      method: "POST",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/sign/${bucket}`
          : `/storage/v1/object/sign/${bucket}/${objectPath}`,
      optionsArgIndex: 2,
      pathArgIndex: 0,
    },
  ],
  [
    "createSignedUrls",
    {
      method: "POST",
      pathFor: (bucket) => `/storage/v1/object/sign/${bucket}`,
      optionsArgIndex: 2,
    },
  ],
  [
    "createSignedUploadUrl",
    {
      method: "POST",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/upload/sign/${bucket}`
          : `/storage/v1/object/upload/sign/${bucket}/${objectPath}`,
      optionsArgIndex: 1,
      pathArgIndex: 0,
    },
  ],
  [
    "uploadToSignedUrl",
    {
      method: "PUT",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/upload/sign/${bucket}`
          : `/storage/v1/object/upload/sign/${bucket}/${objectPath}`,
      optionsArgIndex: 3,
      pathArgIndex: 0,
    },
  ],
  [
    "move",
    {
      method: "POST",
      pathFor: () => "/storage/v1/object/move",
      optionsArgIndex: 2,
    },
  ],
  [
    "copy",
    {
      method: "POST",
      pathFor: () => "/storage/v1/object/copy",
      optionsArgIndex: 2,
    },
  ],
  [
    "info",
    {
      method: "GET",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/info/authenticated/${bucket}`
          : `/storage/v1/object/info/authenticated/${bucket}/${objectPath}`,
      optionsArgIndex: 1,
      pathArgIndex: 0,
    },
  ],
  [
    "exists",
    {
      method: "HEAD",
      pathFor: (bucket, objectPath) =>
        objectPath === undefined
          ? `/storage/v1/object/${bucket}`
          : `/storage/v1/object/${bucket}/${objectPath}`,
      optionsArgIndex: 1,
      pathArgIndex: 0,
    },
  ],
]);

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
  readonly bindingId?: string;
  readonly explicitFactory: boolean;
  readonly origin: string | null;
  readonly base_url: string | null;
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

const KNOWN_FOREIGN_PACKAGES: ReadonlySet<string> = new Set([
  "knex",
  "pg",
  "postgres",
  "mysql",
  "mysql2",
  "sqlite3",
  "better-sqlite3",
  "redis",
  "@redis/client",
  "ioredis",
  "typeorm",
  "sequelize",
  "mongoose",
  "drizzle-orm",
  "@prisma/client",
  "prisma",
  "kysely",
  "@mikro-orm/core",
  "objection",
  "@sanity/client",
  "contentful",
  "firebase",
  "firebase-admin",
  "appwrite",
  "pocketbase",
  "axios",
  "got",
  "ky",
]);

const BUNDLED_RUNTIME_MARKERS = [
  "@supabase/supabase-js",
  "@supabase/ssr",
  "PostgrestClient",
  "FunctionsClient",
  "StorageClient",
  "GoTrueClient",
  "SupabaseClient",
  "X-Client-Info",
] as const;

const isLocalModuleSpecifier = (specifier: string): boolean =>
  [".", "/", "@/", "~/", "#"].some((prefix) => specifier.startsWith(prefix));

const isKnownForeignPackage = (specifier: string): boolean => {
  for (const pkg of KNOWN_FOREIGN_PACKAGES) {
    if (specifier === pkg || specifier.startsWith(`${pkg}/`)) return true;
  }
  return false;
};

const isExternalForeignBinding = (
  binding: JavaScriptSemanticBindingState | undefined,
): boolean =>
  binding !== undefined &&
  binding.runtimeImport &&
  binding.directOrigins.some((origin) =>
    isKnownForeignPackage(origin.specifier),
  );

/** Preserve the SDK's configured URL separately from its origin. */
const extractHttpBase = (
  raw: string,
): { readonly origin: string; readonly base_url: string } | undefined => {
  if (!/^https?:\/\//iu.test(raw)) return undefined;
  const parsed = parseRecordedTransportUrl(raw);
  if (parsed.origin === null || parsed.credentials !== null) return undefined;
  // Supabase resolves each service against the configured URL with a trailing slash.
  const base = URL.parse(raw.endsWith("/") ? raw : `${raw}/`);
  return base === null
    ? undefined
    : { origin: parsed.origin, base_url: base.href };
};

const extractHttpOrigin = (raw: string): string | undefined =>
  extractHttpBase(raw)?.origin;

/** Resolve the service root without re-encoding symbolic endpoint suffixes. */
export const supabaseSdkEndpointUrl = (
  path: string,
  baseUrl: string | null | undefined,
): string => {
  // An origin alone cannot establish whether an older client used a path prefix.
  if (baseUrl == null) return path;
  const service = /^\/(rest|storage|functions)\/v1(?=\/|$)/u.exec(path);
  if (service === null) return path;
  return (
    new URL(service[0]!.slice(1), baseUrl).href + path.slice(service[0]!.length)
  );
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

/** Iteratively resolve stable identifier aliases within the configured expression depth budget. */
const resolveStableExpression = (
  node: t.Node | null | undefined,
  index: JavaScriptBindingIndex,
): t.Node | undefined => {
  if (node === null || node === undefined) return undefined;
  const maxSteps = Math.max(1, index.bindings.precision.expression_depth);
  const seen = new Set<string>();
  let current: t.Node = unwrapJavaScriptExpression(node).node;
  for (let step = 0; step < maxSteps; step += 1) {
    if (!t.isIdentifier(current)) return current;
    const binding = resolveSemanticBindingState(
      index.bindings,
      current,
      current.name,
    );
    if (binding === undefined || seen.has(binding.bindingId)) return current;
    seen.add(binding.bindingId);
    const init = semanticStableInitializer(binding, index.bindings);
    if (init === undefined || init.projection.length !== 0) return current;
    current = unwrapJavaScriptExpression(init.node).node;
  }
  return t.isIdentifier(current) ? undefined : current;
};

const resolveLiteralString = (
  node: t.Node | null | undefined,
  index: JavaScriptBindingIndex,
): string | undefined => {
  const resolved = resolveStableExpression(node, index);
  return resolved === undefined ? undefined : stringValue(resolved);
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
): t.ObjectExpression | undefined => {
  const resolved = resolveStableExpression(node, index);
  return resolved !== undefined && t.isObjectExpression(resolved)
    ? resolved
    : undefined;
};

const readOptions = (
  node: t.Node | undefined,
  index: JavaScriptBindingIndex,
  call: CallNode,
): JavaScriptSemanticValue | undefined => {
  if (node === undefined) return undefined;
  completeSemanticSteps(index.indexMemberMutationFactsSteps());
  return evaluateSemanticExpressionBeforeInvocation(node, index.bindings, call);
};

const resolveBooleanOption = (
  options: JavaScriptSemanticValue,
  key: string,
):
  | { readonly known: true; readonly value: boolean | undefined }
  | { readonly known: false } => {
  const slot = semanticSlotAtPath(options, [key]);
  if (slot.presence === "absent") return { known: true, value: undefined };
  if (slot.presence !== "present") return { known: false };
  if (semanticValueDefinitelyNullish(slot.value))
    return { known: true, value: undefined };
  return slot.value.status === "literal" &&
    typeof slot.value.value === "boolean"
    ? { known: true, value: slot.value.value }
    : { known: false };
};

const resolveSelectMethod = (
  options: JavaScriptSemanticValue | undefined,
): JavaScriptSdkHttpMethod | undefined => {
  if (options === undefined || semanticValueDefinitelyNullish(options))
    return "GET";
  const head = resolveBooleanOption(options, "head");
  return head.known ? (head.value === true ? "HEAD" : "GET") : undefined;
};

const resolveRpcMethod = (
  options: JavaScriptSemanticValue | undefined,
): JavaScriptSdkHttpMethod | undefined => {
  if (options === undefined || semanticValueDefinitelyNullish(options))
    return "POST";
  const head = resolveBooleanOption(options, "head");
  const get = resolveBooleanOption(options, "get");
  if (head.known && head.value === true) return "HEAD";
  if (!head.known) return undefined;
  if (get.known && get.value === true) return "GET";
  return get.known ? "POST" : undefined;
};

const resolveInvokeMethod = (
  options: JavaScriptSemanticValue | undefined,
): JavaScriptSdkHttpMethod | undefined => {
  if (options === undefined || semanticValueDefinitelyNullish(options))
    return "POST";
  const slot = semanticSlotAtPath(options, ["method"]);
  if (slot.presence === "absent") return "POST";
  if (slot.presence !== "present") return undefined;
  if (semanticValueDefinitelyNullish(slot.value)) return "POST";
  const literal =
    slot.value.status === "literal" && typeof slot.value.value === "string"
      ? slot.value.value.toUpperCase()
      : undefined;
  return literal !== undefined && HTTP_METHODS.has(literal)
    ? (literal as JavaScriptSdkHttpMethod)
    : undefined;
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

/** Collect a fluent method call chain from innermost call outward, stopping at a recognized client factory call. */
const collectCallChain = (
  outermost: CallNode,
  isFactoryCall: (node: CallNode) => boolean,
): { readonly root: t.Node; readonly steps: readonly ChainStep[] } => {
  const reversed: ChainStep[] = [];
  let current: t.Node = outermost;
  while (isCallNode(current)) {
    if (isFactoryCall(current)) break;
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
  hasBundledRuntimeMarker: boolean,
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
  const literalBase =
    firstArg === undefined ? undefined : extractHttpBase(firstArg);
  const literalOrigin = literalBase?.origin;
  const base_url = literalBase?.base_url ?? null;
  const hostedOrigin =
    literalOrigin !== undefined && isHostedSupabaseOrigin(literalOrigin);

  const importedFromSupabase =
    calleeBinding?.directOrigins.some((origin) =>
      isSupabasePackage(origin.specifier),
    ) === true;

  if (importedFromSupabase)
    return { explicitFactory: true, origin: literalOrigin ?? null, base_url };
  if (
    SUPABASE_EXPLICIT_FACTORIES.has(shortName) ||
    shortName === "createClient"
  ) {
    // Names and unrelated file markers cannot establish a locally bound factory.
    if (
      hostedOrigin ||
      looksLikeSupabaseKey(secondArg) ||
      (calleeBinding === undefined &&
        hasBundledRuntimeMarker &&
        unwrapped.arguments.length >= 2)
    )
      return {
        explicitFactory: false,
        origin: literalOrigin ?? null,
        base_url,
      };
    return undefined;
  }
  // Minified factory call: Ve("https://<ref>.supabase.co", "eyJ...")
  if (
    hostedOrigin &&
    (unwrapped.arguments.length >= 2 || looksLikeSupabaseKey(secondArg))
  ) {
    return { explicitFactory: false, origin: literalOrigin, base_url };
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
  const hasBundledRuntimeMarker = BUNDLED_RUNTIME_MARKERS.some((marker) =>
    source.includes(marker),
  );
  const hasSourceMarker =
    hasBundledRuntimeMarker ||
    SUPABASE_SOURCE_MARKERS.some((marker) => source.includes(marker));
  const discoveredOrigins = new Set<string>();
  const foreignBindings = new Set<string>();
  const clientBindings = new Map<string, ClientBindingFact>();
  const exportedClients = new Map<string, ClientBindingFact>();
  const reexportedClients = new Map<
    string,
    { readonly source_specifier: string; readonly source_name: string }
  >();
  const localExports = new Set<string>();
  const markerExportCandidates = new Set<string>();
  const wildcardReexports = new Set<string>();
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
        bindingId: existing.bindingId ?? fact.bindingId ?? bindingId,
        explicitFactory: existing.explicitFactory || fact.explicitFactory,
        origin: existing.origin ?? fact.origin,
        base_url: existing.base_url ?? fact.base_url,
      });
    } else {
      clientBindings.set(bindingId, {
        ...fact,
        bindingId: fact.bindingId ?? bindingId,
      });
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
      hasBundledRuntimeMarker,
    );
    if (factory !== undefined)
      registerClientBinding(binding.bindingId, factory);
  }
  const recordExport = (name: string, fact: ClientBindingFact): void => {
    const existing = exportedClients.get(name);
    if (existing === undefined || existing.origin === null)
      exportedClients.set(name, fact);
  };

  let returnedReferences:
    | ReturnType<typeof createSemanticReturnedReferences>
    | undefined;

  const resolveObservedExpression = (
    node: t.Node,
    readAt: t.Node = node,
  ): t.Node | undefined => {
    completeSemanticSteps(index.indexMemberMutationFactsSteps());
    let current = unwrapJavaScriptExpression(node).node;
    const seen = new Set<string>();
    for (
      let depth = 0;
      depth < index.bindings.precision.expression_depth;
      depth += 1
    ) {
      if (!t.isIdentifier(current)) return current;
      const binding = resolveSemanticBindingState(
        index.bindings,
        current,
        current.name,
      );
      if (binding === undefined) return current;
      if (
        seen.has(binding.bindingId) ||
        opaqueCodeMayRebindBinding(binding, index.bindings, readAt)
      )
        return undefined;
      seen.add(binding.bindingId);
      const initializer = semanticStableInitializer(binding, index.bindings);
      if (initializer === undefined || initializer.projection.length !== 0)
        return current;
      current = unwrapJavaScriptExpression(initializer.node).node;
      readAt = initializer.node;
    }
    index.bindings.observations.valueResourceLimits.add("expression-depth");
    return undefined;
  };

  const directReturnedExpression = (
    node: t.Node,
    readAt: t.Node = node,
  ): t.Node | undefined => {
    if (!t.isCallExpression(node) || node.arguments.length !== 0)
      return undefined;
    const callable = resolveObservedExpression(node.callee, readAt);
    if (
      callable === undefined ||
      !t.isFunction(callable) ||
      callable.params.length !== 0 ||
      semanticCallableResultKind(callable) !== "value"
    )
      return undefined;
    if (
      t.isBlockStatement(callable.body) &&
      (callable.body.body.length !== 1 ||
        !t.isReturnStatement(callable.body.body[0]))
    )
      return undefined;
    const expressions = semanticCallableResultExpressions(callable);
    if (expressions.length !== 1 || expressions[0]!.node === null)
      return undefined;
    completeSemanticSteps(index.indexMemberMutationFactsSteps());
    returnedReferences ??= createSemanticReturnedReferences(
      index.bindings,
      "direct-call",
    );
    const result = returnedReferences(node.callee, node);
    if (
      result.unresolvedInvocation ||
      result.precision !== "exact" ||
      result.callables.size !== 1 ||
      !result.callables.has(callable) ||
      result.references.length !== 1 ||
      result.references[0]!.projection.length !== 0
    )
      return undefined;
    return result.references[0]!.node;
  };

  const resolveBindingClient = (
    node: t.Node,
    seen = new Set<t.Node>(),
    depth = 0,
    readAt: t.Node = node,
  ): ClientBindingFact | undefined => {
    if (depth >= index.bindings.precision.expression_depth) {
      index.bindings.observations.valueResourceLimits.add("expression-depth");
      return undefined;
    }
    const unwrapped = unwrapJavaScriptExpression(node).node;
    if (seen.has(unwrapped)) return undefined;
    const next = new Set(seen).add(unwrapped);
    if (t.isIdentifier(unwrapped)) {
      const binding = resolveSemanticBindingState(
        index.bindings,
        unwrapped,
        unwrapped.name,
      );
      if (
        binding === undefined ||
        foreignBindings.has(binding.bindingId) ||
        opaqueCodeMayRebindBinding(binding, index.bindings, readAt)
      )
        return undefined;
      const known = clientBindings.get(binding.bindingId);
      if (known !== undefined) return known;
      const initializer = semanticStableInitializer(binding, index.bindings);
      if (initializer === undefined || initializer.projection.length !== 0)
        return undefined;
      const fact = resolveBindingClient(
        initializer.node,
        next,
        depth + 1,
        initializer.node,
      );
      if (fact === undefined) return undefined;
      registerClientBinding(binding.bindingId, fact);
      return clientBindings.get(binding.bindingId);
    }
    const direct = classifyClientFactoryCall(
      unwrapped,
      index,
      foreignBindings,
      hasBundledRuntimeMarker,
    );
    if (direct !== undefined) return direct;
    const returned = directReturnedExpression(unwrapped, readAt);
    return returned === undefined
      ? undefined
      : resolveBindingClient(returned, next, depth + 1, readAt);
  };

  for (const binding of index.bindings.bindingsById.values()) {
    if (
      foreignBindings.has(binding.bindingId) ||
      clientBindings.has(binding.bindingId)
    )
      continue;
    const initializer = semanticStableInitializer(binding, index.bindings);
    if (
      initializer === undefined ||
      initializer.projection.length !== 0 ||
      !t.isIdentifier(unwrapJavaScriptExpression(initializer.node).node)
    )
      continue;
    const fact = resolveBindingClient(initializer.node);
    if (fact !== undefined) registerClientBinding(binding.bindingId, fact);
  }

  const knownNonClientValue = (
    node: t.Node,
    seen = new Set<t.Node>(),
    depth = 0,
    readAt: t.Node = node,
  ): boolean => {
    if (depth >= index.bindings.precision.expression_depth) {
      index.bindings.observations.valueResourceLimits.add("expression-depth");
      return false;
    }
    const resolved = resolveObservedExpression(node, readAt);
    if (resolved === undefined || seen.has(resolved)) return false;
    const next = new Set(seen).add(resolved);
    if (
      t.isObjectExpression(resolved) ||
      t.isArrayExpression(resolved) ||
      t.isFunction(resolved) ||
      t.isClass(resolved) ||
      t.isLiteral(resolved) ||
      t.isTemplateLiteral(resolved) ||
      t.isUnaryExpression(resolved) ||
      t.isBinaryExpression(resolved) ||
      t.isUpdateExpression(resolved)
    )
      return true;
    if (t.isCallExpression(resolved)) {
      completeSemanticSteps(index.indexMemberMutationFactsSteps());
      const callable = resolveObservedExpression(resolved.callee, resolved);
      if (
        callable !== undefined &&
        t.isFunction(callable) &&
        semanticCallableResultKind(callable) !== "value"
      )
        return true;
      const returned = directReturnedExpression(resolved);
      return (
        returned !== undefined &&
        knownNonClientValue(returned, next, depth + 1, resolved)
      );
    }
    return false;
  };

  const resolveImportTarget = (
    node: t.Node,
  ):
    | { readonly source_specifier: string; readonly source_name: string }
    | undefined => {
    const resolved = resolveStableExpression(node, index);
    if (resolved === undefined || !t.isIdentifier(resolved)) return undefined;
    const binding = resolveSemanticBindingState(
      index.bindings,
      resolved,
      resolved.name,
    );
    if (binding === undefined || foreignBindings.has(binding.bindingId))
      return undefined;
    const origin = binding.directOrigins[0];
    if (origin === undefined || !binding.runtimeImport) return undefined;
    return {
      source_specifier: origin.specifier,
      source_name: origin.importedPath[0] ?? "*",
    };
  };

  const recordLocalExport = (
    name: string,
    node: t.Node,
    candidateAllowed = true,
  ): void => {
    localExports.add(name);
    if (!hasSourceMarker || !candidateAllowed) return;
    const value = resolveStableExpression(node, index);
    if (value === undefined || !isCallNode(value)) return;
    const callee = resolveStableExpression(value.callee, index);
    // A marker can corroborate an opaque factory, but not a known local value
    // or an unresolved imported factory whose module was never identified.
    if (
      callee !== undefined &&
      t.isIdentifier(callee) &&
      resolveSemanticBindingState(index.bindings, callee, callee.name) ===
        undefined
    )
      markerExportCandidates.add(name);
  };

  const inspectExports = (node: t.Node): void => {
    if (t.isExportAllDeclaration(node)) {
      wildcardReexports.add(node.source.value);
      return;
    }
    if (t.isExportNamedDeclaration(node)) {
      const sourceSpecifier = node.source?.value;
      if (t.isVariableDeclaration(node.declaration)) {
        for (const declarator of node.declaration.declarations) {
          for (const identifier of javaScriptBindingIdentifiers(
            declarator.id,
          ).values()) {
            const fact = resolveBindingClient(identifier);
            if (fact !== undefined) recordExport(identifier.name, fact);
            else {
              const target = resolveImportTarget(identifier);
              if (target !== undefined)
                reexportedClients.set(identifier.name, target);
              else recordLocalExport(identifier.name, identifier);
            }
          }
        }
      } else if (
        (t.isFunctionDeclaration(node.declaration) ||
          t.isClassDeclaration(node.declaration)) &&
        node.declaration.id !== null &&
        node.declaration.id !== undefined
      ) {
        localExports.add(node.declaration.id.name);
      }
      for (const spec of node.specifiers) {
        if (t.isExportNamespaceSpecifier(spec)) {
          if (sourceSpecifier !== undefined) {
            const exportedName = t.isIdentifier(spec.exported)
              ? spec.exported.name
              : spec.exported.value;
            reexportedClients.set(exportedName, {
              source_specifier: sourceSpecifier,
              source_name: "*",
            });
          }
          continue;
        }
        if (!t.isExportSpecifier(spec)) continue;
        const exported = t.isIdentifier(spec.exported)
          ? spec.exported.name
          : spec.exported.value;
        if (sourceSpecifier !== undefined) {
          const localName = t.isIdentifier(spec.local)
            ? spec.local.name
            : spec.local.value;
          reexportedClients.set(exported, {
            source_specifier: sourceSpecifier,
            source_name: localName,
          });
          continue;
        }
        const fact = resolveBindingClient(spec.local);
        if (fact !== undefined) {
          recordExport(exported, fact);
          continue;
        }
        const target = resolveImportTarget(spec.local);
        if (target !== undefined) reexportedClients.set(exported, target);
        else recordLocalExport(exported, spec.local);
      }
      return;
    }
    if (t.isExportDefaultDeclaration(node)) {
      const fact = resolveBindingClient(node.declaration);
      if (fact !== undefined) {
        recordExport("default", fact);
        return;
      }
      const target = resolveImportTarget(node.declaration);
      if (target !== undefined) reexportedClients.set("default", target);
      else recordLocalExport("default", node.declaration);
      return;
    }
    if (t.isAssignmentExpression(node) && node.operator === "=") {
      const left = unwrapJavaScriptExpression(node.left).node;
      if (!isMemberNode(left)) return;
      const leftName = calleeName(left);
      const exportName =
        leftName === "module.exports"
          ? "default"
          : leftName.startsWith("exports.")
            ? leftName.slice("exports.".length)
            : leftName.startsWith("module.exports.")
              ? leftName.slice("module.exports.".length)
              : undefined;
      if (exportName === undefined) return;
      const fact = resolveBindingClient(node.right);
      if (fact !== undefined) {
        recordExport(exportName, fact);
        return;
      }
      const target = resolveImportTarget(node.right);
      if (target !== undefined) reexportedClients.set(exportName, target);
      else {
        let root: t.Node = left;
        while (isMemberNode(root))
          root = unwrapJavaScriptExpression(root.object).node;
        const unshadowed =
          t.isIdentifier(root) &&
          resolveSemanticBindingState(index.bindings, root, root.name) ===
            undefined;
        recordLocalExport(exportName, node.right, unshadowed);
      }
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
    const directFactory = resolveBindingClient(unwrapped);
    if (directFactory !== undefined && !t.isIdentifier(unwrapped)) {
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
    const client = directFactory;
    const origin = binding?.directOrigins[0];
    const importSpecifier =
      origin !== undefined && binding?.runtimeImport === true
        ? origin.specifier
        : undefined;
    const importedName =
      importSpecifier !== undefined && origin !== undefined
        ? (origin.importedPath[0] ?? "*")
        : undefined;
    const resolved = resolveStableExpression(unwrapped, index);
    const knownNonClient =
      binding !== undefined &&
      client === undefined &&
      importSpecifier === undefined &&
      !opaqueCodeMayRebindBinding(binding, index.bindings, unwrapped) &&
      resolved !== undefined &&
      knownNonClientValue(unwrapped);
    return {
      ...(knownNonClient ? { foreign: true } : {}),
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
        const factory = classifyClientFactoryCall(
          node,
          index,
          foreignBindings,
          hasBundledRuntimeMarker,
        );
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
        // Keep local factory origins (including explicit null) and imported
        // bindings unknown until cross-chunk resolution resolves their export.
        const origin =
          resolution.client !== undefined
            ? resolution.client.origin
            : resolution.importSpecifier !== undefined
              ? null
              : uniqueOrigin;
        return {
          value:
            resolution.client !== undefined
              ? supabaseSdkEndpointUrl(path, resolution.client.base_url)
              : origin === null
                ? path
                : `${origin}${path}`,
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
          (resolution.mentionsSupabase &&
            (resolution.binding === undefined ||
              (resolution.importSpecifier !== undefined &&
                isLocalModuleSpecifier(resolution.importSpecifier)))) ||
          (resolution.importSpecifier !== undefined &&
            isSupabasePackage(resolution.importSpecifier)) ||
          (key !== null && corroboratedReceivers.has(key))
        );
      };

      for (const outermost of rawCalls) {
        const { root, steps } = collectCallChain(
          outermost,
          (node) =>
            classifyClientFactoryCall(
              node,
              index,
              foreignBindings,
              hasBundledRuntimeMarker,
            ) !== undefined,
        );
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
                  const method = resolveInvokeMethod(
                    readOptions(opts, index, firstStep.call),
                  );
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
                      : STORAGE_METHOD_SPECS.get(opStep.method);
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
                method = resolveSelectMethod(
                  readOptions(step.call.arguments[1], index, step.call),
                );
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
          const method = resolveRpcMethod(
            readOptions(entry.call.arguments[2], index, entry.call),
          );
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

      const reexportedList = [...reexportedClients.entries()]
        .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
        .map(([export_name, target]) => ({
          export_name,
          source_specifier: target.source_specifier,
          source_name: target.source_name,
        }));
      const localExportList = uniqueSorted([...localExports]);
      const markerCandidateList = uniqueSorted([...markerExportCandidates]);
      const wildcardList = uniqueSorted([...wildcardReexports]);
      const clientSummaries: JavaScriptSdkClientSummary[] =
        hasSourceMarker ||
        clientBindings.size > 0 ||
        discoveredOrigins.size > 0 ||
        exportedClients.size > 0 ||
        reexportedList.length > 0 ||
        localExportList.length > 0 ||
        wildcardList.length > 0 ||
        endpoints.length > 0
          ? [
              {
                profile: SUPABASE_SDK_PROFILE,
                origins: uniqueSorted([...discoveredOrigins]),
                exported_clients: [...exportedClients.entries()]
                  .sort(([left], [right]) =>
                    compareUnicodeCodePoints(left, right),
                  )
                  .map(([export_name, fact]) => ({
                    export_name,
                    origin: fact.origin,
                    base_url: fact.base_url,
                    ...(fact.bindingId === undefined
                      ? {}
                      : { binding_id: fact.bindingId }),
                  })),
                ...(reexportedList.length === 0
                  ? {}
                  : { reexported_clients: reexportedList }),
                ...(localExportList.length === 0
                  ? {}
                  : { local_exports: localExportList }),
                ...(markerCandidateList.length === 0
                  ? {}
                  : { marker_export_candidates: markerCandidateList }),
                ...(wildcardList.length === 0
                  ? {}
                  : { wildcard_reexports: wildcardList }),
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
