import { isIntrinsicGlobalReference } from "./javascriptSemanticGlobalReference.js";
import { intrinsicPrototypeMemberMayHaveChanged } from "./javascriptSemanticEffectLog.js";
import * as t from "@babel/types";
import {
  runtimeFunctionParameters,
  semanticStaticPropertyName,
  staticObjectPropertyReader,
} from "./javascriptAstValues.js";
import {
  javascriptBootstrapAt,
  runsAtBootstrapStartup,
  type WebpackLoaderMemberWrites,
  type WebpackStartupLoader,
} from "./javascriptBootstrap.js";
import { webpackLoaderMemberWrites } from "./javascriptBundledRequireOrigin.js";
import {
  identifierBindingId,
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptBindingIndex,
} from "./javascriptSemanticState.js";
import {
  semanticFactoryLoaderMemberAt,
  semanticReplaceableRequireOrigin,
} from "./javascriptSemanticRequireOrigin.js";

import { traverseJavaScriptAst } from "./javascriptSemanticTraversal.js";

import { javascriptBundlerFactoryRoles } from "./javascriptBundlerFactoryRoles.js";
import {
  collectJavaScriptExports,
  fingerprintJavaScriptAst,
} from "./javascriptAstFingerprint.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { addFindingOnce } from "./javascriptStaticAnalysisFindings.js";
import {
  argumentValue,
  calleeName,
  chunkRuntime,
  moduleTableEntries,
  range,
  registrationKey,
  sourceSlice,
  staticArrayValues,
  type ModuleTableEntry,
} from "./javascriptStaticAnalysisHelpers.js";
import type { JavaScriptAnalysisAccumulator as AnalysisAccumulator } from "./javascriptStaticAnalysisState.js";
import type {
  JavaScriptBundlerModule,
  JavaScriptBundlerRegistration,
} from "./javascriptStaticAnalysisTypes.js";
import { JAVASCRIPT_AST_FINGERPRINT_ALGORITHM } from "./javascriptStaticAnalysisTypes.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const retainRegistration = (
  accumulator: AnalysisAccumulator,
  node: t.Node,
  modules: JavaScriptBundlerModule[],
  facts: Omit<JavaScriptBundlerRegistration, "modules" | "location">,
): void => {
  const registration: JavaScriptBundlerRegistration = {
    ...facts,
    modules: modules.sort((left, right) =>
      compareUnicodeCodePoints(left.module_key, right.module_key),
    ),
    location: range(node),
  };
  addFindingOnce(
    accumulator,
    `registration\0${registrationKey(registration)}`,
    () => accumulator.registrations.push(registration),
  );
};

const chunkModuleTableEntries = (
  table: t.Node | null | undefined,
  bindings: JavaScriptSemanticAnalysisState,
): readonly ModuleTableEntry[] | undefined =>
  moduleTableEntries(table, (expression) => {
    const member = expression.callee;
    return (
      t.isMemberExpression(member) &&
      t.isCallExpression(member.object) &&
      isIntrinsicGlobalReference(
        member.object.callee,
        bindings,
        "Array",
        member.object,
      ) &&
      !bindings.arrayIterationUnknown &&
      !intrinsicPrototypeMemberMayHaveChanged(
        bindings,
        "Array",
        "concat",
        member,
      )
    );
  });

interface BundlerChunk {
  readonly node: t.Node;
  readonly bundler: "webpack" | "rspack";
  readonly runtime: string;
  readonly chunkIds: t.ArrayExpression;
  readonly tableEntries: readonly ModuleTableEntry[];
  readonly runtimeValue: RuntimeMetadata;
}

