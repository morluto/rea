import type { JavaScriptMemberMutationAllowance } from "./javascript/javascriptSemanticWorkAllowance.js";
import type { JavaScriptSemanticPrecisionInput } from "./javascript/javascriptSemanticPrecision.js";
import {
  isBrowserNetworkRequest,
  isNetworkRequestSpelling,
  createXhrOpenRequestQuery,
  literalFetchRequestConstructorUrl,
} from "./javascript/javascriptNetworkRequests.js";
import type { JavaScriptSemanticAnalysisState } from "./javascript/javascriptSemanticState.js";
import {
  createWebBundleAnalysisAccumulator,
  type AnalysisAccumulator,
  type IncludedScript,
} from "./webBundleAnalyzerState.js";
import * as t from "@babel/types";
import { JavaScriptRouteScan } from "./javascript/javascriptRouteScan.js";
import type { JavaScriptRouteSourceFacts } from "./javascript/javascriptRouteFacts.js";

import { sanitizeEndpointCandidate } from "./browserObservation.js";
import { compositeKey } from "./unicodeCodePointOrder.js";
import type { WebBundleAnalysis } from "./webBundleAnalysis.js";
import {
  traverseJavaScriptAst,
  completeSemanticSteps,
} from "./javascript/javascriptSemanticTraversal.js";
import { indexJavaScriptBindingsWithReceiversSteps } from "./javascript/javascriptSemanticAnalysis.js";
import type { JavaScriptOpenReceiverFact } from "./javascript/javascriptSemanticReceiverFacts.js";
import { isIntrinsicKeyedCollectionLookup } from "./javascript/javascriptSemanticIntrinsicInstances.js";
import { isUnmodifiedGlobalReference } from "./javascript/javascriptSemanticGlobalReference.js";
import {
  stringValue,
  semanticStaticPropertyKey,
  isNullishJavaScriptSyntax,
  staticObjectProperty,
  staticObjectPropertyNames,
  unwrapJavaScriptExpression,
  unwrapPureJavaScriptSequenceExpression,
} from "./javascript/javascriptAstValues.js";
import {
  STATIC_ROUTE_CALL_NAMES,
  calleeName,
  endpointArgument,
} from "./javascript/javascriptStaticAnalysisHelpers.js";
import {
  location,
  locationFields,
  objectString,
  resolveSpecifier,
  isUrlLikeModuleSpecifier,
} from "./webBundleAnalyzerAst.js";
import { createJavaScriptClientSdkScan } from "./javascript/javascriptClientSdkScan.js";
import { createJavaScriptRpcScan } from "./javascript/javascriptRpcEndpoints.js";
import { semanticStaticModuleSource } from "./javascript/javascriptModuleDeclaration.js";
import { addFindingOnce } from "./javascript/javascriptStaticAnalysisFindings.js";
import { parseCapturedJavaScriptSource } from "./javascript/javascriptSourceParser.js";
import {
  semanticPrecisionControl,
  semanticResourceLimitFacts,
  semanticResourceLimitReason,
} from "./javascript/javascriptSemanticResourceLimits.js";
import type { WebBundleSemanticLimit } from "./webBundleScriptAnalysis.js";

