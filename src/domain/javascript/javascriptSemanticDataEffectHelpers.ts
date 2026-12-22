import * as t from "@babel/types";
import { knownCoverage } from "../coverageAccumulator.js";

import { BUILTIN_RESOURCE_METHODS } from "./javascriptBuiltinResourceMethods.js";
import {
  isSemanticModuleConversion,
  semanticConvertedBuiltinExport,
} from "./javascriptModuleInterop.js";
import { semanticBuiltinNamespacePath } from "./javascriptSemanticProvenance.js";
import type { SemanticCapturedSelection } from "./javascriptSemanticProjectedSources.js";
import {
  readSemanticConvertedBuiltinExport,
  semanticRequireOriginReaders,
} from "./javascriptSemanticRequireOriginSlot.js";
import {
  semanticRequireOrigin,
  semanticRequireOriginCandidate,
  semanticRequireExportsIdentity,
  semanticGlobalProcessOrigin,
  semanticMutableBuiltinOrigin,
} from "./javascriptSemanticRequireOrigin.js";
import type {
  JavaScriptModuleOrigin,
  JavaScriptSemanticCallable,
  JavaScriptSemanticProjectedResultBinding,
} from "./javascriptSemanticIr.js";
import {
  evaluateSemanticProvenance,
  evaluateSemanticProvenanceAtRead,
} from "./javascriptSemanticValues.js";
import {
  semanticPropertyPathKeyMatches,
  type JavaScriptSemanticPropertyPath,
} from "./javascriptSemanticPropertyPaths.js";

import { semanticCallableIdForNode } from "./javascriptSemanticProjection.js";
import {
  semanticBindingAtRead,
  semanticTopLevelEffectFollowsCapture,
} from "./javascriptSemanticMutationInitializers.js";
import { createSemanticCallableIdStack } from "./javascriptSemanticCallableStack.js";
import { bindingMemberEffectMayPrecedeReads } from "./javascriptSemanticEffectLog.js";
import {
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
  type JavaScriptSemanticRequiredModuleEffect,
} from "./javascriptSemanticState.js";
import { traverseJavaScriptValueAst } from "./javascriptSemanticTraversal.js";
import {
  stringValue,
  semanticMemberChain,
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { semanticConsumerMemo } from "./javascriptSemanticConsumer.js";

export interface SemanticProjectedBinding extends JavaScriptSemanticProjectedResultBinding {
  readonly identifier: t.Identifier;
}

export const assignedSemanticResultBindings = (
  node: t.Node,
  ancestors: readonly t.Node[],
  state: JavaScriptSemanticAnalysisState,
): SemanticProjectedBinding[] => {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const owner = ancestors[index];
    if (owner === undefined) continue;
    let pattern: t.Node | undefined;
    let source: t.Node | null = null;
    if (t.isVariableDeclarator(owner)) {
      pattern = owner.id;
      source = owner.init ?? null;
    } else if (t.isAssignmentExpression(owner, { operator: "=" })) {
      pattern = owner.left;
      source = owner.right;
    }
    if (
      pattern !== undefined &&
      source !== null &&
      assignedSourceIs(node, source)
    )
      return projectedPatternBindings(pattern, state);
    if (semanticCallableIdForNode(owner) !== null) return [];
  }
  return [];
};

const assignedSourceIs = (node: t.Node, source: t.Node): boolean => {
  let value = source;
  while (true) {
    if (t.isAwaitExpression(value)) value = value.argument;
    else {
      const unwrapped = unwrapJavaScriptExpression(value).node;
      if (unwrapped === value) break;
      value = unwrapped;
    }
  }
  return value === node;
};

const projectedPatternBindings = (
  pattern: t.Node,
  state: JavaScriptSemanticAnalysisState,
): SemanticProjectedBinding[] => {
  const output: SemanticProjectedBinding[] = [];
  const visit = (
    current: t.Node,
    path: readonly (string | number | null)[],
    partial: boolean,
  ): void => {
    if (t.isIdentifier(current)) {
      const binding = resolveSemanticBindingState(state, current, current.name);
      if (binding !== undefined)
        output.push({
          bindingId: binding.bindingId,
          identifier: current,
          projectionPath: path,
          resolution: knownCoverage(!partial, "data-effect projection partial"),
        });
      return;
    }
    if (t.isAssignmentPattern(current)) return visit(current.left, path, true);
    if (t.isRestElement(current))
      return visit(current.argument, [...path, null], true);
    if (t.isObjectPattern(current)) {
      for (const property of current.properties) {
        if (t.isRestElement(property))
          visit(property.argument, [...path, null], true);
        else
          visit(
            property.value,
            [
              ...path,
              semanticStaticPropertyKey(property.key, property.computed),
            ],
            partial ||
              semanticStaticPropertyKey(property.key, property.computed) ===
                null,
          );
      }
    } else if (t.isArrayPattern(current)) {
      current.elements.forEach((element, index) => {
        if (element !== null) visit(element, [...path, index], partial);
      });
    }
  };
  visit(pattern, [], false);
  return output;
};

export const semanticProjectedBindingFacts = (
  bindings: readonly SemanticProjectedBinding[],
): JavaScriptSemanticProjectedResultBinding[] =>
  bindings.map(({ identifier: _identifier, ...fact }) => fact);

