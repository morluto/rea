import {
  isBrowserNetworkRequest,
  isNetworkRequestSpelling,
  isFetchCall,
  literalRequestConstructorUrl,
} from "./javascriptNetworkRequests.js";
import * as t from "@babel/types";
import { intrinsicPrototypeMemberMayHaveChanged } from "./javascriptSemanticEffectLog.js";
import { isIntrinsicKeyedCollectionLookup } from "./javascriptSemanticIntrinsicInstances.js";
import {
  traverseJavaScriptAst,
  traverseJavaScriptValueAst,
} from "./javascriptSemanticTraversal.js";
import { semanticIdentifierRole } from "./javascriptSemanticProjection.js";

import {
  hasScheme,
  htmlUrlText,
  stripQueryAndFragment,
} from "../artifactPathSyntax.js";
import {
  REDACTED_ENDPOINT_VALUE,
  removeTransportCredentials,
  sanitizeEndpointCandidate,
} from "../browserObservation.js";
import {
  electronCalleePath,
  electronCandidateAuthority,
} from "./electronStaticAnalysisValues.js";
import {
  addFindingOnce,
  addLocatedFinding,
} from "./javascriptStaticAnalysisFindings.js";
import {
  argumentNode,
  argumentValue,
  calleeName,
  endpointArgument as endpointArgumentHelper,
  prefixedArgument,
  range,
  rangeForOffsets,
  sourceSlice,
  staticFileExpressionPath,
} from "./javascriptStaticAnalysisHelpers.js";
import {
  stringValue,
  semanticStaticPropertyKey,
  semanticStaticPropertyName,
  staticJavaScriptTruthiness,
  staticObjectProperty,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import type {
  JavaScriptAnalysisAccumulator as AnalysisAccumulator,
  JavaScriptCallLike,
  JavaScriptEndpointInput as EndpointInput,
  JavaScriptFindingContext as FindingContext,
  JavaScriptReferenceInput as ReferenceInput,
} from "./javascriptStaticAnalysisState.js";
import {
  isScriptUrlReference,
  javaScriptReferenceSiteKey,
  VITE_OUTPUT_DEPENDENCY_PREFIX,
} from "./javascriptStaticAnalysisTypes.js";
import {
  resolveSemanticBindingState,
  semanticBindingLookupAt,
  semanticStableInitializer,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";
import {
  isUnmodifiedGlobalReference,
  isUnmodifiedImportMetaUrl,
} from "./javascriptSemanticGlobalReference.js";
import {
  evaluateSemanticExpression,
  evaluateSemanticExpressionProvenance,
} from "./javascriptSemanticValues.js";
import {
  semanticBindingAtRead,
  semanticTopLevelEffectFollowsCapture,
} from "./javascriptSemanticMutationInitializers.js";
import {
  semanticFactoryLoaderMemberAt,
  semanticRequireCallAt,
  semanticRequireLoaderAt,
  semanticModuleRequireCallAt,
  semanticModuleRequireReceiver,
} from "./javascriptSemanticRequireOrigin.js";

export const inspectCall = (
  source: string,
  node: JavaScriptCallLike,
  context: FindingContext,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  const { accumulator } = context;
  const name = calleeName(node.callee);
  const first = stringValue(node.arguments[0]);
  const deferredRequireResolve =
    isRequireResolveCall(node) &&
    semanticRequireLoaderAt(
      node,
      bindings,
      accumulator.factoryRequireBindingIds,
    ) !== "local";
  const unwrappedCallee = unwrapJavaScriptExpression(node.callee).node;
  const invocationMember =
    (t.isMemberExpression(unwrappedCallee) ||
      t.isOptionalMemberExpression(unwrappedCallee)) &&
    ["call", "apply"].includes(
      semanticStaticPropertyKey(
        unwrappedCallee.property,
        unwrappedCallee.computed,
      ) ?? "",
    );
  const deferredModuleRequire =
    semanticModuleRequireReceiver(node) !== undefined ||
    semanticModuleRequireCallAt(node, bindings, false) ||
    deferredRequireResolve ||
    (invocationMember &&
      semanticRequireCallAt(
        node,
        bindings,
        accumulator.factoryRequireBindingIds,
      ) !== undefined);
  if (deferredModuleRequire) accumulator.pendingModuleRequireCalls.push(node);
  const requireCall = deferredModuleRequire
    ? null
    : requireCallSpecifier(node, bindings, context);
  if (requireCall !== null)
    addReference(context, {
      node,
      kind: "require",
      specifier: requireCall.specifier,
      operation: requireCall.operation,
      ...(requireCall.resolutionBasePath === undefined
        ? {}
        : { resolutionBasePath: requireCall.resolutionBasePath }),
      ...(requireCall.loader === undefined
        ? {}
        : { loader: requireCall.loader }),
      ...(requireCall.loaderAuthority === undefined
        ? {}
        : { loaderAuthority: requireCall.loaderAuthority }),
    });
  const chunkLoad = chunkLoadSpecifier(node, bindings, context);
  if (chunkLoad !== null)
    addReference(context, {
      node,
      kind: "dynamic-import",
      specifier: chunkLoad.specifier,
    });
  for (const specifier of vitePreloadDependencySpecifiers(
    node,
    name,
    context.vitePreloadDependencyTable,
    bindings,
  ))
    addReference(context, { node, kind: "dynamic-import", specifier });
  const worker = t.isNewExpression(node) ? node : undefined;
  const workerConstructor =
    worker === undefined
      ? undefined
      : workerConstructorKind(worker.callee, bindings, context);
  if (
    workerConstructor !== undefined ||
    name === "Worker" ||
    name.endsWith(".Worker")
  ) {
    const script =
      workerConstructor === "browser" ||
      (workerConstructor === "node" &&
        worker !== undefined &&
        nodeWorkerEvalIsOff(worker, context))
        ? worker
        : undefined;
    const moduleUrl =
      script === undefined
        ? unknownModuleUrl
        : moduleUrlReference(
            script,
            workerConstructor === "node"
              ? (url) => context.pathIntrinsics?.(url, "source-url") === true
              : globalSourceUrl(bindings),
            context.source,
          );
    const anchoredPath =
      workerConstructor === "node" &&
      script !== undefined &&
      moduleUrl.specifier === undefined &&
      moduleUrl.expression === undefined
        ? sourceDirectoryWorkerPath(script, context)
        : undefined;
    addReference(context, {
      node,
      kind: "worker",
      ...moduleUrl,
      specifier: moduleUrl.specifier ?? anchoredPath,
      ...(anchoredPath === undefined ? {} : { pathBase: "source-directory" }),
    });
  }
  if (
    !t.isNewExpression(node) &&
    isUnmodifiedGlobalReference(node.callee, bindings, [
      "navigator",
      "serviceWorker",
      "register",
    ])
  )
    addReference(context, {
      node,
      kind: "service-worker",
      ...moduleUrlReference(node, globalSourceUrl(bindings), context.source),
    });
  if (context.workletModuleLoad?.(node) === true) {
    const argument = argumentNode(node.arguments[0]);
    const script =
      argument === undefined
        ? undefined
        : unwrapJavaScriptExpression(argument).node;
    const url =
      t.isNewExpression(script) &&
      isUnmodifiedGlobalReference(
        unwrapJavaScriptExpression(script.callee).node,
        bindings,
        "URL",
      )
        ? argumentNode(script.arguments[0])
        : script;
    addReference(
      context,
      {
        node,
        kind: "worklet",
        ...moduleUrlReference(node, globalSourceUrl(bindings), context.source),
      },
      url ?? node,
    );
  }
  inspectEndpointCall(node, name, first, context, bindings);
  inspectStorageCall(node, name, first, context, bindings);
  const renderer =
    name === "loadFile" ||
    name.endsWith(".loadFile") ||
    name === "loadURL" ||
    name.endsWith(".loadURL")
      ? context.rendererLoad?.(node.callee, node)
      : undefined;
  if (
    (name === "loadFile" || name.endsWith(".loadFile")) &&
    renderer !== undefined
  ) {
    const argument = argumentNode(node.arguments[0]);
    const filePath =
      first === undefined && argument !== undefined
        ? staticFileExpressionPath(argument, context.pathIntrinsics)
        : first === undefined
          ? undefined
          : { path: first, base: "literal-path" as const };
    if (filePath === undefined) accumulator.unknownFindings += 1;
    else
      addLocatedFinding(context, {
        collection: accumulator.roles,
        key: `role\0renderer\0${filePath.path}\0${filePath.base}`,
        node,
        value: {
          role: "renderer",
          path: filePath.path,
          ...(filePath.base === "source-directory"
            ? { path_base: "source-directory" as const }
            : {}),
          resolution_context: "filesystem-expression",
          mechanism: `call:${name}`,
          ...renderer,
          module_key: null,
          location: range(node),
        },
      });
  }
  if (
    (name === "loadURL" || name.endsWith(".loadURL")) &&
    renderer !== undefined
  ) {
    const url = first === undefined ? null : sanitizeEndpointCandidate(first);
    if (url === null) accumulator.unknownFindings += 1;
    else
      addLocatedFinding(context, {
        collection: accumulator.roles,
        key: `role\0renderer\0${url}`,
        node,
        value: {
          role: "renderer",
          path: url,
          resolution_context: "module-specifier",
          mechanism: `call:${name}`,
          ...renderer,
          module_key: null,
          location: range(node),
        },
      });
  }
};

const globalSourceUrl =
  (bindings: JavaScriptSemanticAnalysisState) =>
  (url: t.NewExpression): boolean =>
    isUnmodifiedGlobalReference(
      unwrapJavaScriptExpression(url.callee).node,
      bindings,
      "URL",
    ) && isUnmodifiedImportMetaUrl(argumentNode(url.arguments[1]), bindings);

type ModuleUrlReference = Pick<ReferenceInput, "specifier" | "expression">;

const unknownModuleUrl: ModuleUrlReference = { specifier: undefined };

const moduleUrlReference = (
  call: JavaScriptCallLike,
  isSourceUrl: (url: t.NewExpression) => boolean,
  source: string,
): ModuleUrlReference => {
  const argumentExpression = argumentNode(call.arguments[0]);
  if (argumentExpression === undefined) return unknownModuleUrl;
  const node = unwrapJavaScriptExpression(argumentExpression).node;
  if (!t.isNewExpression(node) || !isSourceUrl(node)) return unknownModuleUrl;
  const argument = argumentNode(node.arguments[0]);
  const specifier = stringValue(argument);
  if (argument === undefined || specifier === undefined)
    return unknownModuleUrl;
  const pathname = stripQueryAndFragment(specifier);
  if (
    pathname.length === 0 ||
    pathname.startsWith("/") ||
    /%(?![0-9a-f]{2})/iu.test(pathname) ||
    stripQueryAndFragment(htmlUrlText(specifier)) !== pathname
  )
    return unknownModuleUrl;

  if (moduleUrlCredentialsDependOnBase(specifier)) {
    const expression =
      call.start == null ||
      call.end == null ||
      argument.start == null ||
      argument.end == null
        ? REDACTED_ENDPOINT_VALUE
        : source.slice(call.start, argument.start) +
          JSON.stringify(REDACTED_ENDPOINT_VALUE) +
          source.slice(argument.end, call.end);
    return { specifier: undefined, expression };
  }
  return { specifier: removeTransportCredentials(specifier) };
};

const moduleUrlCredentialsDependOnBase = (specifier: string): boolean => {
  const absolute = specifier.includes("@") ? URL.parse(specifier) : null;
  if (
    absolute === null ||
    (absolute.username === "" && absolute.password === "")
  )
    return false;
  const relative = URL.parse(specifier, `${absolute.protocol}//base.invalid/`);
  return (
    relative !== null && relative.username === "" && relative.password === ""
  );
};

const sourceDirectoryWorkerPath = (
  worker: t.NewExpression,
  context: FindingContext,
): string | undefined => {
  const argument = argumentNode(worker.arguments[0]);
  const path =
    argument === undefined
      ? undefined
      : staticFileExpressionPath(argument, context.pathIntrinsics);
  return path?.base === "source-directory" ? path.path : undefined;
};

const nodeWorkerEvalIsOff = (
  worker: t.NewExpression,
  context: FindingContext,
): boolean => {
  if (worker.arguments.length < 2) return true;
  const options = argumentNode(worker.arguments[1]);
  if (options === undefined || t.isSpreadElement(options)) return false;
  const property = staticObjectProperty(
    unwrapJavaScriptExpression(options).node,
    "eval",
    context.expressionShapes.isNullish,
  );
  return (
    property.status === "missing" ||
    (property.status === "explicit" &&
      staticJavaScriptTruthiness(property.value) === false)
  );
};

const workerConstructorKind = (
  callee: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
  context: FindingContext,
): "browser" | "node" | undefined => {
  const node = unwrapJavaScriptExpression(callee).node;
  const member =
    t.isMemberExpression(node) &&
    semanticStaticPropertyName(node.property, node.computed) === "Worker";
  const root = unwrapJavaScriptExpression(member ? node.object : node).node;
  const provenNodeWorker = (): boolean =>
    context.nodeBuiltinExport?.(node, "Worker", ["worker_threads"]) === true;
  if (!t.isIdentifier(root))
    return member && provenNodeWorker() ? "node" : undefined;
  const browserGlobal = member
    ? ["globalThis", "window", "self"].includes(root.name)
    : root.name === "Worker";
  if (browserGlobal && isUnmodifiedGlobalReference(node, bindings, "Worker"))
    return "browser";
  const binding = resolveSemanticBindingState(bindings, root, root.name);
  const [origin] = binding?.directOrigins ?? [];
  return (binding?.runtimeImport === true &&
    binding.definitions.length === 1 &&
    binding.directOrigins.length === 1 &&
    origin !== undefined &&
    (origin.specifier === "worker_threads" ||
      origin.specifier === "node:worker_threads") &&
    (member
      ? origin.importedPath.length === 0
      : origin.importedPath.length === 1 &&
        origin.importedPath[0] === "Worker")) ||
    (binding !== undefined && provenNodeWorker())
    ? "node"
    : undefined;
};

const requireCallSpecifier = (
  node: JavaScriptCallLike,
  bindings: JavaScriptSemanticAnalysisState,
  context: FindingContext,
  index?: JavaScriptBindingIndex,
): {
  readonly specifier: string | undefined;
  readonly operation: "load" | "resolve";
  readonly resolutionBasePath?: string;
  readonly loader?: "commonjs-loader" | "factory-loader" | "create-require";
  readonly loaderAuthority?: "candidate";
} | null => {
  const call = semanticRequireCallAt(
    node,
    bindings,
    context.accumulator.factoryRequireBindingIds,
    index,
  );
  if (call === undefined || call.loader === "local") return null;
  if (call.loader === "unknown" || !call.sourceRelative) {
    context.accumulator.unknownFindings += 1;
    const candidate =
      !call.memberUnproven && call.loaderAuthority === "candidate"
        ? (argumentValue(call.arguments?.[0]) ?? undefined)
        : undefined;
    return {
      specifier: candidate,
      operation: call.operation,
      ...(candidate === undefined
        ? {}
        : { loaderAuthority: "candidate" as const }),
    };
  }
  return {
    operation: call.operation,
    specifier: argumentValue(call.arguments?.[0]),
    ...(call.sourceRelativePath === undefined
      ? {}
      : { resolutionBasePath: call.sourceRelativePath }),
    ...(call.loader === "commonjs-loader" ||
    call.loader === "factory-loader" ||
    call.loader === "create-require"
      ? { loader: call.loader }
      : {}),
  };
};

export const finishModuleRequireCalls = (
  context: FindingContext,
  index: JavaScriptBindingIndex,
): void => {
  for (const node of context.accumulator.pendingModuleRequireCalls) {
    const call = requireCallSpecifier(node, index.bindings, context, index);
    if (call !== null)
      addReference(context, {
        node,
        kind: "require",
        specifier: call.specifier,
        operation: call.operation,
        ...(call.resolutionBasePath === undefined
          ? {}
          : { resolutionBasePath: call.resolutionBasePath }),
        ...(call.loader === undefined ? {} : { loader: call.loader }),
        ...(call.loaderAuthority === undefined
          ? {}
          : { loaderAuthority: call.loaderAuthority }),
      });
  }
  context.accumulator.pendingModuleRequireCalls.length = 0;
  context.accumulator.references.sort(
    (left, right) => left.offset - right.offset,
  );
};

const isRequireResolveCall = (node: JavaScriptCallLike): boolean => {
  if (t.isNewExpression(node)) return false;
  const callee = unwrapJavaScriptExpression(node.callee).node;
  return (
    (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
    semanticStaticPropertyKey(callee.property, callee.computed) === "resolve"
  );
};

const chunkLoadSpecifier = (
  node: JavaScriptCallLike,
  bindings: JavaScriptSemanticAnalysisState,
  context: FindingContext,
): { readonly specifier: string | undefined } | null => {
  const loader = semanticFactoryLoaderMemberAt(
    node,
    bindings,
    context.accumulator.factoryRequireBindingIds,
    "e",
  );
  if (loader === undefined) return null;
  if (loader === "unknown") return { specifier: undefined };
  return { specifier: prefixedArgument("chunk:", node.arguments[0]) };
};

const vitePreloadDependencySpecifiers = (
  node: JavaScriptCallLike,
  name: string,
  table: FindingContext["vitePreloadDependencyTable"],
  bindings: JavaScriptSemanticAnalysisState,
): readonly (string | undefined)[] => {
  if (
    name !== "__vite__mapDeps" ||
    table === null ||
    !t.isArrayExpression(node.arguments[0])
  )
    return [];
  const callee = unwrapJavaScriptExpression(node.callee).node;
  const lookup = semanticBindingLookupAt(bindings, callee, name);
  if (lookup.kind !== "binding" && lookup.kind !== "uncertain-binding")
    return [];
  const projected = semanticBindingAtRead(lookup.binding, callee, bindings);
  const visible =
    projected.status === "ordered" ? projected.binding : lookup.binding;
  if (semanticStableInitializer(visible, bindings)?.node !== table.helper)
    return [];
  const indexes = node.arguments[0].elements;
  if (
    lookup.kind !== "binding" ||
    !node.arguments
      .slice(1)
      .every((argument) => isExplicitDefaultArgument(argument, bindings))
  )
    return indexes.map(() => undefined);
  return indexes.map((element) => {
    if (element === null || !t.isNumericLiteral(element)) return undefined;
    const index = element.value;
    return Number.isSafeInteger(index) && index >= 0
      ? viteDependencySpecifier(table.dependencies[index])
      : undefined;
  });
};

const viteDependencySpecifier = (
  dependency: string | undefined,
): string | undefined =>
  dependency === undefined ||
  dependency === "" ||
  dependency.startsWith(".") ||
  dependency.startsWith("/") ||
  hasScheme(dependency)
    ? dependency
    : `${VITE_OUTPUT_DEPENDENCY_PREFIX}${dependency}`;

const isExplicitDefaultArgument = (
  argument: t.CallExpression["arguments"][number],
  bindings: JavaScriptSemanticAnalysisState,
): boolean => {
  if (!t.isNode(argument)) return false;
  const value = unwrapJavaScriptExpression(argument).node;
  return (
    (t.isUnaryExpression(value) && value.operator === "void") ||
    (t.isIdentifier(value, { name: "undefined" }) &&
      isUnmodifiedGlobalReference(value, bindings, "undefined"))
  );
};

type ViteMapDepsFunction =
  | t.FunctionDeclaration
  | t.FunctionExpression
  | t.ArrowFunctionExpression;

export const indexVitePreloadDependencyTable = (
  program: t.Program,
  bindings: JavaScriptSemanticAnalysisState,
): FindingContext["vitePreloadDependencyTable"] => {
  const { erasedSyntaxNodes } = bindings;
  const helpers: ViteMapDepsFunction[] = [];
  traverseJavaScriptValueAst(program, erasedSyntaxNodes, {
    enter: (node) => {
      if (t.isFunctionDeclaration(node) && node.id?.name === "__vite__mapDeps")
        helpers.push(node);
      else if (
        t.isVariableDeclarator(node) &&
        t.isIdentifier(node.id, { name: "__vite__mapDeps" })
      ) {
        const init = node.init;
        if (t.isFunctionExpression(init) || t.isArrowFunctionExpression(init))
          helpers.push(init);
      }
    },
  });
  if (helpers.length !== 1) return null;
  const helper = helpers[0];
  if (helper === undefined) return null;
  const mapParameter = helper.params[1];
  const mapIdentifier = t.isAssignmentPattern(mapParameter)
    ? mapParameter.left
    : mapParameter;
  if (!t.isIdentifier(mapIdentifier)) return { helper, dependencies: [] };
  const tables: t.ArrayExpression[] = [];
  traverseJavaScriptValueAst(helper, erasedSyntaxNodes, {
    skip: (node) => t.isFunction(node),
    enter: (node) => {
      if (
        t.isAssignmentExpression(node) &&
        node.operator === "=" &&
        (t.isMemberExpression(node.left) ||
          t.isOptionalMemberExpression(node.left)) &&
        t.isIdentifier(node.left.object, { name: mapIdentifier.name }) &&
        semanticStaticPropertyName(node.left.property, node.left.computed) ===
          "f" &&
        t.isArrayExpression(node.right)
      )
        tables.push(node.right);
    },
  });
  if (tables.length !== 1) return { helper, dependencies: [] };
  const table = tables[0];
  if (table === undefined) return { helper, dependencies: [] };
  const spread = table.elements.findIndex((element) =>
    t.isSpreadElement(element),
  );
  const dependencies = (
    spread === -1 ? table.elements : table.elements.slice(0, spread)
  ).map((element) =>
    element === null || t.isSpreadElement(element)
      ? undefined
      : stringValue(element),
  );
  let escapedOrMutated = false;
  traverseJavaScriptValueAst(program, erasedSyntaxNodes, {
    skip: (node) => node === helper,
    enter: (node, parent, readAncestors) => {
      if (
        !t.isIdentifier(node, { name: "__vite__mapDeps" }) ||
        parent === null ||
        semanticIdentifierRole(node, parent, readAncestors) === null
      )
        return;
      const lookup = semanticBindingLookupAt(bindings, node, node.name);
      if (lookup.kind === "ambient" || lookup.kind === "captured") return;
      if (lookup.kind === "binding" || lookup.kind === "uncertain-binding") {
        const projected = semanticBindingAtRead(lookup.binding, node, bindings);
        const visible =
          projected.status === "ordered" ? projected.binding : lookup.binding;
        if (semanticStableInitializer(visible, bindings)?.node !== helper)
          return;
      }
      if (
        (t.isCallExpression(parent) || t.isOptionalCallExpression(parent)) &&
        parent.callee === node
      )
        return;
      escapedOrMutated = true;
    },
  });
  return {
    helper,
    dependencies: escapedOrMutated
      ? dependencies.map(() => undefined)
      : dependencies,
  };
};

const inspectEndpointCall = (
  node: JavaScriptCallLike,
  name: string,
  first: string | undefined,
  context: FindingContext,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  const networkAuthority = networkRequestAuthority(node, bindings, context);
  if (networkAuthority !== undefined) {
    const target = argumentNode(node.arguments[0]);
    if (target === undefined) return;
    const literal =
      stringValue(target) ??
      (requestTargetObjects(node, bindings, context) === "request"
        ? literalRequestConstructorUrl(target, bindings)
        : undefined);
    if (literal !== undefined) {
      addEndpoint(context, {
        node,
        kind: "network",
        value: literal,
        mechanism: `call:${name}`,
        ...(networkAuthority === "candidate"
          ? { interpretation: "candidate" }
          : {}),
      });
      return;
    }
    const reference = requestReferenceNode(target);
    const unwrapped = unwrapJavaScriptExpression(reference).node;
    if (
      t.isIdentifier(unwrapped) ||
      t.isMemberExpression(unwrapped) ||
      t.isOptionalMemberExpression(unwrapped)
    ) {
      context.accumulator.pendingNetworkCalls.push({ node, name });
      return;
    }
    addPartialNetworkEndpoint(context, node, name, target, networkAuthority);
    return;
  }
  if (isNetworkRequestSpelling(name)) return;
  if (first !== undefined && /(?:^|\.)(?:get|delete)$/u.test(name)) {
    if (
      endpointArgumentHelper(
        name,
        node.arguments,
        node.callee,
        context.openReceiverFacts?.get(node.start ?? -1),
      ) === undefined
    )
      return;
    const mapLookup = isIntrinsicKeyedCollectionLookup(node, bindings);
    if (mapLookup === true) return;
    if (mapLookup === undefined) {
      context.accumulator.pendingNetworkCalls.push({ node, name });
      return;
    }
  }
  inspectLiteralEndpointCall(node, name, context);
};

const inspectLiteralEndpointCall = (
  node: JavaScriptCallLike,
  name: string,
  context: FindingContext,
): void => {
  const receiverFact = context.openReceiverFacts?.get(node.start ?? -1);
  const endpoint = endpointArgumentHelper(
    name,
    node.arguments,
    node.callee,
    receiverFact,
  );
  if (endpoint !== undefined)
    addEndpoint(context, {
      node,
      kind: "network",
      value: endpoint.value,
      mechanism: `call:${name}`,
      ...(endpoint.kind === "candidate" &&
      context.xhrOpenRequest?.(node) !== true
        ? { interpretation: "candidate" }
        : {}),
    });
};

const networkRequestAuthority = (
  node: JavaScriptCallLike,
  bindings: JavaScriptSemanticAnalysisState,
  context: FindingContext,
): "proven" | "candidate" | undefined => {
  if (isBrowserNetworkRequest(node, bindings)) return "proven";
  const electron = electronNetRequest(node, context);
  if (electron !== undefined) return electron.authority;
  const callee = unwrapJavaScriptExpression(node.callee).node;
  if (
    (t.isCallExpression(node) || t.isOptionalCallExpression(node)) &&
    (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
    semanticStaticPropertyKey(callee.property, callee.computed) === "loadURL"
  ) {
    const renderer = context.rendererLoad?.(node.callee, node);
    return renderer === undefined
      ? undefined
      : renderer.loader_authority === "candidate"
        ? "candidate"
        : "proven";
  }
  return undefined;
};

const electronNetRequest = (
  node: JavaScriptCallLike,
  context: FindingContext,
):
  | {
      readonly api: "fetch" | "request";
      readonly authority: "proven" | "candidate";
    }
  | undefined => {
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
    return undefined;
  const path = electronCalleePath(node.callee, context);
  if (path?.length !== 2 || path[0] !== "net") return undefined;
  if (path[1] !== "fetch" && path[1] !== "request") return undefined;
  return {
    api: path[1],
    authority:
      electronCandidateAuthority(node.callee, context).loader_authority ??
      "proven",
  };
};

type RequestTargetObjects = "request" | "url" | "none";

const requestTargetObjects = (
  node: JavaScriptCallLike,
  bindings: JavaScriptSemanticAnalysisState,
  context: FindingContext,
): RequestTargetObjects => {
  const electron = electronNetRequest(node, context)?.api;
  if (electron === "request") return "none";
  return electron === "fetch" || isFetchCall(node, bindings)
    ? "request"
    : "url";
};

export const finishPartialNetworkEndpoints = (
  context: FindingContext,
  bindings: JavaScriptSemanticAnalysisState,
  index: JavaScriptBindingIndex,
): void => {
  for (const { node, name } of context.accumulator.pendingNetworkCalls) {
    const authority = networkRequestAuthority(node, bindings, context);
    if (authority === undefined) {
      if (!isIntrinsicKeyedCollectionLookup(node, bindings, index))
        inspectLiteralEndpointCall(node, name, context);
      continue;
    }
    const target = argumentNode(node.arguments[0]);
    if (target === undefined) continue;
    const resolved = resolvedRequestTarget(
      target,
      node,
      bindings,
      index,
      requestTargetObjects(node, bindings, context),
    );
    if (resolved !== undefined)
      addEndpoint(context, {
        node,
        kind: "network",
        value: resolved,
        mechanism: `call:${name}`,
        ...(authority === "candidate" ? { interpretation: "candidate" } : {}),
      });
    else addPartialNetworkEndpoint(context, node, name, target, authority);
  }
  context.accumulator.pendingNetworkCalls.length = 0;
  context.accumulator.endpoints.sort(
    (left, right) => left.offset - right.offset,
  );
};

const addPartialNetworkEndpoint = (
  context: FindingContext,
  node: JavaScriptCallLike,
  name: string,
  target: t.Node,
  authority: "proven" | "candidate",
): void =>
  addEndpoint(context, {
    node,
    kind: "network",
    value: sourceWithoutTransportCredentials(context.source, target),
    mechanism: `call:${name}`,
    ...(authority === "candidate" ? { interpretation: "candidate" } : {}),
    resolution: "partial",
  });

interface SourceEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const sourceWithoutTransportCredentials = (
  source: string,
  target: t.Node,
  joinedUrl: t.Node = target,
): string => {
  const texts = new Map<t.StringLiteral | t.TemplateElement, string>();
  traverseJavaScriptAst(target, {
    enter: (node) => {
      if (!t.isStringLiteral(node) && !t.isTemplateElement(node)) return;
      const cooked = cookedLiteral(node);
      if (cooked !== undefined) texts.set(node, cooked);
    },
  });
  const redacted = new Map(
    [...texts].map(([node, text]) => [node, removeTransportCredentials(text)]),
  );
  for (const pieces of urlTextSequences(joinedUrl))
    removeSplitUserinfo(pieces, redacted);
  const edits = [...redacted].flatMap(([node, text]): SourceEdit[] => {
    const cooked = texts.get(node)!;
    if (text === cooked) return [];
    const edit = literalEdit(source, node, cooked, text);
    return edit === undefined ? [] : [edit];
  });
  let value = sourceSlice(source, target);
  const base = target.start ?? 0;
  for (const edit of edits.sort((left, right) => right.start - left.start))
    value = `${value.slice(0, edit.start - base)}${edit.text}${value.slice(edit.end - base)}`;
  return value;
};

const cookedLiteral = (
  node: t.StringLiteral | t.TemplateElement,
): string | undefined => {
  const cooked = t.isStringLiteral(node) ? node.value : node.value.cooked;
  return typeof cooked === "string" ? cooked : undefined;
};

type UrlTextPiece = t.StringLiteral | t.TemplateElement | null;

const urlTextSequences = (target: t.Node): UrlTextPiece[][] => {
  const node = unwrapJavaScriptExpression(target).node;
  if (t.isObjectExpression(node))
    return node.properties.flatMap((property) =>
      t.isObjectProperty(property) ? urlTextSequences(property.value) : [],
    );
  return [urlTextPieces(node)];
};

const urlTextPieces = (input: t.Node): UrlTextPiece[] => {
  const pending: t.Node[] = [input];
  const pieces: UrlTextPiece[] = [];
  while (pending.length > 0) {
    const node = unwrapJavaScriptExpression(pending.pop()!).node;
    if (t.isStringLiteral(node) || t.isTemplateElement(node)) {
      pieces.push(node);
    } else if (t.isBinaryExpression(node, { operator: "+" })) {
      pending.push(node.right, node.left);
    } else if (t.isTemplateLiteral(node)) {
      for (let index = node.quasis.length - 1; index >= 0; index--) {
        const expression = node.expressions[index];
        if (expression !== undefined) pending.push(expression);
        pending.push(node.quasis[index]!);
      }
    } else {
      pieces.push(null);
    }
  }
  return pieces;
};

const OPEN_AUTHORITY = /^((?:[a-z][a-z\d+.-]*:)?\/\/|[/\\]{2,})[^/?#\\@]*$/iu;

const removeSplitUserinfo = (
  pieces: readonly UrlTextPiece[],
  redacted: Map<t.StringLiteral | t.TemplateElement, string>,
): void => {
  let open: { readonly index: number; readonly from: number } | undefined;
  for (let index = 0; index < pieces.length; index++) {
    const piece = pieces[index];
    const text = piece === null ? undefined : redacted.get(piece!);
    if (text === undefined) {
      open = undefined;
      continue;
    }
    if (open !== undefined) {
      const end = text.search(/[@/?#\\]/u);
      if (end === -1) continue;
      if (text[end] === "@") {
        const first = pieces[open.index]!;
        redacted.set(first, redacted.get(first)!.slice(0, open.from));
        for (let between = open.index + 1; between < index; between++) {
          const middle = pieces[between];
          if (middle !== null && middle !== undefined) redacted.set(middle, "");
        }
        redacted.set(piece!, text.slice(end + 1));
      }
      open = undefined;
    }
    const current = redacted.get(piece!)!;
    const prefix = OPEN_AUTHORITY.exec(current)?.[1];
    if (prefix !== undefined) open = { index, from: prefix.length };
  }
};

const literalEdit = (
  source: string,
  node: t.StringLiteral | t.TemplateElement,
  cooked: string,
  text: string,
): SourceEdit | undefined => {
  if (typeof node.start !== "number" || typeof node.end !== "number")
    return undefined;
  const quoted = t.isStringLiteral(node);
  const start = quoted ? node.start + 1 : node.start;
  const end = quoted ? node.end - 1 : node.end;
  if (source.slice(start, end) === cooked) return { start, end, text };
  return quoted
    ? { start: node.start, end: node.end, text: JSON.stringify(text) }
    : { start, end, text: text.replace(/[\\`]|\$\{/gu, "\\$&") };
};

const resolvedRequestTarget = (
  node: t.Node,
  site: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
  index: JavaScriptBindingIndex,
  objects: RequestTargetObjects,
): string | undefined => {
  const reference = requestReferenceNode(node);
  const expression = unwrapJavaScriptExpression(node).node;
  const capture = reference === expression ? site : expression;
  if (index.mayObserve(capture, reference)) return undefined;
  if (!requestInitializerPrecedesSite(reference, capture, bindings, index))
    return undefined;
  const evaluated = evaluateSemanticExpression(node, bindings);
  if (evaluated.status === "literal" && typeof evaluated.value === "string")
    return evaluated.value;
  return objects === "none" && reference === expression
    ? undefined
    : urlObjectRequestTarget(
        node,
        capture,
        bindings,
        index,
        objects === "request",
      );
};

const requestInitializerPrecedesSite = (
  reference: t.Node,
  site: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
  index: JavaScriptBindingIndex,
): boolean => {
  const binding = index.bindingForReferenceAt(reference);
  const initializer = semanticStableInitializer(binding, bindings);
  return (
    initializer !== undefined &&
    semanticTopLevelEffectFollowsCapture(
      initializer.node,
      site,
      bindings.parentsByNode,
    )
  );
};

const requestToStringReceiver = (target: t.Node): t.Node | undefined => {
  if (
    (t.isCallExpression(target) || t.isOptionalCallExpression(target)) &&
    target.arguments.length === 0
  ) {
    const callee = unwrapJavaScriptExpression(target.callee).node;
    if (
      (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
      semanticStaticPropertyName(callee.property, callee.computed) ===
        "toString"
    )
      return unwrapJavaScriptExpression(callee.object).node;
  }
  return undefined;
};

const requestReferenceNode = (node: t.Node): t.Node => {
  const target = unwrapJavaScriptExpression(node).node;
  return requestToStringReceiver(target) ?? target;
};

const urlObjectRequestTarget = (
  node: t.Node,
  site: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
  index: JavaScriptBindingIndex,
  requestObjects: boolean,
  seen = new Set<string>(),
  isToString = false,
): string | undefined => {
  const expression = unwrapJavaScriptExpression(node).node;
  const receiver = requestToStringReceiver(expression);
  const target = receiver ?? expression;
  isToString ||= receiver !== undefined;
  if (!t.isIdentifier(target) || index.mayObserve(site, target))
    return undefined;
  const binding = index.bindingForReferenceAt(target);
  if (binding === undefined || seen.has(binding.bindingId)) return undefined;
  seen.add(binding.bindingId);
  const stable = semanticStableInitializer(binding, bindings);
  if (
    stable === undefined ||
    !semanticTopLevelEffectFollowsCapture(
      stable.node,
      site,
      bindings.parentsByNode,
    )
  )
    return undefined;
  const initializer = stable.node;
  if (initializer === undefined) return undefined;
  const initialized = unwrapJavaScriptExpression(initializer).node;
  if (t.isIdentifier(initialized))
    return urlObjectRequestTarget(
      initialized,
      site,
      bindings,
      index,
      requestObjects,
      seen,
      isToString,
    );
  if (!isToString && requestObjects) {
    const requestUrl = literalRequestConstructorUrl(initialized, bindings);
    if (requestUrl !== undefined) return requestUrl;
  }
  if (!t.isNewExpression(initialized)) return undefined;
  if (!isUnmodifiedGlobalReference(initialized.callee, bindings, "URL"))
    return undefined;
  if (
    ["toString", "valueOf"].some((method) =>
      intrinsicPrototypeMemberMayHaveChanged(bindings, "URL", method),
    )
  )
    return undefined;
  const input = stringValue(initialized.arguments[0]);
  if (input === undefined) return undefined;
  if (initialized.arguments.length === 1) {
    try {
      return new URL(input).href;
    } catch {
      return undefined;
    }
  }
  if (initialized.arguments.length !== 2) return undefined;
  const base = stringValue(initialized.arguments[1]);
  if (base === undefined) return undefined;
  try {
    return new URL(input, base).href;
  } catch {
    return undefined;
  }
};

export const inspectRpcNode = (node: t.Node, context: FindingContext): void => {
  const rpc = context.rpcScan.inspect(node);
  if (rpc !== undefined)
    addEndpoint(context, { node, kind: "network", ...rpc });
};

export function* finishRpcScanSteps(
  context: FindingContext,
): Generator<void, void> {
  for (const rpc of context.rpcScan.finish()) {
    if (rpc !== undefined) addEndpoint(context, { kind: "network", ...rpc });
    yield;
  }
}

export const inspectClientSdkNode = (
  node: t.Node,
  context: FindingContext,
): void => {
  context.clientSdkScan?.inspect(node);
};

export function* finishClientSdkScanSteps(
  context: FindingContext,
): Generator<void, void> {
  if (context.clientSdkScan === undefined) return;
  const result = context.clientSdkScan.finish();
  for (const endpoint of result.endpoints) {
    addEndpoint(context, {
      node: endpoint.node,
      kind: "network",
      value: endpoint.value,
      mechanism: endpoint.mechanism,
      sdkProfile: endpoint.sdk_profile,
      targetName: endpoint.target_name,
      bindingEvidence: endpoint.binding_evidence,
      ...(endpoint.resolution === undefined
        ? {}
        : { resolution: endpoint.resolution }),
      ...(endpoint.method === undefined ? {} : { method: endpoint.method }),
      ...(endpoint.argument_keys === undefined
        ? {}
        : { argumentKeys: endpoint.argument_keys }),
    });
    yield;
  }
  for (const summary of result.clientSummaries)
    context.accumulator.sdkClients.push(summary);
  for (const deferred of result.deferredCalls) {
    const { offset, ...serializable } = deferred;
    context.accumulator.deferredSdkCalls.push({
      offset: offset ?? 0,
      value: serializable,
    });
  }
}

const inspectStorageCall = (
  node: JavaScriptCallLike,
  name: string,
  first: string | undefined,
  context: FindingContext,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  if (name === "Database" || name.endsWith(".Database")) {
    context.accumulator.pendingSqliteCalls.push({ node, name });
    return;
  }
  const receiverFact = context.openReceiverFacts?.get(node.start ?? -1);
  const storage =
    receiverFact === "local" ||
    receiverFact === "local-indexed-db" ||
    receiverFact === "local-cache-storage"
      ? undefined
      : receiverFact === "indexed-db"
        ? "indexed-db"
        : receiverFact === "cache-storage"
          ? "cache-storage"
          : browserStorageKind(node.callee, bindings);
  if (storage === undefined) return;
  addLocatedFinding(context, {
    collection: context.accumulator.storage,
    key: `storage\0${storage}\0${first ?? ""}`,
    node,
    value: {
      kind: storage,
      name: first ?? null,
      mechanism: `call:${name}`,
      module_key: null,
      location: range(node),
    },
  });
};

const browserStorageKind = (
  callee: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
):
  | "local-storage"
  | "session-storage"
  | "indexed-db"
  | "cache-storage"
  | undefined => {
  callee = unwrapJavaScriptExpression(callee).node;
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return undefined;
  const method = semanticStaticPropertyKey(callee.property, callee.computed);
  if (method === null) return undefined;
  if (["getItem", "setItem", "removeItem", "clear", "key"].includes(method)) {
    if (isUnmodifiedGlobalReference(callee, bindings, ["localStorage", method]))
      return "local-storage";
    if (
      isUnmodifiedGlobalReference(callee, bindings, ["sessionStorage", method])
    )
      return "session-storage";
  }
  if (isUnmodifiedGlobalReference(callee, bindings, ["indexedDB", "open"]))
    return "indexed-db";
  if (isUnmodifiedGlobalReference(callee, bindings, ["caches", "open"]))
    return "cache-storage";
  return undefined;
};

export const finishSqliteStorageCalls = (
  context: FindingContext,
  bindings: JavaScriptSemanticAnalysisState,
  index: JavaScriptBindingIndex,
): void => {
  for (const { node, name } of context.accumulator.pendingSqliteCalls) {
    const callee = unwrapJavaScriptExpression(node.callee).node;
    const provenance = evaluateSemanticExpressionProvenance(callee, bindings);
    const changed = index.mayObserve(node, callee);
    if (!changed && t.isIdentifier(callee) && provenance.status === "local")
      continue;
    const origin =
      provenance.status === "module" ? provenance.origins[0] : undefined;
    const path = origin?.importedPath;
    const imported = origin?.resolutionMode !== "require";
    const known =
      !changed &&
      origin !== undefined &&
      ((origin.specifier === "better-sqlite3" &&
        ((origin.resolutionMode === "require" && path?.length === 0) ||
          (imported && path?.length === 1 && path[0] === "default"))) ||
        (origin.specifier === "sqlite3" &&
          ((path?.length === 1 && path[0] === "Database") ||
            (imported &&
              path?.length === 2 &&
              (path[0] === "default" || path[0] === "*") &&
              path[1] === "Database"))));
    const first = stringValue(node.arguments[0]);
    addLocatedFinding(context, {
      collection: context.accumulator.storage,
      key: `storage\0sqlite\0${known ? "api" : "candidate"}\0${first ?? ""}`,
      node,
      value: {
        kind: "sqlite",
        name: first ?? null,
        mechanism: `call:${name}`,
        ...(known ? {} : { interpretation: "candidate" as const }),
        module_key: null,
        location: range(node),
      },
    });
  }
  context.accumulator.pendingSqliteCalls.length = 0;
  context.accumulator.storage.sort((left, right) => left.offset - right.offset);
};

export const addReference = (
  context: FindingContext,
  input: ReferenceInput,
  urlExpression?: t.Node,
): void => {
  const specifier =
    input.specifier === undefined
      ? null
      : urlExpression === undefined
        ? input.specifier
        : removeTransportCredentials(input.specifier);
  const reference =
    specifier === null
      ? {
          specifier: null,
          expression:
            input.expression ??
            (urlExpression === undefined
              ? sourceSlice(context.source, input.node)
              : sourceWithoutTransportCredentials(
                  context.source,
                  input.node,
                  urlExpression,
                )),
        }
      : { specifier, expression: null };
  const location = range(input.node);
  const identity =
    specifier === null && isScriptUrlReference(input.kind)
      ? `site\0${javaScriptReferenceSiteKey(location)}`
      : `value\0${reference.specifier ?? reference.expression}`;
  addLocatedFinding(context, {
    collection: context.accumulator.references,
    key: `reference\0${input.kind}\0${input.operation ?? "load"}\0${identity}\0${input.resolutionBasePath ?? ""}`,
    node: input.node,
    value: {
      kind: input.kind,
      operation: input.operation ?? "load",
      ...reference,
      ...(input.resolutionBasePath === undefined
        ? {}
        : { resolution_base_path: input.resolutionBasePath }),
      ...(input.loader === undefined ? {} : { loader: input.loader }),
      ...(input.loaderAuthority === undefined
        ? {}
        : { loader_authority: input.loaderAuthority }),
      ...(input.pathBase === undefined ? {} : { path_base: input.pathBase }),
      module_key: null,
      location,
    },
  });
};

export const addEndpoint = (
  context: FindingContext,
  input: EndpointInput,
): void => {
  const sanitized =
    input.resolution === "partial"
      ? input.value
      : sanitizeEndpointCandidate(input.value);
  const value = sanitized ?? REDACTED_ENDPOINT_VALUE;
  const resolution = sanitized === null ? "partial" : input.resolution;
  addLocatedFinding(context, {
    collection: context.accumulator.endpoints,
    key:
      input.sdkProfile === undefined
        ? `endpoint\0${input.kind}\0${input.interpretation ?? "literal"}\0${resolution ?? "exact"}\0${value}`
        : `endpoint\0sdk\0${JSON.stringify([
            input.sdkProfile,
            input.method ?? null,
            resolution ?? null,
            input.mechanism,
            value,
            input.argumentKeys ?? [],
            input.bindingEvidence ?? null,
          ])}`,
    node: input.node,
    value: {
      kind: input.kind,
      value,
      mechanism: input.mechanism,
      ...(input.interpretation === undefined
        ? {}
        : { interpretation: input.interpretation }),
      ...(resolution === undefined ? {} : { resolution }),
      ...(input.method === undefined ? {} : { method: input.method }),
      ...(input.sdkProfile === undefined
        ? {}
        : { sdk_profile: input.sdkProfile }),
      ...(input.targetName === undefined
        ? {}
        : { target_name: input.targetName }),
      ...(input.argumentKeys === undefined
        ? {}
        : { argument_keys: input.argumentKeys }),
      ...(input.bindingEvidence === undefined
        ? {}
        : { binding_evidence: input.bindingEvidence }),
      module_key: null,
      location: range(input.node),
    },
  });
};

export const addSourceMapDirectives = (
  source: string,
  comments: readonly t.Comment[],
  accumulator: AnalysisAccumulator,
): void => {
  for (const comment of comments) {
    const start = comment.start;
    const end = comment.end;
    if (
      start === undefined ||
      start === null ||
      end === undefined ||
      end === null
    )
      continue;
    const commentSource = source.slice(
      start,
      comment.type === "CommentBlock" ? end - 2 : end,
    );
    if (
      !(commentSource.startsWith("//") || commentSource.startsWith("/*")) ||
      !(commentSource[2] === "#" || commentSource[2] === "@")
    )
      continue;
    const nameOffset = commentSource.slice(3).search(/\S/u);
    if (nameOffset === -1) continue;
    const nameStart = 3 + nameOffset;
    if (!commentSource.startsWith("sourceMappingURL", nameStart)) continue;
    const nameEnd = nameStart + "sourceMappingURL".length;
    const equalsOffset = commentSource.slice(nameEnd).search(/\S/u);
    if (equalsOffset === -1) continue;
    const equalsStart = nameEnd + equalsOffset;
    if (!commentSource.startsWith("=", equalsStart)) continue;
    const urlOffset = commentSource.slice(equalsStart + 1).search(/\S/u);
    if (urlOffset === -1) continue;
    const declaredStart = equalsStart + 1 + urlOffset;
    const terminator = commentSource.slice(declaredStart).search(/\s/u);
    const declaredEnd =
      terminator === -1 ? commentSource.length : declaredStart + terminator;
    if (declaredEnd === declaredStart) continue;
    const declared = removeTransportCredentials(
      commentSource.slice(declaredStart, declaredEnd),
    );
    const location = rangeForOffsets(source, start, start + declaredEnd);
    addFindingOnce(accumulator, `source-map\0${declared}`, () =>
      accumulator.sourceMaps.push({ declared_url: declared, location }),
    );
  }
};