type BundleObservations = WebBundleAnalysis["observations"];
type ChunkEdge = BundleObservations["chunks"]["edges"][number];
type WebMcpDeclaration = BundleObservations["webmcp_declarations"][number];
type Inference = WebBundleAnalysis["inferences"][number];
export const analyzeScript = (
  script: IncludedScript,
  accumulator: AnalysisAccumulator,
  precision?: JavaScriptSemanticPrecisionInput,
  memberMutationAllowance?: JavaScriptMemberMutationAllowance,
): {
  readonly routeFacts: JavaScriptRouteSourceFacts | null;
  readonly semanticLimits: readonly WebBundleSemanticLimit[];
} => {
  const file = parseCapturedJavaScriptSource(
    script.source.artifact.text,
    script.language,
  );
  if (file === null) {
    accumulator.failedScripts.push(script.script_key);
    return { routeFacts: null, semanticLimits: [] };
  }
  accumulator.parsedScripts += 1;
  if ((file.errors?.length ?? 0) > 0)
    accumulator.recoveredScripts.push(script.script_key);
  detectVendorFingerprints(script, accumulator);
  const index = completeSemanticSteps(
    indexJavaScriptBindingsWithReceiversSteps(
      file.program,
      undefined,
      precision,
      memberMutationAllowance,
    ),
  );
  completeSemanticSteps(index.indexAmbientWritesSteps());
  const { receivers } = index;
  const routeScan = completeSemanticSteps(
    JavaScriptRouteScan.createSteps(file, index, (finding) =>
      addFinding(script, accumulator, "routes", finding),
    ),
  );
  const openReceiverFacts = receivers.openReceivers;
  let mutationFactsIndexed = false;
  const isMapLookup = (
    node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  ): boolean => {
    const proof = isIntrinsicKeyedCollectionLookup(node, index.bindings);
    if (proof !== undefined) return proof;
    if (!mutationFactsIndexed) {
      completeSemanticSteps(index.indexMemberMutationFactsSteps());
      mutationFactsIndexed = true;
    }
    return (
      isIntrinsicKeyedCollectionLookup(node, index.bindings, index) === true
    );
  };
  const isXhrRequest = createXhrOpenRequestQuery(index);
  const rpc = createJavaScriptRpcScan(
    script.source.artifact.text,
    receivers.rpcClientRoots,
    index,
  );
  const clientSdk = createJavaScriptClientSdkScan(
    script.source.artifact.text,
    index,
  );
  traverseJavaScriptAst(file, {
    enter: (node, parent) => {
      accumulator.visitedNodes += 1;
      routeScan.inspect(node, parent);
      inspectNode(
        script,
        node,
        accumulator,
        openReceiverFacts,
        isMapLookup,
        index.bindings,
        isXhrRequest,
      );
      const endpoint = rpc.inspect(node);
      if (endpoint !== undefined)
        addFinding(script, accumulator, "endpoints", { ...endpoint, node });
      clientSdk.inspect(node);
    },
  });
  for (const endpoint of rpc.finish())
    if (endpoint !== undefined)
      addFinding(script, accumulator, "endpoints", endpoint);
  const sdkResult = clientSdk.finish();
  for (const endpoint of sdkResult.endpoints) {
    const value =
      endpoint.resolution === "partial"
        ? endpoint.value
        : sanitizeEndpointCandidate(endpoint.value);
    if (value === null) {
      addUnresolvedEndpoint(
        script,
        accumulator,
        endpoint.mechanism,
        endpoint.node,
      );
      continue;
    }
    const key = compositeKey([
      "sdk-finding",
      script.script_key,
      endpoint.sdk_profile,
      endpoint.mechanism,
      endpoint.method ?? null,
      endpoint.resolution ?? null,
      value,
      endpoint.argument_keys ?? [],
      endpoint.binding_evidence,
    ]);
    addFindingOnce(accumulator, key, () =>
      accumulator.endpoints.push({
        value,
        mechanism: endpoint.mechanism,
        location: location(script.script_key, endpoint.node),
        ...(endpoint.resolution === undefined
          ? {}
          : { resolution: endpoint.resolution }),
        sdk_profile: endpoint.sdk_profile,
        target_name: endpoint.target_name,
        binding_evidence: endpoint.binding_evidence,
        ...(endpoint.method === undefined ? {} : { method: endpoint.method }),
        ...(endpoint.argument_keys === undefined
          ? {}
          : { argument_keys: [...endpoint.argument_keys] }),
      }),
    );
  }
  for (const summary of sdkResult.clientSummaries)
    accumulator.sdkClients.push(summary);
  for (const deferred of sdkResult.deferredCalls)
    accumulator.deferredSdkCalls.push({
      profile: deferred.profile,
      value: deferred.value,
      mechanism: deferred.mechanism,
      target_name: deferred.target_name,
      ...(deferred.method === undefined ? {} : { method: deferred.method }),
      ...(deferred.argument_keys === undefined
        ? {}
        : { argument_keys: [...deferred.argument_keys] }),
      ...(deferred.receiver === undefined
        ? {}
        : { receiver: deferred.receiver }),
      ...(deferred.import_specifier === undefined
        ? {}
        : { import_specifier: deferred.import_specifier }),
      ...(deferred.imported_name === undefined
        ? {}
        : { imported_name: deferred.imported_name }),
      location: {
        script_key: script.script_key,
        line: deferred.location.start.line,
        column: deferred.location.start.column,
      },
    });
  if (index.bindings.observations.returnedReferenceWidenings.size > 0)
    accumulator.widenedScripts.push(script.script_key);
  // Finishing route recovery can itself exhaust a getter or alias budget.
  // Snapshot the evaluator's facts only after every consumer has finished.
  const routeFacts = completeSemanticSteps(routeScan.finishSteps());
  const { bindings } = index;
  const reached = new Set([
    ...bindings.observations.valueResourceLimits,
    ...bindings.observations.getterResourceLimits,
  ]);
  return {
    routeFacts,
    semanticLimits: [...reached].sort().map((resource) => ({
      reason: semanticResourceLimitReason(resource, bindings.precision),
      limit: semanticPrecisionControl(
        semanticResourceLimitFacts(resource, bindings.precision).control,
        bindings.precision,
      ),
    })),
  };
};