export const scalarAssignedResultBinding = (
  bindings: readonly SemanticProjectedBinding[],
): string | null =>
  bindings.length === 1 && bindings[0]?.projectionPath.length === 0
    ? (bindings[0]?.bindingId ?? null)
    : null;

export interface DataEffectTraversalContext {
  readonly state: JavaScriptSemanticAnalysisState;
  readonly callableIds: ReadonlySet<string>;
  readonly callableStack: string[];
  readonly ancestors: t.Node[];
}

export const createDataEffectTraversalContext = (
  state: JavaScriptSemanticAnalysisState,
  callables: readonly JavaScriptSemanticCallable[],
): DataEffectTraversalContext => ({
  state,
  callableIds: new Set(callables.map(({ callableId }) => callableId)),
  callableStack: [],
  ancestors: [],
});

export const builtinDataEffectCallablePath = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
  specifiers: readonly string[],
): readonly string[] | null => {
  return builtinDataEffectCallablePathWithAuthority(
    callee,
    state,
    specifiers,
    false,
  );
};

export const builtinDataEffectIdentity = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
  specifiers: readonly string[],
): {
  readonly path: readonly string[];
  readonly builtinAuthority?: "candidate";
} | null => {
  const proven = builtinDataEffectCallablePathWithAuthority(
    callee,
    state,
    specifiers,
    false,
  );
  if (proven !== null) return { path: proven };
  const candidate = builtinDataEffectCallablePathWithAuthority(
    callee,
    state,
    specifiers,
    true,
  );
  return candidate === null
    ? null
    : { path: candidate, builtinAuthority: "candidate" };
};

export const semanticDefaultHttpProtocol = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
): "http:" | "https:" | undefined => {
  for (const family of ["http", "https"] as const) {
    const identity = builtinDataEffectIdentity(callee, state, [
      family,
      `node:${family}`,
    ]);
    if (
      identity?.builtinAuthority === undefined &&
      identity?.path.length === 1 &&
      (identity.path[0] === "request" || identity.path[0] === "get") &&
      !requiredModuleChanged(family, ["globalAgent", "protocol"], callee, state)
    )
      return family === "http" ? "http:" : "https:";
  }
  return undefined;
};

const builtinDataEffectCallablePathWithAuthority = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
  specifiers: readonly string[],
  allowCandidate: boolean,
): readonly string[] | null => {
  const expression = unwrapJavaScriptExpression(callee).node;
  if (expression !== callee)
    return builtinDataEffectCallablePathWithAuthority(
      expression,
      state,
      specifiers,
      allowCandidate,
    );
  if (t.isSequenceExpression(expression)) {
    const final = expression.expressions.at(-1);
    return final === undefined
      ? null
      : builtinDataEffectCallablePathWithAuthority(
          final,
          state,
          specifiers,
          allowCandidate,
        );
  }
  const converted = convertedBuiltinOrigin(callee, state, allowCandidate);
  const required =
    converted?.origin ??
    (allowCandidate ? semanticRequireOriginCandidate : semanticRequireOrigin)(
      callee,
      state,
    )?.origin;
  if (required !== undefined) {
    const origin = builtinNamespaceOrigin(required);
    return specifiers.some(
      (specifier) => specifier.replace(/^node:/u, "") === origin.specifier,
    ) &&
      !requiredModuleChanged(
        required.specifier,
        required.importedPath,
        converted?.capturedSelections === undefined
          ? (converted?.capture ?? callee)
          : {
              at: converted.capture,
              capturedSelections: converted.capturedSelections,
            },
        state,
        true,
        undefined,
        allowCandidate,
        allowCandidate && required.loaderAuthority !== "candidate",
      )
      ? origin.importedPath
      : null;
  }
  if (t.isIdentifier(callee)) {
    const binding = resolveSemanticBindingState(state, callee, callee.name);
    const path = builtinBindingPath(
      binding,
      state,
      specifiers,
      callee,
      allowCandidate,
      [],
      true,
    );
    return path;
  }
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return null;
  if (!t.isIdentifier(callee.object)) {
    const method = semanticStaticPropertyKey(callee.property, callee.computed);
    const receiver = semanticBoundMemberPath(callee.object, state);
    if (method !== null && receiver !== undefined) {
      const provenance = evaluateSemanticProvenance(receiver.binding, state);
      const sourceOrigin = builtinProvenanceOrigin(provenance, allowCandidate, [
        ...receiver.path,
        method,
      ]);
      if (sourceOrigin !== undefined) {
        const origin = builtinNamespaceOrigin({
          ...sourceOrigin,
          importedPath: [...sourceOrigin.importedPath, ...receiver.path],
        });
        if (
          specifiers.some(
            (specifier) =>
              specifier.replace(/^node:/u, "") === origin.specifier,
          )
        )
          return builtinBindingPath(
            receiver.binding,
            state,
            specifiers,
            callee,
            allowCandidate,
            [...receiver.path, method],
            true,
          ) !== null
            ? [...origin.importedPath, method]
            : null;
      }
    }
    const source = semanticExpressionModuleOrigin(
      callee.object,
      state,
      new Set(),
      allowCandidate,
    );
    if (method === null || source === undefined) return null;
    const origin = builtinNamespaceOrigin(source);
    return specifiers.some(
      (specifier) => specifier.replace(/^node:/u, "") === origin.specifier,
    ) &&
      !requiredModuleChanged(
        origin.specifier,
        [...source.importedPath, method],
        callee,
        state,
        true,
        callee.object,
        allowCandidate,
        allowCandidate && source.loaderAuthority !== "candidate",
      )
      ? [...origin.importedPath, method]
      : null;
  }
  const binding = resolveSemanticBindingState(
    state,
    callee.object,
    callee.object.name,
  );
  const method = semanticStaticPropertyKey(callee.property, callee.computed);
  if (method === null) return null;
  const resolvedPath = builtinBindingPath(
    binding,
    state,
    specifiers,
    callee,
    allowCandidate,
    [method],
    true,
  );
  if (resolvedPath !== null) return [...resolvedPath, method];
  const initializer = binding?.initializers[0];
  if (
    initializer === undefined ||
    binding?.initializers.length !== 1 ||
    (!t.isMemberExpression(initializer.node) &&
      !t.isOptionalMemberExpression(initializer.node))
  ) {
    return null;
  }
  const provenance = evaluateSemanticProvenance(binding, state);
  const sourceOrigin = builtinProvenanceOrigin(provenance, allowCandidate, [
    method,
  ]);
  if (sourceOrigin === undefined) return null;
  const origin = builtinNamespaceOrigin(sourceOrigin);
  const selected = [...origin.importedPath, method];
  return specifiers.some(
    (specifier) => specifier.replace(/^node:/u, "") === origin.specifier,
  ) &&
    builtinBindingPath(
      binding,
      state,
      specifiers,
      initializer.node,
      allowCandidate,
      [method],
      true,
    )?.length === 0 &&
    !requiredModuleChanged(
      sourceOrigin.specifier,
      selected,
      callee,
      state,
      true,
      initializer.node,
      allowCandidate,
      allowCandidate && sourceOrigin.loaderAuthority !== "candidate",
    )
    ? [method]
    : null;
};