const retainBundlerChunk = (
  source: string,
  chunk: BundlerChunk,
  accumulator: AnalysisAccumulator,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  const { runtime, runtimeValue } = chunk;
  const recovered = recoverBundlerModules(
    source,
    chunk.tableEntries,
    accumulator,
    { runtime, bindings },
  );
  const chunkKeys = staticArrayValues(chunk.chunkIds);
  accumulator.unknownFindings += chunkKeys.unknown;
  accumulator.unknownFindings +=
    runtimeValue.unknownEntryModuleKeys +
    runtimeValue.unknownAsyncChunkKeys +
    recovered.unknownAsyncChunkKeys;
  const asyncChunkKeys = uniqueValues([
    ...runtimeValue.asyncChunkKeys,
    ...recovered.asyncChunkKeys,
  ]);
  retainRegistration(accumulator, chunk.node, recovered.modules, {
    bundler: chunk.bundler,
    runtime,
    chunk_keys: chunkKeys.values,
    unknown_chunk_keys: chunkKeys.unknown,
    runtime_require_name: runtimeValue.requireName,
    runtime_module_cache_status: "not-observed",
    entry_module_keys: runtimeValue.entryModuleKeys,
    unknown_entry_module_keys: runtimeValue.unknownEntryModuleKeys,
    async_chunk_keys: asyncChunkKeys.values,
    unknown_async_chunk_keys:
      runtimeValue.unknownAsyncChunkKeys + recovered.unknownAsyncChunkKeys,
  });
};

export const inspectBundlerRegistration = (
  source: string,
  call: t.CallExpression,
  accumulator: AnalysisAccumulator,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  const runtime = chunkRuntime(call);
  const entry = call.arguments[0];
  if (runtime === undefined || !t.isArrayExpression(entry)) return;
  const chunkIds = entry.elements[0];
  const tableEntries = chunkModuleTableEntries(entry.elements[1], bindings);
  if (!t.isArrayExpression(chunkIds) || tableEntries === undefined) return;
  retainBundlerChunk(
    source,
    {
      node: call,
      bundler: runtime.toLowerCase().includes("rspack") ? "rspack" : "webpack",
      runtime,
      chunkIds,
      tableEntries,
      runtimeValue: runtimeMetadata(entry.elements[2], bindings, accumulator),
    },
    accumulator,
    bindings,
  );
};

const COMMONJS_CHUNK_RUNTIME = "webpack-commonjs-chunk";

interface CommonJsChunkObject {
  readonly fields: ReadonlyMap<string, t.Node>;
  readonly installed: boolean;
}

export const inspectCommonJsChunk = (
  source: string,
  scope: t.Program | t.BlockStatement,
  accumulator: AnalysisAccumulator,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  for (const { fields, installed } of commonJsChunkObjects(scope, bindings)) {
    const chunkIds = fields.get("ids");
    const table = fields.get("modules");
    if (!t.isArrayExpression(chunkIds) || table === undefined) continue;
    const tableEntries = chunkModuleTableEntries(table, bindings);
    if (
      tableEntries === undefined ||
      tableEntries.some(({ factory }) => factory === undefined)
    )
      continue;
    const runtimeValue = runtimeMetadata(
      fields.get("runtime"),
      bindings,
      accumulator,
    );
    retainBundlerChunk(
      source,
      {
        node: table,
        bundler: "webpack",
        runtime: COMMONJS_CHUNK_RUNTIME,
        chunkIds,
        tableEntries,
        runtimeValue: installed
          ? {
              ...runtimeValue,
              unknownEntryModuleKeys: runtimeValue.unknownEntryModuleKeys + 1,
            }
          : runtimeValue,
      },
      accumulator,
      bindings,
    );
  }
};

const commonJsChunkObjects = (
  scope: t.Program | t.BlockStatement,
  bindings: JavaScriptSemanticAnalysisState,
): readonly CommonJsChunkObject[] => {
  const exported = new Map<string, t.Node>();
  const objects = new Map<string, Map<string, t.Node>>();
  const chunks: CommonJsChunkObject[] = [];
  let exportsInstalled = false;
  const fieldsOf = (object: t.Identifier): Map<string, t.Node> | undefined =>
    object.name === "exports" &&
    resolveSemanticBindingState(bindings, object, object.name) === undefined
      ? exported
      : objects.get(object.name);
  const assign = (target: t.Node, value: t.Node): void => {
    if (t.isMemberExpression(target) && t.isIdentifier(target.object))
      fieldsOf(target.object)?.set(
        semanticStaticPropertyName(target.property, target.computed),
        value,
      );
    if (!t.isIdentifier(target)) return;
    if (t.isObjectExpression(value))
      objects.set(target.name, objectFields(value));
    else objects.delete(target.name);
  };
  const evaluate = (expression: t.Expression): void => {
    if (t.isSequenceExpression(expression))
      expression.expressions.forEach(evaluate);
    else if (t.isAssignmentExpression(expression, { operator: "=" }))
      assign(expression.left, expression.right);
    else {
      const object = installedChunkObject(expression, bindings);
      const fields = object === undefined ? undefined : fieldsOf(object);
      if (fields === undefined) return;
      chunks.push({ fields: new Map(fields), installed: true });
      exportsInstalled ||= fields === exported;
    }
  };
  for (const statement of scope.body)
    if (t.isExpressionStatement(statement)) evaluate(statement.expression);
    else if (t.isVariableDeclaration(statement))
      for (const { id, init } of statement.declarations)
        if (init != null) assign(id, init);
  if (!exportsInstalled) chunks.push({ fields: exported, installed: false });
  return chunks;
};