const inspectNode = (
  script: IncludedScript,
  node: t.Node,
  accumulator: AnalysisAccumulator,
  openReceiverFacts: ReadonlyMap<number, JavaScriptOpenReceiverFact>,
  isMapLookup: (
    node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  ) => boolean,
  bindings: JavaScriptSemanticAnalysisState,
  isXhrRequest: (node: t.Node) => boolean,
): void => {
  const moduleSource = semanticStaticModuleSource(node);
  if (moduleSource !== null)
    addEdge({
      script,
      specifier: moduleSource.value,
      kind: "static_import",
      node,
      accumulator,
    });
  else if (t.isImportExpression(node)) {
    const specifier = stringValue(node.source);
    if (specifier !== undefined)
      addEdge({
        script,
        specifier,
        kind: "dynamic_import",
        node,
        accumulator,
      });
  }
  if (
    !t.isCallExpression(node) &&
    !t.isOptionalCallExpression(node) &&
    !t.isNewExpression(node)
  )
    return;
  const name = calleeName(node.callee);
  const first = stringValue(node.arguments[0]);
  if (
    first !== undefined &&
    isUnmodifiedGlobalReference(node.callee, bindings, "require")
  )
    addEdge({
      script,
      specifier: first,
      kind: "require",
      node,
      accumulator,
    });
  if (
    !t.isNewExpression(node) &&
    (name === "importScripts" ||
      name === "self.importScripts" ||
      name === "globalThis.importScripts") &&
    isUnmodifiedGlobalReference(node.callee, bindings, "importScripts")
  )
    for (const argument of node.arguments) {
      const specifier = stringValue(argument);
      if (specifier === undefined) continue;
      addEdge({ script, specifier, kind: "worker_import", node, accumulator });
    }
  if (
    STATIC_ROUTE_CALL_NAMES.some(
      (candidate) => name === candidate || name.endsWith(`.${candidate}`),
    )
  ) {
    addRouteFrameworkInference({
      script,
      name,
      node,
      accumulator,
    });
  }
  const endpoint = endpointArgument(
    name,
    node.arguments,
    node.callee,
    openReceiverFacts.get(node.start ?? -1),
  );
  const mapLookup = isMapLookup(node);
  const xhrRequest = isXhrRequest(node);
  const knownRequest = isBrowserNetworkRequest(node, bindings) || xhrRequest;
  // A pure comma expression drops Navigator's receiver. Preserve the ambient
  // method as a candidate while excluding a source-local Navigator.
  const receiverlessBeacon =
    name === "navigator.sendBeacon" &&
    !t.isNewExpression(node) &&
    t.isSequenceExpression(unwrapJavaScriptExpression(node.callee).node) &&
    isUnmodifiedGlobalReference(
      unwrapPureJavaScriptSequenceExpression(node.callee),
      bindings,
      ["navigator", "sendBeacon"],
    );
  const networkEndpoint =
    endpoint !== undefined &&
    !mapLookup &&
    (knownRequest || !isNetworkRequestSpelling(name) || receiverlessBeacon)
      ? { ...endpoint, kind: knownRequest ? "endpoint" : endpoint.kind }
      : undefined;
  if (endpoint === undefined && knownRequest && !mapLookup)
    addProvenRequestEndpoint(
      script,
      node,
      name,
      xhrRequest,
      bindings,
      accumulator,
    );
  if (networkEndpoint?.kind === "candidate")
    addEndpointCandidate(
      script,
      node,
      name,
      networkEndpoint.value,
      accumulator,
    );
  else if (networkEndpoint !== undefined)
    addFinding(script, accumulator, "endpoints", {
      value: networkEndpoint.value,
      mechanism: `call:${name}`,
      node,
    });
  if (isWebMcpRegistrationCallee(node.callee))
    addWebMcpDeclaration(script, node, accumulator);
};