const readConvertedBuiltinCandidate: typeof readSemanticConvertedBuiltinExport =
  (node, state) => semanticConvertedBuiltinExport(node, state)?.origin;

const convertedBuiltinCandidate = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
  allowCandidate: boolean,
) => {
  const converted = semanticConvertedBuiltinExport(node, state);
  return allowCandidate || converted?.origin.loaderAuthority !== "candidate"
    ? converted
    : undefined;
};

const EVENT_EMITTER_INSTANCE = [["events", ["prototype"]]] as const;

const BUILTIN_MODULE_SHARED_MARKERS: Readonly<
  Record<string, readonly (readonly [string, readonly string[]])[]>
> = {
  cluster: EVENT_EMITTER_INSTANCE,
  process: EVENT_EMITTER_INSTANCE,
  stream: [
    ["stream", ["Stream"]],
    ["events", []],
  ],
};

const CONSTRUCTOR_PROTOTYPE = ["constructor", "prototype"] as const;

const convertedModuleMayBeMarked = (
  origin: JavaScriptModuleOrigin,
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const markerMayHaveChanged = (
    specifier: string,
    path: readonly string[] = [],
  ): boolean =>
    [path, [...path, ...CONSTRUCTOR_PROTOTYPE]].some((owner) =>
      ["__esModule", "__proto__"].some((key) => {
        const observesPrototype = key === "__proto__";
        return requiredModuleChanged(
          specifier,
          [...owner, key],
          node,
          state,
          !observesPrototype,
          undefined,
          origin.loaderAuthority === "candidate",
          false,
          undefined,
          observesPrototype,
        );
      }),
    );
  return (
    markerMayHaveChanged(origin.specifier) ||
    (
      BUILTIN_MODULE_SHARED_MARKERS[builtinNamespaceOrigin(origin).specifier] ??
      []
    ).some(([specifier, path]) => markerMayHaveChanged(specifier, path))
  );
};

const convertedBuiltinOrigin = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
  allowCandidate: boolean,
) => {
  const candidate = convertedBuiltinCandidate(node, state, allowCandidate);
  return candidate !== undefined &&
    !convertedModuleMayBeMarked(
      candidate.origin,
      candidate.conversionCall,
      state,
    )
    ? candidate
    : undefined;
};

semanticRequireOriginReaders.converted = (node, state) =>
  convertedBuiltinOrigin(node, state, true)?.origin;

const semanticBoundMemberPath = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
):
  | {
      readonly binding: JavaScriptSemanticBindingState;
      readonly path: string[];
    }
  | undefined => {
  const chain = semanticMemberChain(node);
  if (chain === undefined || !t.isIdentifier(chain.root)) return undefined;
  const binding = resolveSemanticBindingState(
    state,
    chain.root,
    chain.root.name,
  );
  return binding === undefined ? undefined : { binding, path: chain.members };
};

type BuiltinBindingMemo = Map<t.Node, Map<string, readonly string[] | null>>;