const objectFields = (object: t.ObjectExpression): Map<string, t.Node> => {
  const read = staticObjectPropertyReader(object);
  const fields = new Map<string, t.Node>();
  for (const name of ["ids", "modules", "runtime"]) {
    const property = read(name);
    if (property.status === "explicit") fields.set(name, property.value);
  }
  return fields;
};

const installedChunkObject = (
  call: t.Expression,
  bindings: JavaScriptSemanticAnalysisState,
): t.Identifier | undefined => {
  if (!t.isCallExpression(call) || !t.isMemberExpression(call.callee))
    return undefined;
  const { object: runtime, property, computed } = call.callee;
  const [chunk] = call.arguments;
  if (
    semanticStaticPropertyName(property, computed) !== "C" ||
    call.arguments.length !== 1 ||
    !t.isIdentifier(chunk) ||
    !t.isIdentifier(runtime)
  )
    return undefined;
  const initializer = semanticStableInitializer(
    resolveSemanticBindingState(bindings, runtime, runtime.name),
    bindings,
  );
  if (initializer === undefined || initializer.projection.length > 0)
    return undefined;
  const origin = semanticReplaceableRequireOrigin(initializer.node, bindings);
  return origin?.importedPath.length === 0 ? chunk : undefined;
};

export const inspectBundlerBootstrap = (
  source: string,
  call: t.CallExpression,
  accumulator: AnalysisAccumulator,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  const bootstrap = javascriptBootstrapAt(call, bindings);
  if (bootstrap === undefined) return;
  const runtime = `webpack-bootstrap@${String(call.start ?? 0)}`;
  const recovered = recoverBundlerModules(
    source,
    moduleTableEntries(bootstrap.table) ?? [],
    accumulator,
    { runtime, bindings },
  );
  const entries: string[] = [];
  let unknownEntries = 0;
  let writes: WebpackLoaderMemberWrites | undefined;
  const loader: WebpackStartupLoader = {
    bindingIds: new Set([bootstrap.loaderBindingId]),
    selectingWrites: () =>
      (writes ??= webpackLoaderMemberWrites(loader.bindingIds, bindings)),
  };
  traverseJavaScriptAst(bootstrap.body, {
    enter: (node, _parent, ancestors) => {
      if (
        !t.isCallExpression(node) ||
        !runsAtBootstrapStartup(ancestors(), loader, bindings) ||
        !t.isIdentifier(node.callee) ||
        identifierBindingId(bindings, node.callee) !== bootstrap.loaderBindingId
      )
        return;
      const value = argumentValue(node.arguments[0]);
      if (value === undefined) unknownEntries++;
      else entries.push(value);
    },
  });
  accumulator.unknownFindings +=
    unknownEntries + recovered.unknownAsyncChunkKeys;
  retainRegistration(accumulator, call, recovered.modules, {
    bundler: "webpack",
    runtime,
    chunk_keys: [`bootstrap@${String(call.start ?? 0)}`],
    unknown_chunk_keys: 0,
    runtime_require_name: bootstrap.loaderName,
    runtime_module_cache_status: "not-observed",
    entry_module_keys: uniqueValues(entries).values,
    unknown_entry_module_keys: unknownEntries,
    async_chunk_keys: recovered.asyncChunkKeys,
    unknown_async_chunk_keys: recovered.unknownAsyncChunkKeys,
  });
};