/** Match exact WebMCP receiver and method properties without flattening keys. */
const isWebMcpRegistrationCallee = (callee: t.Node): boolean => {
  const method = unwrapJavaScriptExpression(callee).node;
  if (!t.isMemberExpression(method) && !t.isOptionalMemberExpression(method))
    return false;
  if (
    semanticStaticPropertyKey(method.property, method.computed) !==
    "registerTool"
  )
    return false;

  const receiver = unwrapJavaScriptExpression(method.object).node;
  if (t.isIdentifier(receiver, { name: "modelContext" })) return true;
  return (
    (t.isMemberExpression(receiver) ||
      t.isOptionalMemberExpression(receiver)) &&
    semanticStaticPropertyKey(receiver.property, receiver.computed) ===
      "modelContext"
  );
};

interface AddEdgeContext {
  readonly script: IncludedScript;
  readonly specifier: string;
  readonly kind: ChunkEdge["kind"];
  readonly node: t.Node;
  readonly accumulator: AnalysisAccumulator;
}

const addEdge = (context: AddEdgeContext): void => {
  const key = `edge\0${context.script.script_key}\0${context.kind}\0${context.specifier}`;
  addFindingOnce(context.accumulator, key, () =>
    context.accumulator.edges.push({
      from_script_key: context.script.script_key,
      kind: context.kind,
      specifier: context.specifier,
      resolved_url:
        context.kind === "worker_import" ||
        isUrlLikeModuleSpecifier(context.specifier)
          ? resolveSpecifier(context.specifier, context.script.url)
          : null,
      location: location(context.script.script_key, context.node),
    }),
  );
};

const addEndpointCandidate = (
  script: IncludedScript,
  node: t.Node,
  name: string,
  rawValue: string,
  accumulator: AnalysisAccumulator,
): void => {
  const value = sanitizeEndpointCandidate(rawValue);
  if (value === null) return;
  const detector = `call:${name}:unverified-network-receiver`;
  const key = compositeKey([
    "endpoint-candidate",
    script.script_key,
    value,
    detector,
  ]);
  // This is a per-script candidate inventory, not a callsite list. Keep the
  // first representative source position without multiplying inline records.
  addFindingOnce(accumulator, key, () =>
    accumulator.inferences.push({
      kind: "endpoint_candidate",
      value,
      confidence: "low",
      basis: [basis(script, detector, node)],
    }),
  );
};

/**
 * A proven browser request whose URL the callee spelling did not classify:
 * the URL is XMLHttpRequest `open`'s second argument, otherwise the first.
 * A recoverable URL literal is an endpoint. Other present arguments retain
 * an unknown endpoint at their call site.
 */