const builtinBindingPath = (
  binding: JavaScriptSemanticBindingState | undefined,
  state: JavaScriptSemanticAnalysisState,
  specifiers: readonly string[],
  capture: t.Node,
  allowCandidate: boolean,
  selectedPath: readonly string[] = [],
  callableValue = false,
  visited: ReadonlySet<string> = new Set(),
  memo: BuiltinBindingMemo = new Map(),
  provenanceCapture?: t.Identifier,
  savedObjectCapture?: t.Node,
): readonly string[] | null => {
  if (binding === undefined) return null;
  const key = JSON.stringify([
    binding.bindingId,
    selectedPath,
    callableValue,
    provenanceCapture?.start,
    provenanceCapture?.end,
    savedObjectCapture?.start,
    savedObjectCapture?.end,
  ]);
  let captured = memo.get(capture);
  if (captured?.has(key)) return captured.get(key) ?? null;
  if (visited.has(binding.bindingId)) return null;
  if (captured === undefined) {
    captured = new Map();
    memo.set(capture, captured);
  }
  const result = computeBuiltinBindingPath(
    binding,
    state,
    specifiers,
    capture,
    allowCandidate,
    selectedPath,
    callableValue,
    visited,
    memo,
    provenanceCapture,
    savedObjectCapture,
  );
  captured.set(key, result);
  return result;
};

const computeBuiltinBindingPath = (
  binding: JavaScriptSemanticBindingState | undefined,
  state: JavaScriptSemanticAnalysisState,
  specifiers: readonly string[],
  capture: t.Node,
  allowCandidate: boolean,
  selectedPath: readonly string[] = [],
  callableValue = false,
  visited: ReadonlySet<string>,
  memo: BuiltinBindingMemo,
  provenanceCapture?: t.Identifier,
  savedObjectCapture?: t.Node,
): readonly string[] | null => {
  if (binding === undefined || visited.has(binding.bindingId)) return null;
  if (
    binding.directOrigins.length === 0 &&
    semanticStableInitializer(binding, state) !== undefined
  ) {
    const read = semanticBindingAtRead(
      binding,
      provenanceCapture ?? capture,
      state,
    );
    if (read.status === "ordered" && !read.hasDefiniteInitializer) return null;
  }
  if (
    bindingMemberEffectMayPrecedeReads(
      state,
      binding,
      (kind, { path, node, receiverEscape }) => {
        if (!affectsBuiltinPath(path, selectedPath)) return undefined;
        if (kind === "member-write")
          return [
            path.length === 0 && provenanceCapture !== undefined
              ? provenanceCapture
              : capture,
            ...(savedObjectCapture !== undefined &&
            path.length < selectedPath.length
              ? [savedObjectCapture]
              : []),
          ];
        return (!callableValue || path.length < selectedPath.length) &&
          (!receiverEscape ||
            !originalBuiltinReceiver(node, state, allowCandidate))
          ? [capture]
          : undefined;
      },
      "top-level",
    )
  )
    return null;
  const provenance =
    provenanceCapture === undefined
      ? evaluateSemanticProvenance(binding, state)
      : evaluateSemanticProvenanceAtRead(binding, provenanceCapture, state);
  const sourceOrigin = builtinProvenanceOrigin(
    provenance,
    allowCandidate,
    selectedPath,
  );
  if (sourceOrigin === undefined) return null;
  const { importedPath } = sourceOrigin;
  const namespace = builtinNamespaceOrigin(sourceOrigin);
  if (
    !specifiers.some((item) => {
      const name = item.replace(/^node:/u, "");
      return (
        name === namespace.specifier ||
        (namespace.specifier === "fs" &&
          selectedPath[0] === "promises" &&
          name === "fs/promises")
      );
    })
  )
    return null;
  let resolvedPath: readonly string[] = importedPath;
  for (const origin of binding.directOrigins) {
    const shared = semanticMutableBuiltinOrigin(origin, selectedPath);
    if (
      shared !== undefined &&
      requiredModuleChanged(
        shared.specifier,
        shared.path,
        capture,
        state,
        callableValue,
        undefined,
        allowCandidate,
        allowCandidate && origin.loaderAuthority !== "candidate",
        processSnapshotObjectRoot(origin, selectedPath),
      )
    )
      return null;
  }
  const ancestors = new Set([...visited, binding.bindingId]);
  for (const initializer of binding.initializers) {
    const pending = [
      {
        node: initializer.node,
        path: [...initializer.projection.map(String), ...selectedPath],
        savedObjectCapture:
          selectedPath.length > 0 &&
          (t.isMemberExpression(initializer.node) ||
            t.isOptionalMemberExpression(initializer.node))
            ? initializer.node
            : savedObjectCapture,
        capture:
          callableValue &&
          selectedPath.length === 0 &&
          initializer.projection.length > 0
            ? initializer.node
            : capture,
      },
    ];
    while (pending.length > 0) {
      const current = pending.pop()!;
      const node = unwrapJavaScriptExpression(current.node).node;
      if (t.isIdentifier(node)) {
        const source = resolveSemanticBindingState(state, node, node.name);
        const sourcePath = builtinBindingPath(
          source,
          state,
          specifiers,
          current.capture,
          allowCandidate,
          current.path,
          callableValue,
          ancestors,
          memo,
          node,
          current.savedObjectCapture,
        );
        if (sourcePath === null) return null;
        resolvedPath = [...sourcePath, ...current.path].slice(
          0,
          sourcePath.length + current.path.length - selectedPath.length,
        );
      } else if (
        t.isMemberExpression(node) ||
        t.isOptionalMemberExpression(node)
      ) {
        const key = semanticStaticPropertyKey(node.property, node.computed);
        if (key === null) return null;
        pending.push({
          node: node.object,
          path: [key, ...current.path],
          savedObjectCapture: current.savedObjectCapture,
          capture:
            callableValue && selectedPath.length === 0 ? node : current.capture,
        });
      } else if (t.isTSQualifiedName(node)) {
        pending.push({
          node: node.left,
          path: [node.right.name, ...current.path],
          savedObjectCapture: current.savedObjectCapture,
          capture:
            callableValue && selectedPath.length === 0 ? node : current.capture,
        });
      } else if (t.isSequenceExpression(node)) {
        const final = node.expressions.at(-1);
        if (final === undefined) return null;
        pending.push({ ...current, node: final });
      } else if (t.isAssignmentExpression(node) && node.operator === "=") {
        pending.push({ ...current, node: node.right });
      } else if (t.isConditionalExpression(node)) {
        pending.push(
          { ...current, node: node.consequent },
          { ...current, node: node.alternate },
        );
      } else if (t.isLogicalExpression(node)) {
        pending.push(
          { ...current, node: node.left },
          { ...current, node: node.right },
        );
      } else {
        if (isSemanticModuleConversion(node, state)) return null;
        const required = (
          allowCandidate
            ? semanticRequireOriginCandidate
            : semanticRequireOrigin
        )(node, state);
        if (
          required !== undefined &&
          requiredModuleChanged(
            required.origin.specifier,
            [...required.origin.importedPath, ...current.path],
            current.capture,
            state,
            callableValue,
            current.savedObjectCapture,
            allowCandidate,
            allowCandidate && required.origin.loaderAuthority !== "candidate",
          )
        )
          return null;
      }
    }
  }
  return binding.directOrigins.length > 0 &&
    semanticBuiltinNamespacePath(importedPath)
    ? []
    : builtinNamespaceOrigin({
        ...sourceOrigin,
        importedPath: resolvedPath,
      }).importedPath;
};