export const inspectEsbuildWrapper = (
  source: string,
  call: t.CallExpression,
  accumulator: AnalysisAccumulator,
  bindings: JavaScriptSemanticAnalysisState,
): void => {
  const name = calleeName(call.callee);
  const wrapperKind =
    name === "__commonJS" || name.endsWith(".__commonJS")
      ? "commonjs"
      : name === "__esm" || name.endsWith(".__esm")
        ? "esm"
        : null;
  const table = call.arguments[0];
  if (wrapperKind === null || !t.isObjectExpression(table)) return;
  const runtime = `esbuild-${wrapperKind}`;
  const recovered = recoverBundlerModules(
    source,
    moduleTableEntries(table) ?? [],
    accumulator,
    { runtime, bindings },
  );
  if (recovered.modules.length === 0) return;
  accumulator.unknownFindings += recovered.unknownAsyncChunkKeys;
  retainRegistration(accumulator, call, recovered.modules, {
    bundler: "esbuild",
    runtime,
    chunk_keys: [`${wrapperKind}@${String(call.start ?? 0)}`],
    unknown_chunk_keys: 0,
    runtime_require_name: null,
    runtime_module_cache_status: "not-observed",
    entry_module_keys: [],
    unknown_entry_module_keys: 0,
    async_chunk_keys: recovered.asyncChunkKeys,
    unknown_async_chunk_keys: recovered.unknownAsyncChunkKeys,
  });
};

interface RecoveredBundlerModules {
  readonly modules: JavaScriptBundlerModule[];
  readonly asyncChunkKeys: readonly string[];
  readonly unknownAsyncChunkKeys: number;
}

interface BundlerRecoveryContext {
  readonly runtime: string;
  readonly bindings: JavaScriptSemanticAnalysisState;
}

const recoverBundlerModules = (
  source: string,
  entries: readonly ModuleTableEntry[],
  accumulator: AnalysisAccumulator,
  context: BundlerRecoveryContext,
): RecoveredBundlerModules => {
  const modules: JavaScriptBundlerModule[] = [];
  const asyncChunkKeys: string[] = [];
  let unknownAsyncChunkKeys = 0;
  for (const entry of entries) {
    const recovered = recoverBundlerModule(source, entry, accumulator, context);
    if (recovered === null) continue;
    modules.push(recovered.module);
    for (const key of recovered.asyncChunkKeys) asyncChunkKeys.push(key);
    unknownAsyncChunkKeys += recovered.unknownAsyncChunkKeys;
  }
  return {
    modules,
    asyncChunkKeys,
    unknownAsyncChunkKeys,
  };
};

const recoverBundlerModule = (
  source: string,
  { key, factory }: ModuleTableEntry,
  accumulator: AnalysisAccumulator,
  context: BundlerRecoveryContext,
): {
  readonly module: JavaScriptBundlerModule;
  readonly asyncChunkKeys: readonly string[];
  readonly unknownAsyncChunkKeys: number;
} | null => {
  const { runtime, bindings } = context;
  if (factory === undefined) return null;
  if (key.startsWith("[computed@") || key.startsWith("[unknown@"))
    accumulator.unknownFindings += 1;
  const fingerprint = fingerprintJavaScriptAst(factory);
  const roles = javascriptBundlerFactoryRoles(factory, runtime);
  if (!roles.exact) accumulator.unknownFindings += 1;
  for (const unused of roles.unusedDefaults)
    accumulator.unusedFactoryDefaults.add(unused);
  const exports: string[] = [];
  accumulator.pendingBundlerExports.push({ factory, roles, exports });
  const loader = roles.loader;
  const requireName = loader?.name ?? null;
  const requireBindingId =
    loader === undefined
      ? null
      : (identifierBindingId(bindings, loader) ?? null);
  if (requireBindingId !== null)
    accumulator.factoryRequireBindingIds.add(requireBindingId);
  const asyncChunks = collectBundlerCallArgumentValues(
    factory,
    requireBindingId,
    bindings,
    "e",
    roles.unusedDefaults,
  );
  if (typeof factory.start === "number" && typeof factory.end === "number") {
    const moduleRange = {
      start: factory.start,
      end: factory.end,
      key,
      runtime,
      requireName,
    };
    accumulator.moduleRangeIndex.add(moduleRange);
  }
  return {
    module: {
      module_key: key,
      factory_require_name: requireName,
      source_sha256: sha256Hex(sourceSlice(source, factory)),
      structural_fingerprint_sha256: fingerprint,
      structural_fingerprint_algorithm: JAVASCRIPT_AST_FINGERPRINT_ALGORITHM,
      exports,
      location: range(factory),
    },
    asyncChunkKeys: asyncChunks.values,
    unknownAsyncChunkKeys: asyncChunks.unknown,
  };
};