const addProvenRequestEndpoint = (
  script: IncludedScript,
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  name: string,
  xhrRequest: boolean,
  bindings: JavaScriptSemanticAnalysisState,
  accumulator: AnalysisAccumulator,
): void => {
  const url = xhrRequest ? node.arguments[1] : node.arguments[0];
  if (url === undefined) return;
  const mechanism = `call:${name}`;
  const literal =
    stringValue(url) ?? literalFetchRequestConstructorUrl(node, url, bindings);
  if (literal !== undefined) {
    addFinding(script, accumulator, "endpoints", {
      value: literal,
      mechanism,
      node,
    });
    return;
  }
  addUnresolvedEndpoint(script, accumulator, mechanism, node);
};

const addUnresolvedEndpoint = (
  script: IncludedScript,
  accumulator: AnalysisAccumulator,
  mechanism: string,
  node: t.Node,
): void => {
  const site = location(script.script_key, node);
  addFindingOnce(
    accumulator,
    compositeKey([
      "unresolved-endpoint",
      mechanism,
      site.script_key,
      String(site.line),
      String(site.column),
    ]),
    () => accumulator.unresolvedEndpoints.push({ mechanism, location: site }),
  );
};

const addFinding = (
  script: IncludedScript,
  accumulator: AnalysisAccumulator,
  collection: "routes" | "endpoints",
  {
    value: rawValue,
    mechanism,
    node,
  }: {
    readonly value: string;
    readonly mechanism: string;
    readonly node: t.Node;
  },
): void => {
  const value = sanitizeEndpointCandidate(rawValue);
  if (value === null) {
    if (collection === "endpoints")
      addUnresolvedEndpoint(script, accumulator, mechanism, node);
    return;
  }
  const key = `finding\0${mechanism}\0${script.script_key}\0${value}`;
  addFindingOnce(accumulator, key, () =>
    accumulator[collection].push({
      value,
      mechanism,
      location: location(script.script_key, node),
    }),
  );
};

const addWebMcpDeclaration = (
  script: IncludedScript,
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  accumulator: AnalysisAccumulator,
): void => {
  const declaration = node.arguments[0];
  if (!t.isObjectExpression(declaration)) return;
  const name = objectString(declaration, "name");
  const description = objectString(declaration, "description");
  const camelSchema = staticObjectProperty(
    declaration,
    "inputSchema",
    isNullishJavaScriptSyntax,
  );
  const schemaProperty =
    camelSchema.status === "missing" ||
    (camelSchema.status === "explicit" &&
      isNullishJavaScriptSyntax(camelSchema.value))
      ? staticObjectProperty(
          declaration,
          "input_schema",
          isNullishJavaScriptSyntax,
        )
      : camelSchema;
  let schemaPropertyNames: readonly string[] = [];
  let schemaPropertyNamesCoverage: NonNullable<
    WebMcpDeclaration["schema_property_names_coverage"]
  > = "unknown";
  if (schemaProperty.status === "missing") {
    schemaPropertyNamesCoverage = "not_present";
  } else if (schemaProperty.status === "explicit") {
    const schema = schemaProperty.value;
    if (t.isObjectExpression(schema)) {
      const propertiesProperty = staticObjectProperty(
        schema,
        "properties",
        isNullishJavaScriptSyntax,
      );
      if (propertiesProperty.status === "missing") {
        schemaPropertyNamesCoverage = "not_present";
      } else if (propertiesProperty.status === "explicit") {
        const properties = propertiesProperty.value;
        if (t.isObjectExpression(properties)) {
          const projection = staticObjectPropertyNames(
            properties,
            isNullishJavaScriptSyntax,
          );
          if (
            projection.status === "complete" ||
            projection.status === "partial"
          ) {
            schemaPropertyNames = projection.names;
            schemaPropertyNamesCoverage = projection.status;
          }
        }
      }
    }
  }
  const metadata = {
    name: name ?? null,
    description: description ?? null,
    schema_property_names: [...new Set(schemaPropertyNames)].sort(),
    schema_property_names_coverage: schemaPropertyNamesCoverage,
  };
  // Deduplicate the metadata we return, preserving omission and descriptions.
  // Property names are a variable-length source-derived list: NUL-joins
  // would collapse ["a\0b"] with ["a", "b"] and drop a declaration.
  const key = compositeKey(["webmcp", script.script_key, metadata]);
  addFindingOnce(accumulator, key, () =>
    accumulator.webMcp.push({
      ...metadata,
      trust: "page-declared-untrusted",
      location: location(script.script_key, node),
    }),
  );
};

