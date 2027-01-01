import * as t from "@babel/types";

import {
  semanticStaticPropertyName,
  staticObjectPropertyReader,
} from "./javascriptAstValues.js";
import {
  commonJsExportApplicability,
  indexCommonJsExportReceiversSteps,
  type CommonJsExportReceiverEffect,
  type CommonJsExportSite,
} from "./javascriptCommonJsExportReceivers.js";
import { commonJsExportFieldEffects } from "./javascriptSemanticEffectLog.js";
import { semanticEffectTimingWithinActivation } from "./javascriptSemanticMutationInitializers.js";
import { semanticProjectedSourceFactsAtRead } from "./javascriptSemanticProjectedSources.js";
import { semanticReplaceableRequireOrigin } from "./javascriptSemanticRequireOrigin.js";
import {
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
} from "./javascriptSemanticState.js";
import { traverseJavaScriptAstSteps } from "./javascriptSemanticTraversal.js";

type ChunkFieldName = "ids" | "modules" | "runtime";

interface ChunkField {
  readonly values: readonly t.Node[];
  readonly certain: boolean;
}

interface ChunkObjectRead {
  readonly object: t.Identifier;
  readonly installation: t.CallExpression;
}

export interface CommonJsChunkObject {
  readonly ids: readonly t.Node[];
  readonly modules: readonly t.Node[];
  readonly runtime: readonly t.Node[];
  readonly certain: boolean;
  readonly installed: boolean;
}

export function* commonJsChunkObjectsSteps(
  program: t.Program,
  index: JavaScriptBindingIndex,
): Generator<void, readonly CommonJsChunkObject[]> {
  const { bindings } = index;
  const installations = yield* chunkInstallationsSteps(program, bindings);
  const exported = commonJsExportFieldEffects(bindings, "modules").some(
    ({ node }) => exportedFieldWrite("modules", node) !== undefined,
  );
  if (installations.length === 0 && !exported) return [];
  yield* index.indexMemberMutationFactsSteps();
  const chunks: CommonJsChunkObject[] = [];
  let exportsInstallation: t.CallExpression | undefined;
  for (const read of installations) {
    const { object, installation } = read;
    const binding = resolveSemanticBindingState(bindings, object, object.name);
    if (binding !== undefined)
      chunks.push(
        chunkObject(true, (name) => localField(name, binding, read, index)),
      );
    else if (object.name === "exports") exportsInstallation ??= installation;
  }
  if (!exported) return chunks;
  const receivers =
    exportsInstallation === undefined
      ? yield* indexCommonJsExportReceiversSteps(bindings)
      : undefined;
  chunks.push(
    chunkObject(exportsInstallation !== undefined, (name) =>
      exportedField(name, receivers, exportsInstallation, bindings),
    ),
  );
  return chunks;
}

const chunkObject = (
  installed: boolean,
  field: (name: ChunkFieldName) => ChunkField,
): CommonJsChunkObject => {
  const [ids, modules, runtime] = [
    field("ids"),
    field("modules"),
    field("runtime"),
  ];
  return {
    ids: ids.values,
    modules: modules.values,
    runtime: runtime.values,
    certain: ids.certain && modules.certain && runtime.certain,
    installed,
  };
};

const localField = (
  name: ChunkFieldName,
  binding: JavaScriptSemanticBindingState,
  read: ChunkObjectRead,
  index: JavaScriptBindingIndex,
): ChunkField => {
  const sourcesAtRead = (includeUnknown: boolean) =>
    semanticProjectedSourceFactsAtRead(
      binding,
      read.object,
      [name],
      index.bindings,
      includeUnknown,
      read.installation,
    )?.sources;
  const sources = (sourcesAtRead(false) ?? []).map(({ node, path }) =>
    path.length === 0
      ? ({ status: "explicit", value: node } as const)
      : path.length === 1
        ? staticObjectPropertyReader(node)(name)
        : ({ status: "dynamic" } as const),
  );
  return {
    values: sources.flatMap((source) =>
      source.status === "explicit" ? [source.value] : [],
    ),
    certain:
      sources.length === 1 &&
      sources[0]?.status !== "dynamic" &&
      sourcesAtRead(true) !== undefined &&
      !index
        .effectsForReferenceWithinActivationAt(read.installation, read.object, [
          name,
        ])
        .effects.some(
          ({ path, timing }) =>
            timing !== "after" && path !== undefined && path.length > 1,
        ),
  };
};

const exportedField = (
  name: ChunkFieldName,
  receivers:
    | ReadonlyMap<CommonJsExportSite, CommonJsExportReceiverEffect>
    | undefined,
  installation: t.CallExpression | undefined,
  bindings: JavaScriptSemanticAnalysisState,
): ChunkField => {
  const applicability = (write: t.AssignmentExpression) => {
    if (receivers === undefined) return "connected";
    const receiver = receivers.get(write);
    return receiver === undefined
      ? "detached"
      : commonJsExportApplicability(receiver, name);
  };
  const effects = commonJsExportFieldEffects(bindings, name).filter(
    ({ node }) =>
      installation === undefined ||
      semanticEffectTimingWithinActivation(installation, node, bindings) !==
        "after",
  );
  const writes = effects.flatMap(({ node }) => {
    const write = exportedFieldWrite(name, node);
    return write === undefined || applicability(write) === "detached"
      ? []
      : [write];
  });
  return {
    values: writes.map(({ right }) => right),
    certain:
      effects.length <= 1 &&
      effects.length === writes.length &&
      writes.every((write) => applicability(write) === "connected"),
  };
};

const exportedFieldWrite = (
  name: ChunkFieldName,
  node: t.Node | undefined,
): t.AssignmentExpression | undefined =>
  t.isAssignmentExpression(node, { operator: "=" }) &&
  t.isMemberExpression(node.left) &&
  t.isIdentifier(node.left.object, { name: "exports" }) &&
  semanticStaticPropertyName(node.left.property, node.left.computed) === name
    ? node
    : undefined;

function* chunkInstallationsSteps(
  program: t.Program,
  bindings: JavaScriptSemanticAnalysisState,
): Generator<void, readonly ChunkObjectRead[]> {
  const installations: ChunkObjectRead[] = [];
  const invoked = new WeakSet<t.Node>();
  yield* traverseJavaScriptAstSteps(program, {
    skip: (node) =>
      t.isObjectExpression(node) || (t.isFunction(node) && !invoked.has(node)),
    enter: (node) => {
      if (!t.isCallExpression(node)) return;
      invoked.add(node.callee);
      const object = installedChunkObject(node, bindings);
      if (object !== undefined)
        installations.push({ object, installation: node });
    },
  });
  return installations;
}

const installedChunkObject = (
  call: t.CallExpression,
  bindings: JavaScriptSemanticAnalysisState,
): t.Identifier | undefined => {
  if (!t.isMemberExpression(call.callee)) return undefined;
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