const builtinNamespaceOrigin = (
  origin: JavaScriptModuleOrigin,
): JavaScriptModuleOrigin => {
  const specifier = origin.specifier.replace(/^node:/u, "");
  const importedPath =
    origin.resolutionMode !== "require" && origin.importedPath[0] === "default"
      ? origin.importedPath.slice(1)
      : origin.importedPath;
  return specifier === "fs" && importedPath[0] === "promises"
    ? {
        ...origin,
        specifier: "fs/promises",
        importedPath: importedPath.slice(1),
      }
    : { ...origin, specifier, importedPath };
};

const builtinProvenanceOrigin = (
  provenance: ReturnType<typeof evaluateSemanticProvenance>,
  allowCandidate: boolean,
  selectedPath: readonly string[],
): JavaScriptModuleOrigin | undefined => {
  if (provenance.status === "module") return provenance.origins[0];
  if (
    !allowCandidate ||
    provenance.status !== "ambiguous" ||
    !provenance.origins.some((origin) => origin.loaderAuthority === "candidate")
  )
    return undefined;
  const first = provenance.origins[0];
  if (first === undefined) return undefined;
  if (provenance.origins.length === 1) return first;
  if (selectedPath[0] === "default") return undefined;
  const normalized = builtinNamespaceOrigin(first);
  return provenance.origins.every((origin) => {
    const other = builtinNamespaceOrigin(origin);
    return (
      other.specifier === normalized.specifier &&
      other.importedPath.length === normalized.importedPath.length &&
      other.importedPath.every(
        (part, index) => part === normalized.importedPath[index],
      )
    );
  })
    ? first
    : undefined;
};

const affectsBuiltinPath = (
  path: JavaScriptSemanticPropertyPath,
  selected: readonly string[],
): boolean =>
  path.length <= selected.length &&
  path.every((key, index) =>
    semanticPropertyPathKeyMatches(key, selected[index]!),
  );

const BUILTIN_RECEIVER_METHODS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map(
  Object.entries({
    path: new Set(["resolve", "join", "dirname"]),
    "path/posix": new Set(["resolve", "join", "dirname"]),
    url: new Set(["fileURLToPath"]),
    vm: new Set(["compileFunction"]),
    fs: new Set([
      "readFile",
      "readFileSync",
      "writeFile",
      "writeFileSync",
      "close",
      "closeSync",
      "existsSync",
      ...BUILTIN_RESOURCE_METHODS.fs,
    ]),
    "fs/promises": new Set([
      "readFile",
      "writeFile",
      ...BUILTIN_RESOURCE_METHODS["fs/promises"],
    ]),
    net: new Set(BUILTIN_RESOURCE_METHODS.net),
    tls: new Set(BUILTIN_RESOURCE_METHODS.tls),
    http: new Set(["request", "get"]),
    https: new Set(["request", "get"]),
    child_process: new Set(["spawn", "exec", "execFile", "fork"]),
    process: new Set(["cwd", "uptime", "hrtime", "nextTick"]),
    timers: new Set([
      "setTimeout",
      "setInterval",
      "setImmediate",
      "clearTimeout",
      "clearInterval",
      "clearImmediate",
    ]),
  }),
);

interface BuiltinEffectIndex {
  readonly writesByModule: Map<
    string,
    readonly JavaScriptSemanticRequiredModuleEffect[]
  >;
  readonly moduleEffects: Map<
    string,
    readonly JavaScriptSemanticRequiredModuleEffect[]
  >;
  readonly receivers: WeakMap<t.Node, boolean>;
  readonly candidateReceivers: WeakMap<t.Node, boolean>;
}