/** Inferences read from script text alone, without syntax or semantic facts. */
export const scriptTextInferences = (
  script: IncludedScript,
): AnalysisAccumulator["inferences"] => {
  const accumulator = createWebBundleAnalysisAccumulator();
  detectVendorFingerprints(script, accumulator);
  return accumulator.inferences;
};

const detectVendorFingerprints = (
  script: IncludedScript,
  accumulator: AnalysisAccumulator,
): void => {
  const text = script.source.artifact.text;
  for (const detector of vendorDetectors) {
    if (!detector.patterns.some((pattern) => text.includes(pattern))) continue;
    const key = `vendor\0${script.script_key}\0${detector.value}`;
    addFindingOnce(accumulator, key, () =>
      accumulator.inferences.push({
        kind: detector.kind,
        value: detector.value,
        confidence: detector.confidence,
        basis: [basis(script, detector.detector)],
      }),
    );
  }
};

interface RouteFrameworkContext {
  readonly script: IncludedScript;
  readonly name: string;
  readonly node: t.Node;
  readonly accumulator: AnalysisAccumulator;
}

const addRouteFrameworkInference = (context: RouteFrameworkContext): void => {
  const value =
    context.name.endsWith("useRoutes") ||
    context.name.endsWith("createBrowserRouter")
      ? "React Router-compatible route API"
      : "Generic route registration API";
  const key = `route-framework\0${context.script.script_key}\0${value}`;
  addFindingOnce(context.accumulator, key, () =>
    context.accumulator.inferences.push({
      kind: "route_framework",
      value,
      confidence: "medium",
      basis: [basis(context.script, `call:${context.name}`, context.node)],
    }),
  );
};

const basis = (script: IncludedScript, detector: string, node?: t.Node) => ({
  script_key: script.script_key,
  artifact_sha256: script.source.artifact.sha256,
  ...(node === undefined ? { line: null, column: null } : locationFields(node)),
  detector,
});

const vendorDetector = (
  value: string,
  detector: string,
  patterns: readonly string[],
  confidence: Inference["confidence"],
  kind: Inference["kind"] = "vendor_fingerprint",
) => ({ value, detector, patterns, confidence, kind });

const vendorDetectors = [
  vendorDetector(
    "webpack",
    "webpack-runtime",
    ["__webpack_require__"],
    "high",
    "bundle_runtime",
  ),
  vendorDetector(
    "Vite",
    "vite-runtime",
    ["__vite__", "import.meta.hot"],
    "medium",
    "bundle_runtime",
  ),
  vendorDetector(
    "React",
    "react-runtime",
    ["__REACT_DEVTOOLS_GLOBAL_HOOK__", "React.createElement"],
    "medium",
  ),
  vendorDetector("Vue", "vue-runtime", ["__VUE__", "createApp("], "medium"),
  vendorDetector(
    "Next.js",
    "next-runtime",
    ["__NEXT_DATA__", "/_next/"],
    "high",
  ),
  vendorDetector("Angular", "angular-runtime", ["ɵɵdefineComponent"], "high"),
  vendorDetector("Svelte", "svelte-runtime", ["svelte/internal"], "medium"),
  vendorDetector(
    "Supabase",
    "supabase-runtime",
    ["@supabase/supabase-js", "supabase-js", "PostgrestClient"],
    "medium",
  ),
] as const;