interface RuntimeMetadata {
  readonly requireName: string | null;
  readonly entryModuleKeys: readonly string[];
  readonly unknownEntryModuleKeys: number;
  readonly asyncChunkKeys: readonly string[];
  readonly unknownAsyncChunkKeys: number;
}

interface StaticValues {
  readonly values: readonly string[];
  readonly unknown: number;
}

type BundlerFunction =
  | t.FunctionExpression
  | t.ArrowFunctionExpression
  | t.ObjectMethod;

const runtimeMetadata = (
  node: t.Node | null | undefined,
  bindings: JavaScriptSemanticAnalysisState,
  accumulator: AnalysisAccumulator,
): RuntimeMetadata => {
  if (!isBundlerFunction(node))
    return {
      requireName: null,
      entryModuleKeys: [],
      unknownEntryModuleKeys: node === null || node === undefined ? 0 : 1,
      asyncChunkKeys: [],
      unknownAsyncChunkKeys: 0,
    };
  const parameter = runtimeFunctionParameters(node)[0];
  const requireName = t.isIdentifier(parameter) ? parameter.name : null;
  const requireBindingId = t.isIdentifier(parameter)
    ? (identifierBindingId(bindings, parameter) ?? null)
    : null;
  if (requireBindingId !== null)
    accumulator.factoryRequireBindingIds.add(requireBindingId);
  if (requireName === null)
    return {
      requireName,
      entryModuleKeys: [],
      unknownEntryModuleKeys: 1,
      asyncChunkKeys: [],
      unknownAsyncChunkKeys: 0,
    };
  const entries = collectBundlerCallArgumentValues(
    node,
    requireBindingId,
    bindings,
    null,
  );
  const asyncChunks = collectBundlerCallArgumentValues(
    node,
    requireBindingId,
    bindings,
    "e",
  );
  return {
    requireName,
    entryModuleKeys: entries.values,
    unknownEntryModuleKeys: entries.unknown,
    asyncChunkKeys: asyncChunks.values,
    unknownAsyncChunkKeys: asyncChunks.unknown,
  };
};

const collectBundlerCallArgumentValues = (
  factory: BundlerFunction,
  bindingId: string | null,
  bindings: JavaScriptSemanticAnalysisState,
  member: string | null,
  unusedDefaults: ReadonlySet<t.Node> = new Set(),
): StaticValues => {
  if (bindingId === null) return { values: [], unknown: 0 };
  const values: string[] = [];
  let unknown = 0;
  const bindingIds = new Set([bindingId]);
  traverseJavaScriptAst(factory, {
    skip: (node) => unusedDefaults.has(node),
    enter: (node) => {
      if (!t.isCallExpression(node) && !t.isNewExpression(node))
        return undefined;
      const loader = semanticFactoryLoaderMemberAt(
        node,
        bindings,
        bindingIds,
        member,
      );
      if (loader === undefined) return undefined;
      if (loader === "unknown") {
        unknown += 1;
        return undefined;
      }
      const value = argumentValue(node.arguments[0]);
      if (value === undefined) unknown += 1;
      else values.push(value);
      return undefined;
    },
  });
  return uniqueValues(values, unknown);
};

const isBundlerFunction = (
  node: t.Node | null | undefined,
): node is BundlerFunction =>
  t.isFunctionExpression(node) ||
  t.isArrowFunctionExpression(node) ||
  t.isObjectMethod(node);

const uniqueValues = (
  values: readonly string[],
  unknown = 0,
): StaticValues => ({
  values: uniqueSorted(values),
  unknown,
});

export const finishBundlerExports = (
  accumulator: AnalysisAccumulator,
  index: JavaScriptBindingIndex,
): void => {
  for (const pending of accumulator.pendingBundlerExports) {
    const collected = collectJavaScriptExports(pending.factory, {
      roles: pending.roles,
      index,
    });
    for (const value of collected.values) pending.exports.push(value);
    accumulator.unknownFindings += collected.unknown;
  }
};