const builtinEffectIndexes = semanticConsumerMemo<BuiltinEffectIndex>();

const builtinEffectIndex = (
  state: JavaScriptSemanticAnalysisState,
): BuiltinEffectIndex => {
  let index = builtinEffectIndexes.get(state);
  if (index === undefined) {
    index = {
      writesByModule: new Map(
        [...state.requiredModuleEffects].map(([name, effects]) => [
          name,
          effects.filter(({ kind }) => kind === "write"),
        ]),
      ),
      moduleEffects: new Map(),
      receivers: new WeakMap(),
      candidateReceivers: new WeakMap(),
    };
    builtinEffectIndexes.set(state, index);
  }
  return index;
};

const builtinModuleEffects = (
  specifier: string,
  state: JavaScriptSemanticAnalysisState,
): readonly JavaScriptSemanticRequiredModuleEffect[] => {
  const cache = builtinEffectIndex(state).moduleEffects;
  let effects = cache.get(specifier);
  if (effects === undefined) {
    effects = state.requiredModuleEffects.get(specifier) ?? [];
    if (specifier === "fs/promises") {
      const sharedFsEscapes = (
        state.requiredModuleEffects.get("fs") ?? []
      ).filter(({ kind, path }) => kind === "escape" && path.length === 0);
      effects = [...effects, ...sharedFsEscapes];
    }
    cache.set(specifier, effects);
  }
  return effects;
};

const processSnapshotObjectRoot = (
  origin: JavaScriptModuleOrigin,
  selected: readonly string[],
): "env" | "argv" | undefined => {
  if (
    origin.resolutionMode === "require" ||
    origin.specifier.replace(/^node:/u, "") !== "process"
  )
    return undefined;
  const [root, ...rest] = [...origin.importedPath, ...selected];
  if ((root !== "env" && root !== "argv") || rest.length === 0)
    return undefined;
  if (origin.importedPath[0] === "default") return undefined;
  return root;
};

export const requiredModuleChanged = (
  specifier: string,
  selected: readonly string[],
  capture:
    | t.Node
    | {
        readonly at: t.Node;
        readonly capturedSelections: readonly SemanticCapturedSelection[];
      },
  state: JavaScriptSemanticAnalysisState,
  callableValue = false,
  savedObjectCapture?: t.Node,
  allowCandidate = false,
  ignoreCandidateEffects = false,
  snapshotObjectRoot?: "env" | "argv",
  descendantsMatter = false,
  ignoreRootSlotWrite = false,
): boolean => {
  const capturedSelections =
    "capturedSelections" in capture ? capture.capturedSelections : undefined;
  const at = "capturedSelections" in capture ? capture.at : capture;
  let aliasSlotChanged = false;
  let depth = 0;
  const identity = semanticRequireExportsIdentity(specifier, selected, {
    visitAliasSlot: (owner, slot) => {
      if (aliasSlotChanged) return;
      depth += 1;
      const slotRead =
        capturedSelections?.find((entry) => entry.depth >= depth)?.at ?? at;
      aliasSlotChanged = builtinModuleEffects(owner, state).some(
        ({ path, node, kind, loaderAuthority, receiverEscape }) =>
          !(ignoreCandidateEffects && loaderAuthority === "candidate") &&
          affectsBuiltinPath(path, [slot]) &&
          (kind === "write" || path.length === 0) &&
          !semanticTopLevelEffectFollowsCapture(
            slotRead,
            node,
            state.parentsByNode,
          ) &&
          (savedObjectCapture === undefined ||
            !semanticTopLevelEffectFollowsCapture(
              savedObjectCapture,
              node,
              state.parentsByNode,
            )) &&
          (kind === "write" ||
            !receiverEscape ||
            !originalBuiltinReceiver(node, state, allowCandidate)),
      );
    },
  });
  if (aliasSlotChanged) return true;
  return builtinModuleEffects(identity.specifier, state).some(
    ({ path, node, kind, loaderAuthority, receiverEscape }) =>
      !(ignoreCandidateEffects && loaderAuthority === "candidate") &&
      !(
        snapshotObjectRoot !== undefined &&
        kind === "write" &&
        path.length === 1 &&
        path[0] === snapshotObjectRoot
      ) &&
      !(
        ignoreRootSlotWrite &&
        kind === "write" &&
        path.length === 1 &&
        path[0] === identity.path[0]
      ) &&
      !(
        savedObjectCapture !== undefined &&
        path.length < identity.path.length &&
        semanticTopLevelEffectFollowsCapture(
          savedObjectCapture,
          node,
          state.parentsByNode,
        )
      ) &&
      (affectsBuiltinPath(path, identity.path) ||
        (descendantsMatter &&
          path.length > identity.path.length &&
          identity.path.every((key, index) =>
            semanticPropertyPathKeyMatches(path[index]!, key),
          ))) &&
      !semanticTopLevelEffectFollowsCapture(at, node, state.parentsByNode) &&
      (kind === "write" ||
        ((!callableValue || path.length < identity.path.length) &&
          (!receiverEscape ||
            !originalBuiltinReceiver(node, state, allowCandidate)))),
  );
};

export const builtinModuleSlotUnmodified = (
  specifier: string,
  path: readonly string[],
  use: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  !requiredModuleChanged(specifier, path, use, state, false, undefined, true);

export const builtinModuleSubtreeUnmodified = (
  specifier: string,
  path: readonly string[],
  use: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  !requiredModuleChanged(
    specifier,
    path,
    use,
    state,
    false,
    undefined,
    true,
    false,
    undefined,
    true,
  );

export const builtinSharedPrototypeUnmodified = (
  specifier: string,
  path: readonly string[],
  use: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  !requiredModuleChanged(
    specifier,
    path,
    use,
    state,
    false,
    undefined,
    true,
    false,
    undefined,
    true,
    true,
  );

const originalBuiltinReceiver = (
  node: t.Node | undefined,
  state: JavaScriptSemanticAnalysisState,
  allowCandidate = false,
): boolean => {
  if (node === undefined) return false;
  const index = builtinEffectIndex(state);
  const receivers = allowCandidate ? index.candidateReceivers : index.receivers;
  const previous = receivers.get(node);
  if (previous !== undefined) return previous;
  const result = computeOriginalBuiltinReceiver(node, state, allowCandidate);
  receivers.set(node, result);
  return result;
};

const computeOriginalBuiltinReceiver = (
  node: t.Node | undefined,
  state: JavaScriptSemanticAnalysisState,
  allowCandidate: boolean,
): boolean => {
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
    return false;
  const callee = unwrapJavaScriptExpression(node.callee).node;
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return false;
  const converted = convertedBuiltinCandidate(
    callee,
    state,
    allowCandidate,
  )?.origin;
  const boundReceiver = semanticBoundMemberPath(callee.object, state);
  const receiver = boundReceiver?.binding;
  const receiverPath = boundReceiver?.path ?? [];
  const provenance =
    converted !== undefined || receiver === undefined
      ? undefined
      : evaluateSemanticProvenance(
          receiver,
          state,
          readConvertedBuiltinCandidate,
        );
  const method = semanticStaticPropertyKey(callee.property, callee.computed);
  const boundOrigin =
    provenance === undefined || method === null
      ? undefined
      : builtinProvenanceOrigin(provenance, allowCandidate, [
          ...receiverPath,
          method,
        ]);
  const sourceOrigin =
    (converted === undefined
      ? undefined
      : {
          ...converted,
          importedPath: converted.importedPath.slice(0, -1),
        }) ??
    (boundOrigin === undefined
      ? undefined
      : {
          ...boundOrigin,
          importedPath: [...boundOrigin.importedPath, ...receiverPath],
        }) ??
    semanticExpressionModuleOrigin(
      callee.object,
      state,
      new Set(),
      allowCandidate,
      readConvertedBuiltinCandidate,
    ) ??
    (allowCandidate
      ? semanticRequireOriginCandidate(callee.object, state)
      : semanticRequireOrigin(callee.object, state)
    )?.origin ??
    semanticGlobalProcessOrigin(callee.object, state);
  if (sourceOrigin === undefined) return false;
  const origin = builtinNamespaceOrigin(sourceOrigin);
  const posixReceiver =
    origin.specifier === "path" &&
    origin.importedPath.length === 1 &&
    origin.importedPath[0] === "posix";
  if (origin.importedPath.length !== 0 && !posixReceiver) return false;
  const sources =
    provenance === undefined || boundOrigin === undefined
      ? [sourceOrigin]
      : provenance.origins.map((source) => ({
          ...source,
          importedPath: [...source.importedPath, ...receiverPath],
        }));
  if (
    method === null ||
    !BUILTIN_RECEIVER_METHODS.get(
      posixReceiver ? "path/posix" : origin.specifier,
    )?.has(method) ||
    (receiver !== undefined &&
      bindingMemberEffectMayPrecedeReads(
        state,
        receiver,
        (_, { path }) =>
          affectsBuiltinPath(path, [...receiverPath, method])
            ? [node]
            : undefined,
        "top-level",
        "member-writes",
      )) ||
    sources.some((source) => {
      const shared =
        method === null
          ? undefined
          : semanticMutableBuiltinOrigin(source, [method]);
      const identity =
        shared === undefined
          ? undefined
          : semanticRequireExportsIdentity(shared.specifier, shared.path);
      return (
        identity !== undefined &&
        (
          builtinEffectIndex(state).writesByModule.get(identity.specifier) ?? []
        ).some(
          ({ path, node: write, loaderAuthority }) =>
            !(
              allowCandidate &&
              source.loaderAuthority !== "candidate" &&
              loaderAuthority === "candidate"
            ) &&
            affectsBuiltinPath(path, identity.path) &&
            !semanticTopLevelEffectFollowsCapture(
              node,
              write,
              state.parentsByNode,
            ),
        )
      );
    })
  )
    return false;
  return true;
};

const semanticExpressionModuleOrigin = (
  expression: t.Node,
  state: JavaScriptSemanticAnalysisState,
  visited = new Set<string>(),
  allowCandidate = false,
  readConvertedBuiltin = readSemanticConvertedBuiltinExport,
): JavaScriptModuleOrigin | undefined => {
  const node = unwrapJavaScriptExpression(expression).node;
  const required = (
    allowCandidate ? semanticRequireOriginCandidate : semanticRequireOrigin
  )(node, state);
  if (required !== undefined) return required.origin;
  const converted = readConvertedBuiltin(node, state);
  if (
    converted !== undefined &&
    (allowCandidate || converted.loaderAuthority !== "candidate")
  )
    return converted;
  if (t.isIdentifier(node)) {
    const binding = resolveSemanticBindingState(state, node, node.name);
    if (binding === undefined || visited.has(binding.bindingId))
      return undefined;
    const provenance = evaluateSemanticProvenance(
      binding,
      state,
      readConvertedBuiltin,
    );
    return provenance.status === "module" ||
      (allowCandidate &&
        provenance.status === "ambiguous" &&
        provenance.origins.length === 1 &&
        provenance.origins[0]?.loaderAuthority === "candidate")
      ? provenance.origins[0]
      : undefined;
  }
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const base = semanticExpressionModuleOrigin(
      node.object,
      state,
      visited,
      allowCandidate,
      readConvertedBuiltin,
    );
    const key = semanticStaticPropertyKey(node.property, node.computed);
    return base === undefined || key === null
      ? undefined
      : { ...base, importedPath: [...base.importedPath, key] };
  }
  return undefined;
};

export const isSemanticProcessObject = (
  node: t.Expression | t.Super,
  state: JavaScriptSemanticAnalysisState,
  family: "env" | "argv",
  key?: string | null,
): boolean => {
  if (!t.isIdentifier(node)) return false;
  const binding = resolveSemanticBindingState(state, node, node.name);
  const selected = key === undefined || key === null ? [family] : [family, key];
  if (binding === undefined)
    return (
      semanticGlobalProcessOrigin(node, state) !== undefined &&
      !requiredModuleChanged("process", selected, node, state)
    );
  return (
    builtinBindingPath(
      binding,
      state,
      ["process", "node:process"],
      node,
      false,
      selected,
    )?.length === 0
  );
};

export const semanticProcessObjectIdentity = (
  node: t.Expression | t.Super,
  state: JavaScriptSemanticAnalysisState,
  family: "env" | "argv",
  key?: string | null,
): { readonly builtinAuthority?: "candidate" } | null => {
  if (isSemanticProcessObject(node, state, family, key)) return {};
  const selected = key === undefined || key === null ? [family] : [family, key];
  const member = state.parentsByNode.get(node);
  const converted =
    member === undefined
      ? undefined
      : convertedBuiltinOrigin(member, state, true)?.origin;
  if (converted !== undefined) {
    const candidate = converted.loaderAuthority === "candidate";
    return builtinNamespaceOrigin(converted).specifier !== "process" ||
      converted.importedPath.length !== 1 ||
      converted.importedPath[0] !== family ||
      requiredModuleChanged(
        "process",
        selected,
        node,
        state,
        false,
        undefined,
        candidate,
      )
      ? null
      : candidate
        ? { builtinAuthority: "candidate" }
        : {};
  }
  if (!t.isIdentifier(node)) return null;
  const binding = resolveSemanticBindingState(state, node, node.name);
  if (binding === undefined)
    return semanticGlobalProcessOrigin(node, state) !== undefined &&
      !requiredModuleChanged(
        "process",
        selected,
        node,
        state,
        false,
        undefined,
        false,
        true,
      )
      ? { builtinAuthority: "candidate" }
      : null;
  return builtinBindingPath(
    binding,
    state,
    ["process", "node:process"],
    node,
    true,
    selected,
  )?.length === 0
    ? { builtinAuthority: "candidate" }
    : null;
};

export const outerDataEffectBinding = (
  node: t.Node,
  context: DataEffectTraversalContext,
): string | null => {
  return scalarAssignedResultBinding(
    assignedSemanticResultBindings(node, context.ancestors, context.state),
  );
};

/**
 * Traverse once with exact callable and ancestor stacks. Every visitor sees
 * each node in source order, in the order given, with the same stacks a
 * traversal of its own would have built; visitors must not read each other's
 * findings.
 */
export const traverseDataEffects = (
  program: t.Program,
  context: DataEffectTraversalContext,
  ...visitors: readonly ((node: t.Node, parent: t.Node | null) => void)[]
): void => {
  const callableStack = createSemanticCallableIdStack(
    context.callableIds,
    context.callableStack,
  );
  context.ancestors.length = 0;
  traverseJavaScriptValueAst(program, context.state.erasedSyntaxNodes, {
    enter: (node, parent) => {
      callableStack.enter(node, parent);
      for (const visit of visitors) visit(node, parent);
      context.ancestors.push(node);
    },
    exit: (node) => {
      context.ancestors.pop();
      callableStack.exit(node);
    },
  });
};

type DataEffectArgument =
  | t.CallExpression["arguments"][number]
  | t.JSXNamespacedName;

export const dataEffectArgumentBindingId = (
  node: DataEffectArgument | undefined,
  state: JavaScriptSemanticAnalysisState,
): string | null =>
  t.isIdentifier(node)
    ? (resolveSemanticBindingState(state, node, node.name)?.bindingId ?? null)
    : null;

export const dataEffectLiteralString = (
  node: DataEffectArgument | undefined,
): string | null => stringValue(node) ?? null;

export const dataEffectMemberCallee = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
): t.MemberExpression | t.OptionalMemberExpression | null =>
  t.isMemberExpression(node.callee) || t.isOptionalMemberExpression(node.callee)
    ? node.callee
    : null;
