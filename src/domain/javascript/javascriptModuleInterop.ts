import { isBuiltin } from "node:module";

import * as t from "@babel/types";

import type { JavaScriptModuleOrigin } from "./javascriptSemanticIr.js";
import {
  hasFreshProjectedReceiver,
  semanticShiftCapturedSelections,
  type SemanticCapturedSelection,
} from "./javascriptSemanticProjectedSources.js";
import {
  resolveSemanticBindingState,
  semanticScopeId,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
  type JavaScriptSemanticMemberEffect,
} from "./javascriptSemanticState.js";
import {
  isUnshadowedGlobal,
  semanticBindingAtRead,
} from "./javascriptSemanticMutationInitializers.js";
import { readSemanticRequireOriginCandidate } from "./javascriptSemanticRequireOriginSlot.js";
import {
  childNodes,
  javaScriptAstChildKeys,
} from "./javascriptSemanticTraversal.js";
import {
  electronMemberPath,
  type JavaScriptIntrinsicInvocation,
} from "./javascriptElectronMemberWrites.js";
import {
  expandJavaScriptInvocationArguments,
  resolveJavaScriptIntrinsicInvocation,
} from "./javascriptIntrinsicInvocation.js";
import {
  SemanticPropertyPathCoverage,
  type JavaScriptSemanticPropertyPath,
} from "./javascriptSemanticPropertyPaths.js";
import {
  readExactJavaScriptLiteral,
  runtimeFunctionParameters,
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { semanticKnownArrayIterationAt } from "./javascriptSemanticReferenceSources.js";
import { semanticNativeArrayIteratorIntactAt } from "./javascriptSemanticArrayLayout.js";
import {
  ambientPathMayObserveAt,
  intrinsicPrototypeMemberMayHaveChanged,
  opaqueCodeMayChangeGlobalRead,
  opaqueCodeMayRebindBinding,
  semanticAmbientIntrinsicWrites,
  semanticAmbientEffectGeneration,
  semanticBindingHasMemberEffectBelow,
  semanticBindingMemberWritesObservedAt,
} from "./javascriptSemanticEffectLog.js";
import {
  semanticDirectEvalRecorded,
  semanticGlobalCodeSites,
} from "./javascriptSemanticEffectRecord.js";
import { semanticConsumerMemo } from "./javascriptSemanticConsumer.js";
import {
  MODULE_HELPER_PARTS,
  MODULE_WRAPPERS,
  TYPESCRIPT_HELPER_NAMES,
  type ModuleHelperPattern,
} from "./javascriptModuleInteropPatterns.js";

const INTRINSICS: Readonly<Record<string, readonly string[]>> = {
  __create: ["Object", "create"],
  __getProtoOf: ["Object", "getPrototypeOf"],
  __defProp: ["Object", "defineProperty"],
  __getOwnPropNames: ["Object", "getOwnPropertyNames"],
  __getOwnPropDesc: ["Object", "getOwnPropertyDescriptor"],
  __hasOwnProp: ["Object", "prototype", "hasOwnProperty"],
};

const PROTOTYPE_PATHS = [["__proto__"], ["constructor", "prototype"]] as const;

type InvocationNode =
  | t.CallExpression
  | t.OptionalCallExpression
  | t.NewExpression
  | t.TaggedTemplateExpression;

type IntrinsicReadObserver = (
  capture: t.Node,
  path: readonly string[],
) => boolean;

interface IntrinsicDependency {
  readonly path: readonly string[];
  readonly capturedAt?: t.Node;
  readonly iteratesArrays?: true;
}

const isObservedCallReceiver = (
  { node, path, receiverEscape }: JavaScriptSemanticMemberEffect,
  selected: readonly string[],
): boolean => {
  if (
    receiverEscape !== true ||
    path.length !== selected.length ||
    path.at(-1) !== null ||
    !path.slice(0, -1).every((key, index) => key === selected[index]) ||
    (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
  )
    return false;
  const callee = unwrapJavaScriptExpression(node.callee).node;
  return (
    (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) &&
    semanticStaticPropertyKey(callee.property, callee.computed) === "call"
  );
};

interface ConvertedWrapperOwner {
  readonly binding: JavaScriptSemanticBindingState;
  readonly reference: t.Identifier;
  readonly replacedMethods: Map<JavaScriptSemanticMemberEffect, boolean>;
  readonly prototypeEffects: Map<string, boolean>;
}

interface ConvertedBuiltinExport {
  readonly origin: JavaScriptModuleOrigin;
  readonly capture: t.Node;
  readonly capturedSelections?: readonly SemanticCapturedSelection[];
  readonly conversionCall: t.CallExpression;
}

interface InteropOrigin {
  readonly conversionCall: t.CallExpression;
  readonly capturedSelections?: readonly SemanticCapturedSelection[];
  readonly origin: JavaScriptModuleOrigin;
  readonly dependencies: readonly IntrinsicDependency[];
  readonly helperBodies: ReadonlySet<t.Node>;
  readonly defaultIsModule: boolean;
  readonly defaultOnly: boolean;
}

const captureInteropMembers = (
  record: InteropOrigin,
  members: readonly string[],
  at: t.Node,
): InteropOrigin => {
  if (members.length === 0) return record;
  const importedPath = [...record.origin.importedPath, ...members];
  return {
    ...record,
    origin: { ...record.origin, importedPath },
    capturedSelections: [
      ...(record.capturedSelections ?? []),
      { at, depth: importedPath.length },
    ],
  };
};

interface InteropHelper {
  readonly dependencies: readonly IntrinsicDependency[];
  readonly helperBodies: ReadonlySet<t.Node>;
  readonly readyAfter: number;
  readonly identity: boolean;
  readonly defaultOnly: boolean;
  readonly builtinOnly: boolean;
  readonly returnsMarkedInput: boolean;
}

export const createSemanticModuleInterop = (
  state: JavaScriptSemanticAnalysisState,
  options?: {
    readonly intrinsicPath: (node: t.Node) => readonly string[] | undefined;
    readonly fixedIntrinsicPaths?: true;
  },
) => {
  let iterationReads = 0;
  const nativeArrayIteration = (array: t.ArrayExpression) => {
    iterationReads += 1;
    return semanticKnownArrayIterationAt(array, state);
  };
  const helpers = new Map<string, InteropHelper | null>();
  const origins = new Map<string, InteropOrigin>();
  const unresolvedAt = new Map<
    string,
    JavaScriptSemanticBindingState | "cycle"
  >();
  const readyReads = new WeakMap<t.Node, boolean>();
  const aliasTargets = new Map<
    string,
    {
      targetBinding: JavaScriptSemanticBindingState;
      node: t.Identifier;
      selectsMember: boolean;
    }
  >();
  const aliasChangedCache = new Map<string, boolean>();
  const calls = new WeakMap<t.Node, InteropOrigin>();
  const intrinsicBindings = new Map<string, readonly string[] | null>();
  const writes: {
    readonly scope: string;
    readonly offset: number;
    readonly coverage: SemanticPropertyPathCoverage;
  }[] = [];
  const invalidatedBindings = new Map<string, boolean>();
  const invalidatedCalls = new WeakMap<t.Node, boolean>();
  const opaqueMutationPath = (node: t.Node): readonly string[] => {
    let current: t.Node | undefined = node;
    while (current !== undefined) {
      if (t.isFunction(current))
        return ["opaque-intrinsic", semanticScopeId("function", current)];
      current = state.parentsByNode.get(current);
    }
    return ["intrinsic"];
  };

  const intrinsicPath =
    options?.intrinsicPath ??
    ((node: t.Node): readonly string[] | undefined => {
      let current = node;
      const visited = new Set<string>();
      const pending: { id: string; suffixLength: number }[] = [];
      let suffix: readonly string[] = [];
      const finish = (
        path: readonly string[] | undefined,
      ): readonly string[] | undefined => {
        for (const binding of pending)
          intrinsicBindings.set(
            binding.id,
            path === undefined
              ? null
              : path.slice(0, path.length - binding.suffixLength),
          );
        return path;
      };
      for (;;) {
        const { root, members } = electronMemberPath(current);
        if (members.some((member) => member === null)) return finish(undefined);
        suffix = [...(members as readonly string[]), ...suffix];
        for (const global of ["Array", "Object", "Function", "Reflect"])
          if (isUnshadowedGlobal(root, state, global))
            return finish(["intrinsic", global, ...suffix]);
        for (const global of ["globalThis", "global", "window", "self"])
          if (isUnshadowedGlobal(root, state, global))
            return finish(["intrinsic", ...suffix]);
        if (!t.isIdentifier(root)) return finish(undefined);
        const binding = resolveSemanticBindingState(state, root, root.name);
        const cached =
          binding === undefined
            ? undefined
            : intrinsicBindings.get(binding.bindingId);
        if (cached !== undefined)
          return finish(cached === null ? undefined : [...cached, ...suffix]);
        const initializer = semanticStableInitializer(binding, state);
        if (
          binding === undefined ||
          initializer === undefined ||
          initializer.projection.some((segment) => segment === null) ||
          visited.has(binding.bindingId)
        )
          return finish(undefined);
        visited.add(binding.bindingId);
        pending.push({ id: binding.bindingId, suffixLength: suffix.length });
        suffix = [...initializer.projection.map(String), ...suffix];
        current = initializer.node;
      }
    });

  const capturedIntrinsic = (
    node: t.Node,
  ): Required<Omit<IntrinsicDependency, "iteratesArrays">> | undefined => {
    const path = intrinsicPath(node);
    if (path === undefined) return undefined;
    const visited = new Set<string>();
    let current = node;
    let capturedAt = node;
    let suffixLength = 0;
    for (;;) {
      const { root, members } = electronMemberPath(current);
      suffixLength += members.length;
      if (!t.isIdentifier(root)) return undefined;
      const binding = resolveSemanticBindingState(state, root, root.name);
      if (binding === undefined) return { path, capturedAt };
      const initializer = semanticStableInitializer(binding, state);
      if (
        initializer === undefined ||
        (initializer.node.end ?? Infinity) >= (root.start ?? -1) ||
        visited.has(binding.bindingId)
      )
        return undefined;
      visited.add(binding.bindingId);
      if (suffixLength === 0) capturedAt = initializer.node;
      suffixLength += initializer.projection.length;
      current = initializer.node;
    }
  };

  const staticString = (node: t.Node | undefined): string | undefined => {
    if (node === undefined) return undefined;
    const visited = new Set<string>();
    let current = node;
    for (;;) {
      const literal = readExactJavaScriptLiteral(current);
      if (literal.found)
        return typeof literal.value === "string" ? literal.value : undefined;
      const expression = unwrapJavaScriptExpression(current).node;
      if (!t.isIdentifier(expression)) return undefined;
      const binding = resolveSemanticBindingState(
        state,
        expression,
        expression.name,
      );
      const initializer = semanticStableInitializer(binding, state);
      if (
        binding === undefined ||
        initializer === undefined ||
        initializer.projection.length !== 0 ||
        (initializer.node.end ?? Infinity) >= (expression.start ?? -1) ||
        visited.has(binding.bindingId)
      )
        return undefined;
      visited.add(binding.bindingId);
      current = initializer.node;
    }
  };

  const intrinsicReadChanged = (
    node: t.Node,
    path: readonly string[],
    mayObserve?: IntrinsicReadObserver,
  ): boolean => {
    const capture = capturedIntrinsic(node)?.capturedAt ?? node;
    const scope = opaqueMutationPath(capture).join(".");
    const method = path.at(-1);
    const inherited =
      (method === "bind" || method === "call" || method === "apply") &&
      !(method === "apply" && path.length === 3 && path[1] === "Reflect")
        ? ["intrinsic", "Function", "prototype", method]
        : undefined;
    return (
      mayObserve?.(capture, path) === true ||
      (inherited !== undefined && mayObserve?.(capture, inherited) === true) ||
      writes.some(
        (write) =>
          (write.scope === scope || write.scope === "intrinsic") &&
          write.offset < (capture.start ?? -1) &&
          (write.coverage.covers(path) ||
            (inherited !== undefined && write.coverage.covers(inherited))),
      )
    );
  };

  const boundValuePath = (createdAt: t.CallExpression) =>
    createdAt.start == null || createdAt.end == null
      ? undefined
      : ["bound-function", String(createdAt.start), String(createdAt.end)];

  const resolveBoundIntrinsic = (
    node: t.Node,
    mayObserve?: IntrinsicReadObserver,
    externalPath?: (node: t.Node) => readonly string[] | undefined,
  ):
    | (JavaScriptIntrinsicInvocation & { readonly createdAt: t.CallExpression })
    | undefined => {
    const capturedCallable = (node: t.Node) => {
      const intrinsic = capturedIntrinsic(node);
      if (intrinsic !== undefined) return intrinsic;
      const path = externalPath?.(node);
      return path === undefined ? undefined : { path, capturedAt: node };
    };
    const visited = new Set<string>();
    const argumentGroups: t.CallExpression["arguments"][] = [];
    const bindReads: t.Node[] = [];
    let opaqueArguments = false;
    let createdAt: t.CallExpression | undefined;
    let boundBindRead: t.Node | undefined;
    let receiver: t.Node | undefined;
    let current = node;
    for (;;) {
      current = unwrapJavaScriptExpression(current).node;
      if (t.isIdentifier(current)) {
        const binding = resolveSemanticBindingState(
          state,
          current,
          current.name,
        );
        const initializer = semanticStableInitializer(binding, state);
        if (
          binding === undefined ||
          initializer === undefined ||
          initializer.projection.length !== 0 ||
          (initializer.node.end ?? Infinity) >= (current.start ?? -1) ||
          visited.has(binding.bindingId)
        )
          return undefined;
        visited.add(binding.bindingId);
        current = initializer.node;
        continue;
      }
      if (!t.isCallExpression(current)) return undefined;
      createdAt ??= current;
      if (boundBindRead !== undefined) {
        const path = boundValuePath(current);
        if (path !== undefined)
          opaqueArguments ||= intrinsicReadChanged(
            boundBindRead,
            [...path, "bind"],
            mayObserve,
          );
        boundBindRead = undefined;
      }
      const { root, members } = electronMemberPath(current.callee);
      let bindTarget = root;
      let bindingArguments: JavaScriptIntrinsicInvocation["arguments"] =
        expandJavaScriptInvocationArguments(
          current.arguments,
          nativeArrayIteration,
        );
      let captured = capturedCallable(current.callee);
      let terminal = captured?.path.at(-1) === "bind";
      let path: readonly string[] | undefined = captured?.path.slice(0, -1);
      if (members.at(-1) === "bind") {
        if (!terminal && members.length !== 1) return undefined;
        bindReads.push(captured?.capturedAt ?? current.callee);
        if (!terminal) boundBindRead = current.callee;
      } else {
        const invocation = resolveJavaScriptIntrinsicInvocation(
          current,
          intrinsicPath,
          (callee) => boundIntrinsic(callee, mayObserve, externalPath),
          (reference, selected) =>
            intrinsicReadChanged(reference, selected, mayObserve),
          nativeArrayIteration,
        );
        if (
          invocation?.kind !== "known" ||
          invocation.path.join(".") !== "intrinsic.Function.prototype.bind" ||
          invocation.receiver === undefined
        )
          return undefined;
        bindTarget = invocation.receiver;
        bindingArguments = invocation.arguments;
        captured = capturedCallable(bindTarget);
        terminal = captured !== undefined;
        path = captured?.path;
      }
      receiver = bindingArguments?.[0];
      const ownArguments = bindingArguments?.slice(1) ?? [];
      opaqueArguments ||=
        bindingArguments === undefined || t.isSpreadElement(receiver);
      opaqueArguments ||= ownArguments.some((argument) =>
        t.isSpreadElement(argument),
      );
      argumentGroups.push(ownArguments);
      if (!terminal || path === undefined) {
        current = bindTarget;
        continue;
      }
      if (captured !== undefined && mayObserve !== undefined)
        opaqueArguments ||= intrinsicReadChanged(
          captured.capturedAt,
          path,
          mayObserve,
        );
      const boundPath = [...path, "bind"];
      const functionBind = ["intrinsic", "Function", "prototype", "bind"];
      opaqueArguments ||= bindReads.some((capture) => {
        if (
          mayObserve?.(capture, boundPath) ||
          mayObserve?.(capture, functionBind)
        )
          return true;
        const scope = opaqueMutationPath(capture).join(".");
        return writes.some(
          (write) =>
            (write.scope === scope || write.scope === "intrinsic") &&
            write.offset < (capture.start ?? -1) &&
            (write.coverage.covers(boundPath) ||
              write.coverage.covers(functionBind)),
        );
      });
      return {
        kind: opaqueArguments ? "opaque" : "known",
        path,
        createdAt,
        ...(receiver === undefined ? {} : { receiver }),
        arguments: opaqueArguments
          ? undefined
          : argumentGroups.toReversed().flat(),
      };
    }
  };

  const activeBoundValues = new WeakSet<t.Node>();
  const boundIntrinsic = (
    node: t.Node,
    mayObserve?: IntrinsicReadObserver,
    externalPath?: (node: t.Node) => readonly string[] | undefined,
  ): ReturnType<typeof resolveBoundIntrinsic> => {
    if (activeBoundValues.has(node)) return undefined;
    activeBoundValues.add(node);
    try {
      return resolveBoundIntrinsic(node, mayObserve, externalPath);
    } finally {
      activeBoundValues.delete(node);
    }
  };

  const isFreshObject = (node: t.Node): boolean => {
    const visited = new Set<string>();
    let current = node;
    for (;;) {
      current = unwrapJavaScriptExpression(current).node;
      if (
        t.isObjectExpression(current) ||
        t.isArrayExpression(current) ||
        t.isFunction(current) ||
        (t.isClass(current) && !current.decorators?.length) ||
        t.isRegExpLiteral(current)
      )
        return true;
      if (!t.isIdentifier(current)) return false;
      const binding = resolveSemanticBindingState(state, current, current.name);
      const initializer = unprojectedInitializer(binding, state);
      if (
        binding === undefined ||
        initializer === undefined ||
        (!t.isFunctionDeclaration(initializer) &&
          (initializer.end ?? Infinity) >= (current.start ?? -1)) ||
        visited.has(binding.bindingId)
      )
        return false;
      visited.add(binding.bindingId);
      current = initializer;
    }
  };

  const helperProof = (
    binding: JavaScriptSemanticBindingState,
  ): InteropHelper | undefined => {
    const cached = helpers.get(binding.bindingId);
    if (cached !== undefined) return cached ?? undefined;
    helpers.set(binding.bindingId, null);
    if (state.scopesById.get(binding.scopeId)?.kind !== "program")
      return undefined;
    const wrapper = unprojectedInitializer(binding, state);
    if (wrapper === undefined) return undefined;
    if (identityFunction(wrapper, state)) {
      const proof = {
        dependencies: [],
        helperBodies: new Set<t.Node>(),
        readyAfter: t.isFunctionDeclaration(wrapper)
          ? -1
          : (wrapper.end ?? Infinity),
        identity: true,
        defaultOnly: false,
        builtinOnly: false,
        returnsMarkedInput: false,
      };
      helpers.set(binding.bindingId, proof);
      return proof;
    }
    const match = matchHelper(wrapper, MODULE_WRAPPERS, state);
    if (match === undefined) return undefined;
    const matches = [match];
    let readyAfter = wrapper.end ?? Infinity;
    for (const [role, patterns] of Object.entries(MODULE_HELPER_PARTS)) {
      const partBinding = match.roles.get(role);
      if (partBinding === undefined) continue;
      const part = unprojectedInitializer(partBinding, state);
      const matched =
        part === undefined ? undefined : matchHelper(part, patterns, state);
      if (part === undefined || matched === undefined) return undefined;
      matches.push(matched);
      readyAfter = Math.max(readyAfter, part.end ?? Infinity);
    }
    const dependencies: IntrinsicDependency[] = [];
    for (const { roles, pattern } of matches) {
      for (const path of pattern.reads)
        dependencies.push({ path: ["intrinsic", ...path] });
      if (pattern.iteratesArrays === true)
        dependencies.push({
          path: ["intrinsic", "Array", "prototype", "Symbol.iterator"],
          iteratesArrays: true,
        });
      for (const [role, dependency] of roles) {
        const expected = INTRINSICS[role];
        if (expected === undefined) continue;
        const initializer = unprojectedInitializer(dependency, state);
        const captured =
          initializer === undefined
            ? undefined
            : capturedIntrinsic(initializer);
        if (
          initializer === undefined ||
          captured === undefined ||
          JSON.stringify(captured.path) !==
            JSON.stringify(["intrinsic", ...expected])
        )
          return undefined;
        readyAfter = Math.max(readyAfter, initializer.end ?? Infinity);
        dependencies.push(captured);
        if (role === "__hasOwnProp")
          dependencies.push({ path: [...captured.path, "call"] });
      }
    }
    dependencies.push(
      { path: ["intrinsic", "Function", "prototype", "bind"] },
      { path: ["intrinsic", "Function", "prototype", "call"] },
    );
    const proof = {
      dependencies,
      helperBodies: new Set(
        matches.map(({ implementation }) => implementation),
      ),
      identity: false,
      defaultOnly: match.pattern.defaultOnly === true,
      builtinOnly: matches.some(({ pattern }) => pattern.builtinOnly),
      returnsMarkedInput: match.pattern.returnsMarkedInput === true,
      readyAfter,
    };
    helpers.set(binding.bindingId, proof);
    return proof;
  };

  const provenCall = (node: t.Node) => {
    if (!t.isCallExpression(node) || !t.isIdentifier(node.callee))
      return undefined;
    const helper = resolveSemanticBindingState(
      state,
      node.callee,
      node.callee.name,
    );
    const proof = helper === undefined ? undefined : helperProof(helper);
    const input = node.arguments[0];
    const mode = node.arguments[1];
    const literalMode =
      mode === undefined
        ? { found: true, value: false }
        : t.isExpression(mode)
          ? readExactJavaScriptLiteral(mode)
          : { found: false };
    if (
      proof === undefined ||
      proof.readyAfter >= (node.start ?? -1) ||
      !t.isExpression(input) ||
      node.arguments.length > 2 ||
      !literalMode.found
    )
      return undefined;
    return {
      call: node,
      input,
      identity: proof.identity,
      defaultOnly: proof.defaultOnly,
      builtinOnly: proof.builtinOnly,
      returnsMarkedInput: proof.returnsMarkedInput,
      nodeMode: Boolean(literalMode.value),
      helperBodies: proof.helperBodies,
      dependencies: proof.dependencies.map((dependency) => ({
        ...dependency,
        capturedAt: dependency.capturedAt ?? node,
      })),
    };
  };

  const convertedOrigin = (
    converted: NonNullable<ReturnType<typeof provenCall>>,
    required: t.Node,
    members: readonly string[],
  ): InteropOrigin | undefined => {
    const origin = readSemanticRequireOriginCandidate(required, state)?.origin;
    if (origin === undefined || origin.importedPath.length !== 0)
      return undefined;
    const builtin = isBuiltin(origin.specifier);
    if (
      !builtin &&
      (converted.builtinOnly || origin.loaderAuthority === "candidate")
    )
      return undefined;
    const defaultIsModule =
      !converted.identity && (builtin || converted.nodeMode);
    return members[0] === "default" && !defaultIsModule
      ? undefined
      : {
          conversionCall: converted.call,
          origin: { ...origin, importedPath: members },
          dependencies: converted.dependencies,
          helperBodies: converted.helperBodies,
          defaultIsModule,
          defaultOnly: converted.defaultOnly,
        };
  };

  const callOrigin = (node: t.Node): InteropOrigin | undefined => {
    const cached = calls.get(node);
    if (cached !== undefined) return cached;
    const { root, members } = electronMemberPath(node);
    if (!members.every((member): member is string => member !== null))
      return undefined;
    const converted = provenCall(root);
    const result =
      converted === undefined
        ? undefined
        : convertedOrigin(converted, converted.input, members);
    if (result === undefined) return undefined;
    const captured =
      members.length > 0
        ? {
            ...result,
            capturedSelections: [{ at: node, depth: members.length }],
          }
        : result;
    calls.set(node, captured);
    return captured;
  };

  const twoInitializerOrigin = (
    binding: JavaScriptSemanticBindingState,
  ): InteropOrigin | undefined => {
    const [initial, converted] = binding.initializers;
    if (
      binding.definitions.length !== 2 ||
      binding.definitions[0]?.kind !== "variable" ||
      binding.definitions[1]?.kind !== "assignment" ||
      binding.initializers.length !== 2 ||
      initial === undefined ||
      converted === undefined ||
      initial.projection.length !== 0 ||
      converted.projection.length !== 0 ||
      state.conditionallySkippedExpressions.has(initial.node)
    )
      return undefined;
    const call = converted.node;
    const assignment = state.parentsByNode.get(call);
    const statement =
      assignment === undefined
        ? undefined
        : state.parentsByNode.get(assignment);
    const declaration = state.parentsByNode.get(initial.node);
    const declarationStatement =
      declaration === undefined
        ? undefined
        : state.parentsByNode.get(declaration);
    if (
      !t.isCallExpression(call) ||
      !t.isIdentifier(call.callee) ||
      !t.isAssignmentExpression(assignment, { operator: "=" }) ||
      assignment.right !== call ||
      !t.isIdentifier(assignment.left, { name: binding.name }) ||
      !t.isExpressionStatement(statement) ||
      !t.isVariableDeclarator(declaration) ||
      !t.isVariableDeclaration(declarationStatement) ||
      state.parentsByNode.get(statement) !==
        state.parentsByNode.get(declarationStatement) ||
      (initial.node.start ?? Infinity) >= (call.start ?? -1)
    )
      return undefined;
    const convertedCall = provenCall(call);
    const input = convertedCall?.input;
    if (
      !t.isIdentifier(input) ||
      resolveSemanticBindingState(state, input, input.name) !== binding
    )
      return undefined;
    return convertedCall === undefined
      ? undefined
      : convertedOrigin(convertedCall, initial.node, []);
  };

  const origin = (
    binding: JavaScriptSemanticBindingState,
  ): InteropOrigin | undefined => {
    const cached = origins.get(binding.bindingId);
    if (cached !== undefined) return cached;

    let currentBinding: JavaScriptSemanticBindingState | undefined = binding;
    const visited = new Set<string>();
    const steps: {
      binding: JavaScriptSemanticBindingState;
      segments: readonly string[];
      initializer: t.Node;
    }[] = [];
    let baseOrigin: InteropOrigin | undefined;
    const unresolved = (
      at: JavaScriptSemanticBindingState | "cycle",
    ): undefined => {
      for (const id of visited) unresolvedAt.set(id, at);
      return undefined;
    };

    while (currentBinding !== undefined) {
      const alreadyCached = origins.get(currentBinding.bindingId);
      if (alreadyCached !== undefined) {
        baseOrigin = alreadyCached;
        break;
      }
      if (visited.has(currentBinding.bindingId)) return unresolved("cycle");
      const known = unresolvedAt.get(currentBinding.bindingId);
      if (
        known === "cycle" ||
        (known !== undefined &&
          known !== currentBinding &&
          origin(known) === undefined)
      )
        return unresolved(known);
      visited.add(currentBinding.bindingId);

      const single = semanticStableInitializer(currentBinding, state);
      if (single !== undefined) {
        if (
          !single.projection.every(
            (key): key is string => typeof key === "string",
          )
        )
          return unresolved(currentBinding);
        const converted = callOrigin(single.node);
        if (converted !== undefined) {
          if (
            converted.origin.importedPath.length === 0 &&
            single.projection[0] === "default" &&
            !converted.defaultIsModule
          )
            return unresolved(currentBinding);
          baseOrigin = captureInteropMembers(
            converted,
            single.projection as readonly string[],
            single.node,
          );
          break;
        }
        const { root, members } = electronMemberPath(single.node);
        if (
          !t.isIdentifier(root) ||
          !members.every((member): member is string => member !== null)
        )
          return unresolved(currentBinding);
        const targetBinding = resolveSemanticBindingState(
          state,
          root,
          root.name,
        );
        if (targetBinding === undefined || targetBinding === currentBinding)
          return unresolved(currentBinding);
        aliasTargets.set(currentBinding.bindingId, {
          targetBinding,
          node: root,
          selectsMember: members.length > 0 || single.projection.length > 0,
        });
        steps.push({
          binding: currentBinding,
          initializer: single.node,
          segments: [
            ...(members as readonly string[]),
            ...(single.projection as readonly string[]),
          ],
        });
        currentBinding = targetBinding;
        continue;
      }

      const twoInit = twoInitializerOrigin(currentBinding);
      if (twoInit !== undefined) {
        baseOrigin = twoInit;
        break;
      }
      return unresolved(currentBinding);
    }

    if (baseOrigin === undefined) return undefined;
    origins.set(currentBinding!.bindingId, baseOrigin);

    let currentOrigin = baseOrigin;
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i]!;
      const firstSegment = step.segments[0];
      if (
        currentOrigin.origin.importedPath.length === 0 &&
        firstSegment === "default" &&
        !currentOrigin.defaultIsModule
      )
        return unresolved(step.binding);
      currentOrigin = captureInteropMembers(
        currentOrigin,
        step.segments,
        step.initializer,
      );
      origins.set(step.binding.bindingId, currentOrigin);
    }
    return currentOrigin;
  };
  const invalidatedOrigin = (record: InteropOrigin | undefined): boolean =>
    record?.dependencies.some(({ path, capturedAt }) => {
      if (capturedAt === undefined) return true;
      const scope = opaqueMutationPath(capturedAt).join(".");
      return writes.some(
        (write) =>
          (write.scope === scope || write.scope === "intrinsic") &&
          write.offset < (capturedAt.start ?? -1) &&
          write.coverage.covers(path),
      );
    }) ?? false;
  const readsNativeIntrinsics = (
    {
      dependencies,
      helperBodies,
    }: Pick<InteropHelper, "dependencies" | "helperBodies">,
    call: t.Node,
  ): boolean => {
    const insideProvenHelper = (site: t.Node | undefined): boolean => {
      for (
        let node = site;
        node !== undefined;
        node = state.parentsByNode.get(node)
      ) {
        if (helperBodies.has(node)) return true;
      }
      return false;
    };
    return (
      !semanticDirectEvalRecorded(state) &&
      dependencies.every(({ path, capturedAt = call, iteratesArrays }) => {
        const [, root = "", ...members] = path;
        const selected = ["global", root, ...members];
        const readsOwnCall =
          members.at(-1) === "call" && members.at(-2) === "hasOwnProperty";
        const mayObserve = (dependency: readonly string[]) =>
          ambientPathMayObserveAt(
            state,
            capturedAt,
            dependency,
            members.length === 0 ? "value" : "contents",
            (effect) =>
              insideProvenHelper(effect.node) ||
              (readsOwnCall && isObservedCallReceiver(effect, selected)),
          );
        return (
          (iteratesArrays !== true ||
            semanticNativeArrayIteratorIntactAt(state, capturedAt)) &&
          !mayObserve(selected) &&
          (!readsOwnCall ||
            !mayObserve([...selected.slice(0, -1), "__proto__", "call"])) &&
          !opaqueCodeMayChangeGlobalRead(capturedAt, state, root)
        );
      })
    );
  };

  const convertedBeforeRead = (read: t.Identifier): boolean => {
    const reads: t.Node[] = [];
    let current: t.Node = read;
    let ready = readyReads.get(current);
    while (ready === undefined) {
      reads.push(current);
      if (!t.isIdentifier(current)) {
        ready = true;
        break;
      }
      const binding = resolveSemanticBindingState(state, current, current.name);
      const converted = binding?.initializers.at(-1);
      const observed =
        binding === undefined
          ? undefined
          : semanticBindingAtRead(binding, current, state);
      if (
        binding === undefined ||
        converted === undefined ||
        observed === undefined ||
        (observed.status === "ordered" && !observed.hasDefiniteInitializer) ||
        !observed.binding.initializers.some(
          ({ node }) => node === converted.node,
        )
      ) {
        ready = false;
        break;
      }
      const alias = aliasTargets.get(binding.bindingId);
      if (alias === undefined) ready = true;
      else {
        current = alias.node;
        ready = readyReads.get(current);
      }
    }
    for (const node of reads) readyReads.set(node, ready);
    return ready;
  };

  const builtinExport = (node: t.Node): ConvertedBuiltinExport | undefined => {
    const { root, members } = electronMemberPath(node);
    if (!members.every((member): member is string => member !== null))
      return undefined;
    const binding = t.isIdentifier(root)
      ? resolveSemanticBindingState(state, root, root.name)
      : undefined;
    const record = binding === undefined ? callOrigin(root) : origin(binding);
    if (
      record === undefined ||
      !isBuiltin(record.origin.specifier) ||
      (t.isIdentifier(root) && !convertedBeforeRead(root)) ||
      !readsNativeIntrinsics(record, node) ||
      !capturesUnchanged(record, node, members)
    )
      return undefined;
    const [selected, ...rest] = [...record.origin.importedPath, ...members];
    const capture =
      members.length === 0
        ? (record.capturedSelections?.at(-1)?.at ?? node)
        : node;
    const capturedSelections =
      selected === "default"
        ? semanticShiftCapturedSelections(record.capturedSelections, -1)
        : record.capturedSelections;
    const lookup = {
      capture,
      conversionCall: record.conversionCall,
      ...(capturedSelections === undefined ? {} : { capturedSelections }),
    };
    if (selected === "default")
      return record.defaultIsModule &&
        !intrinsicPrototypeMemberMayHaveChanged(
          state,
          "Function",
          "__esModule",
          record.conversionCall,
        )
        ? {
            origin: { ...record.origin, importedPath: rest },
            ...lookup,
          }
        : undefined;
    return selected === undefined || record.defaultOnly
      ? undefined
      : {
          origin: { ...record.origin, importedPath: [selected, ...rest] },
          ...lookup,
        };
  };

  const memberSlotEffects = (
    binding: JavaScriptSemanticBindingState,
    reference: t.Identifier,
    path: JavaScriptSemanticPropertyPath,
    observation: { readonly at: t.Node; readonly freshWithinActivation?: true },
  ) => {
    const { binding: observed } = semanticBindingAtRead(
      binding,
      reference,
      state,
    );
    return semanticBindingMemberWritesObservedAt(
      state,
      binding,
      path,
      {
        ...observation,
        at: () => observation.at,
        capturedAt: undefined,
        captured: [...observed.initializers, ...observed.referenceInitializers],
      },
      hasFreshProjectedReceiver,
    );
  };

  const hasPrototypeEffects = (
    { binding, reference, prototypeEffects }: ConvertedWrapperOwner,
    path: JavaScriptSemanticPropertyPath,
    prototype: readonly string[],
  ): boolean => {
    const key = JSON.stringify([path, prototype]);
    let present = prototypeEffects.get(key);
    if (present === undefined) {
      present = semanticBindingHasMemberEffectBelow(
        semanticBindingAtRead(binding, reference, state).binding,
        [...path, ...prototype, null],
        path.length,
      );
      prototypeEffects.set(key, present);
    }
    return present;
  };

  const calledMethodMayBeReplaced = (
    owner: ConvertedWrapperOwner,
    effect: JavaScriptSemanticMemberEffect,
  ): boolean => {
    const known = owner.replacedMethods.get(effect);
    if (known !== undefined) return known;
    const replaced = readCalledMethodReplacement(owner, effect);
    owner.replacedMethods.set(effect, replaced);
    return replaced;
  };

  const readCalledMethodReplacement = (
    owner: ConvertedWrapperOwner,
    { node, path }: JavaScriptSemanticMemberEffect,
  ): boolean => {
    const { binding, reference } = owner;
    const called =
      t.isCallExpression(node) || t.isOptionalCallExpression(node)
        ? node.callee
        : t.isTaggedTemplateExpression(node)
          ? node.tag
          : undefined;
    if (node === undefined || called === undefined) return true;
    const callee = unwrapJavaScriptExpression(called).node;
    if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
      return true;
    const method = semanticStaticPropertyKey(callee.property, callee.computed);
    return (
      memberSlotEffects(binding, reference, [...path, method], { at: node })
        .writes.length > 0 ||
      PROTOTYPE_PATHS.some((prototype) => {
        if (!hasPrototypeEffects(owner, path, prototype)) return false;
        const inherited = memberSlotEffects(
          binding,
          reference,
          [...path, ...prototype, method],
          { at: node },
        );
        return (
          inherited.writes.length > 0 ||
          inherited.escapeMayPrecede(
            (effect) =>
              effect.path.length > path.length &&
              (effect.receiverEscape !== true ||
                calledMethodMayBeReplaced(owner, effect)),
          )
        );
      }) ||
      (method !== null &&
        intrinsicPrototypeMemberMayHaveChanged(state, "Object", method, node))
    );
  };

  const memberSlotsUnchanged = (
    node: t.Node,
    path: readonly string[],
  ): boolean => {
    if (path.length === 0) return true;
    const { root } = electronMemberPath(node);
    if (!t.isIdentifier(root)) return true;
    let reference = root;
    let binding = resolveSemanticBindingState(state, root, root.name);
    while (binding !== undefined) {
      const owner: ConvertedWrapperOwner = {
        binding,
        reference,
        replacedMethods: new Map(),
        prototypeEffects: new Map(),
      };
      const effects = memberSlotEffects(binding, reference, path, { at: node });
      if (
        effects.writes.length > 0 ||
        effects.escapeMayPrecede(
          (effect) =>
            effect.path.length < path.length &&
            (effect.receiverEscape !== true ||
              calledMethodMayBeReplaced(owner, effect)),
        )
      )
        return false;
      const alias = aliasTargets.get(binding.bindingId);
      if (alias === undefined || alias.selectsMember) return true;
      binding = alias.targetBinding;
      reference = alias.node;
    }
    return false;
  };

  const capturesUnchanged = (
    record: InteropOrigin,
    node: t.Node,
    members: readonly string[],
  ): boolean => {
    let previousDepth = 0;
    for (const { at, depth } of record.capturedSelections ?? []) {
      const path = record.origin.importedPath.slice(previousDepth, depth);
      if (!memberSlotsUnchanged(at, path)) return false;
      previousDepth = depth;
    }
    return memberSlotsUnchanged(node, members);
  };

  const importedPromiseInputs = (root: t.Identifier) => {
    const inputs = new Map<
      string,
      {
        readonly binding: JavaScriptSemanticBindingState;
        readonly reference: t.Identifier;
      }
    >();
    let reference = root;
    for (;;) {
      const binding = resolveSemanticBindingState(
        state,
        reference,
        reference.name,
      );
      if (binding === undefined || inputs.has(binding.bindingId))
        return undefined;
      const source = semanticStableInitializer(binding, state);
      if (source === undefined || source.projection.length > 0)
        return undefined;
      const read = semanticBindingAtRead(binding, reference, state);
      if (
        read.status !== "ordered" ||
        !read.hasDefiniteInitializer ||
        read.binding.initializers[0] !== source ||
        read.binding.referenceInitializers.length > 0
      )
        return undefined;
      inputs.set(binding.bindingId, { binding, reference });
      const initializer = unwrapJavaScriptExpression(source.node).node;
      if (t.isImportExpression(initializer))
        return {
          inputs,
          freshInScope:
            binding.scopeId === state.scopeByNode.get(root)?.scopeId,
        };
      if (!t.isIdentifier(initializer)) return undefined;
      reference = initializer;
    }
  };

  const inputSlotMayBeSet = (
    input: t.Node,
    call: t.Node,
    slot: string,
  ): boolean => {
    let { root, members } = electronMemberPath(input);
    while (t.isSequenceExpression(root)) {
      const last = root.expressions.at(-1);
      if (last === undefined) return true;
      const selected = electronMemberPath(last);
      root = selected.root;
      members = [...selected.members, ...members];
    }
    if (!t.isIdentifier(root))
      return members.length > 0 || !t.isImportExpression(root);
    if (members.length > 0) return true;
    const source = importedPromiseInputs(root);
    if (source === undefined) return true;
    const { inputs, freshInScope } = source;
    const settlesConversion = (node: t.Node | undefined): boolean => {
      if (!t.isAwaitExpression(node)) return false;
      for (
        let parent = state.parentsByNode.get(call);
        t.isExpression(parent) && !t.isFunction(parent);
        parent = state.parentsByNode.get(parent)
      ) {
        if (parent === node) return true;
      }
      return false;
    };
    for (const { binding, reference } of inputs.values()) {
      const read = {
        at: root,
        ...(freshInScope ? { freshWithinActivation: true as const } : {}),
      };
      const effects = memberSlotEffects(binding, reference, [slot], read);
      const inherited = memberSlotEffects(
        binding,
        reference,
        ["__proto__", slot],
        read,
      );
      const escapesBeforeConversion = (
        effect: JavaScriptSemanticMemberEffect,
      ) => effect.node !== call && !settlesConversion(effect.node);
      if (
        effects.escapeMayPrecede(escapesBeforeConversion) ||
        inherited.escapeMayPrecede(escapesBeforeConversion) ||
        inherited.writes.some(
          (effect) =>
            !inherited.superseded(effect) &&
            !t.isUnaryExpression(effect.node, { operator: "delete" }),
        )
      )
        return true;
      if (
        effects.writes.some((effect) => {
          if (
            effects.superseded(effect) ||
            t.isUnaryExpression(effect.node, { operator: "delete" })
          )
            return false;
          if (effect.assignedSources === undefined) return true;
          return effect.assignedSources.some(({ node, projection }) => {
            const value = readExactJavaScriptLiteral(node);
            return (
              projection.length > 0 || !value.found || Boolean(value.value)
            );
          });
        })
      )
        return true;
    }
    return false;
  };

  const inputMayBeMarked = (input: t.Node, call: t.Node): boolean =>
    intrinsicPrototypeMemberMayHaveChanged(
      state,
      "Promise",
      "__esModule",
      call,
    ) || inputSlotMayBeSet(input, call, "__esModule");

  const conversion = (node: t.Node) => {
    const converted = provenCall(node);
    return converted !== undefined && readsNativeIntrinsics(converted, node)
      ? converted
      : undefined;
  };

  const conversionReferences = (
    node: t.Node,
    path: JavaScriptSemanticPropertyPath,
    awaitsResult: boolean,
  ) => {
    const converted = conversion(node);
    if (converted === undefined) return undefined;
    const { input, identity, defaultOnly, returnsMarkedInput } = converted;
    const [selected] = path;
    const dynamic = selected === null || typeof selected === "object";
    return [
      ...(!identity && (selected === "default" || dynamic)
        ? [{ node: input, path: path.slice(1), preservesAwait: false }]
        : []),
      {
        node: input,
        path,
        preservesAwait:
          identity ||
          (awaitsResult &&
            (intrinsicPrototypeMemberMayHaveChanged(state, "Promise", "then") ||
              (!defaultOnly &&
                inputSlotMayBeSet(input, converted.call, "then")) ||
              (returnsMarkedInput && inputMayBeMarked(input, converted.call)))),
      },
    ];
  };

  const dispatches =
    options?.fixedIntrinsicPaths === true
      ? new WeakMap<
          InvocationNode,
          {
            readonly invocation: JavaScriptIntrinsicInvocation | undefined;
            readonly settled: true;
            readonly writes: number;
            readonly opaqueSites: number;
          }
        >()
      : undefined;
  const resolveIntrinsicInvocation = (
    node: InvocationNode,
    callablePath = intrinsicPath,
    mayObserve?: IntrinsicReadObserver,
  ) =>
    resolveJavaScriptIntrinsicInvocation(
      node,
      callablePath,
      mayObserve === undefined
        ? boundIntrinsic
        : (callee) => boundIntrinsic(callee, mayObserve),
      mayObserve === undefined
        ? intrinsicReadChanged
        : (reference, path) =>
            intrinsicReadChanged(reference, path, mayObserve),
      nativeArrayIteration,
    );
  const intrinsicInvocationFacts = (
    node: InvocationNode,
  ): {
    readonly invocation: JavaScriptIntrinsicInvocation | undefined;
    readonly settled: boolean;
  } => {
    const opaqueSites = semanticGlobalCodeSites(state).length;
    const prior = dispatches?.get(node);
    if (prior?.writes === writes.length && prior.opaqueSites === opaqueSites)
      return prior;
    const readsBefore = iterationReads;
    const invocation = resolveIntrinsicInvocation(node);
    if (dispatches === undefined || readsBefore !== iterationReads)
      return { invocation, settled: false };
    const facts = {
      invocation,
      settled: true as const,
      writes: writes.length,
      opaqueSites,
    };
    dispatches.set(node, facts);
    return facts;
  };
  return {
    origin,
    callOrigin,
    builtinExport,
    conversion,
    conversionReferences,
    intrinsicPath,
    intrinsicInvocationFacts,
    intrinsicInvocation: (
      node: InvocationNode,
      callablePath = intrinsicPath,
      mayObserve?: IntrinsicReadObserver,
    ) =>
      dispatches !== undefined &&
      callablePath === intrinsicPath &&
      mayObserve === undefined
        ? intrinsicInvocationFacts(node).invocation
        : resolveIntrinsicInvocation(node, callablePath, mayObserve),
    boundIntrinsic,
    boundExternalValuePath: (
      node: t.Node,
      externalPath: (node: t.Node) => readonly string[] | undefined,
    ) => {
      const bound = boundIntrinsic(node, undefined, externalPath);
      return bound?.path[0] === "electron"
        ? boundValuePath(bound.createdAt)
        : undefined;
    },
    staticString,
    isFreshObject,
    opaqueMutationPath,
    retainWrite: (node: t.Node, path: readonly (string | null)[]) => {
      const coverage = new SemanticPropertyPathCoverage();
      coverage.retain(path[0] === "opaque-intrinsic" ? ["intrinsic"] : path);
      writes.push({
        scope: opaqueMutationPath(node).join("."),
        offset: node.start ?? Infinity,
        coverage,
      });
    },
    invalidated: (binding: JavaScriptSemanticBindingState): boolean => {
      const cached = invalidatedBindings.get(binding.bindingId);
      if (cached !== undefined) return cached;
      const result = invalidatedOrigin(origins.get(binding.bindingId));
      invalidatedBindings.set(binding.bindingId, result);
      return result;
    },
    invalidatedCall: (node: t.Node): boolean => {
      const cached = invalidatedCalls.get(node);
      if (cached !== undefined) return cached;
      const result = invalidatedOrigin(calls.get(node));
      invalidatedCalls.set(node, result);
      return result;
    },
    aliasMayHaveChanged: (binding: JavaScriptSemanticBindingState): boolean => {
      if (!semanticDirectEvalRecorded(state)) return false;
      const cached = aliasChangedCache.get(binding.bindingId);
      if (cached !== undefined) return cached;
      origin(binding);
      let current: JavaScriptSemanticBindingState | undefined = binding;
      const seen = new Set<string>();
      let changed = false;
      while (current !== undefined) {
        if (seen.has(current.bindingId)) break;
        seen.add(current.bindingId);
        const next = aliasTargets.get(current.bindingId);
        if (next === undefined) break;
        if (opaqueCodeMayRebindBinding(next.targetBinding, state, next.node)) {
          changed = true;
          break;
        }
        current = next.targetBinding;
      }
      aliasChangedCache.set(binding.bindingId, changed);
      return changed;
    },
  };
};

const matchHelper = (
  node: t.Node,
  patterns: readonly ModuleHelperPattern[],
  state: JavaScriptSemanticAnalysisState,
) => {
  const implementation = helperImplementation(node, state);
  if (implementation === undefined) return undefined;
  for (const pattern of patterns) {
    const roles = canonicalRoles(implementation, pattern.body, state);
    if (roles !== undefined) return { pattern, roles, implementation };
  }
  return undefined;
};

const helperImplementation = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): t.Node | undefined => {
  if (!t.isLogicalExpression(node, { operator: "||" })) return node;
  const { left, right } = node;
  if (
    !t.isLogicalExpression(left, { operator: "&&" }) ||
    !t.isThisExpression(left.left) ||
    !t.isMemberExpression(left.right, { computed: false }) ||
    !t.isThisExpression(left.right.object) ||
    !t.isIdentifier(left.right.property) ||
    !TYPESCRIPT_HELPER_NAMES.has(left.right.property.name)
  )
    return undefined;
  for (const statement of state.program.body) {
    if (!onlyDefinesFunctions(statement)) return undefined;
    if ((statement.end ?? Infinity) > (node.start ?? -1)) return right;
  }
  return undefined;
};

const onlyDefinesFunctions = (node: t.Node): boolean =>
  t.isFunction(node) ||
  ((t.isVariableDeclaration(node) ||
    t.isVariableDeclarator(node) ||
    t.isIdentifier(node) ||
    t.isThisExpression(node) ||
    t.isMemberExpression(node, { computed: false }) ||
    t.isLogicalExpression(node) ||
    t.isConditionalExpression(node)) &&
    childNodes(node).every(onlyDefinesFunctions)) ||
  (t.isCallExpression(node) &&
    t.isFunctionExpression(node.callee) &&
    t.isBlockStatement(node.callee.body) &&
    node.callee.body.body.every(
      (statement) =>
        onlyDefinesFunctions(statement) ||
        (t.isReturnStatement(statement) && t.isFunction(statement.argument)),
    ) &&
    node.arguments.every(onlyDefinesFunctions));

const identityFunction = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (
    !t.isFunction(node) ||
    node.async ||
    node.generator ||
    runtimeFunctionParameters(node).length !== 1
  )
    return false;
  const parameter = runtimeFunctionParameters(node)[0];
  const result = t.isBlockStatement(node.body)
    ? node.body.body.length === 1 && t.isReturnStatement(node.body.body[0])
      ? node.body.body[0].argument
      : undefined
    : node.body;
  return (
    t.isIdentifier(parameter) &&
    t.isIdentifier(result) &&
    resolveSemanticBindingState(state, parameter, parameter.name) !==
      undefined &&
    resolveSemanticBindingState(state, parameter, parameter.name) ===
      resolveSemanticBindingState(state, result, result.name)
  );
};

const unprojectedInitializer = (
  binding: JavaScriptSemanticBindingState | undefined,
  state: JavaScriptSemanticAnalysisState,
): t.Node | undefined => {
  const initializer = semanticStableInitializer(binding, state);
  return initializer?.projection.length === 0 ? initializer.node : undefined;
};

const canonicalRoles = (
  actual: t.Node,
  pattern: t.Node,
  state: JavaScriptSemanticAnalysisState,
): ReadonlyMap<string, JavaScriptSemanticBindingState> | undefined => {
  const roles = new Map<string, JavaScriptSemanticBindingState>();
  const used = new Map<string, string>();
  const pending: { actual: t.Node; pattern: t.Node; parent: t.Node | null }[] =
    [{ actual, pattern, parent: null }];
  while (pending.length !== 0) {
    const pair = pending.pop();
    if (pair === undefined) return undefined;
    const { parent } = pair;
    const controlBody =
      (t.isIfStatement(parent) &&
        (parent.consequent === pair.pattern ||
          parent.alternate === pair.pattern)) ||
      (t.isForStatement(parent) && parent.body === pair.pattern);
    const node = controlBody ? controlBodyOperation(pair.actual) : pair.actual;
    const expected = controlBody
      ? controlBodyOperation(pair.pattern)
      : pair.pattern;
    if (node.type !== expected.type) return undefined;
    const literalKey =
      parent !== null &&
      ((t.isMemberExpression(parent) &&
        !parent.computed &&
        parent.property === expected) ||
        (t.isObjectProperty(parent) &&
          !parent.computed &&
          parent.key === expected));
    const global =
      t.isIdentifier(expected) &&
      !literalKey &&
      (expected.name === "Object" || expected.name === "undefined");
    if (global && !isUnshadowedGlobal(node, state, expected.name))
      return undefined;
    if (
      t.isIdentifier(expected) &&
      t.isIdentifier(node) &&
      !literalKey &&
      !global
    ) {
      const binding = resolveSemanticBindingState(state, node, node.name);
      if (
        binding === undefined ||
        (roles.has(expected.name) && roles.get(expected.name) !== binding) ||
        (used.has(binding.bindingId) &&
          used.get(binding.bindingId) !== expected.name)
      )
        return undefined;
      roles.set(expected.name, binding);
      used.set(binding.bindingId, expected.name);
    }
    const visitorKeys = javaScriptAstChildKeys(expected);
    for (const [key, field] of Object.entries(
      t.NODE_FIELDS[expected.type] ?? {},
    )) {
      if (
        visitorKeys.includes(key) ||
        (t.isIdentifier(expected) && key === "name" && !literalKey)
      )
        continue;
      const fallback: unknown = Reflect.get(field, "default");
      if (
        JSON.stringify(Reflect.get(node, key) ?? fallback) !==
        JSON.stringify(Reflect.get(expected, key) ?? fallback)
      )
        return undefined;
    }
    const children = childNodes(node),
      expectedChildren = childNodes(expected);
    if (children.length !== expectedChildren.length) return undefined;
    for (const [index, child] of children.entries()) {
      const expectedChild = expectedChildren[index];
      if (expectedChild !== undefined)
        pending.push({
          actual: child,
          pattern: expectedChild,
          parent: expected,
        });
    }
  }
  return roles;
};

const controlBodyOperation = (node: t.Node): t.Node => {
  while (
    t.isBlockStatement(node) &&
    node.directives.length === 0 &&
    node.body.length === 1
  ) {
    const statement = node.body[0];
    if (statement === undefined) break;
    node = statement;
  }
  return node;
};

const ambientWriteInterops = semanticConsumerMemo<{
  readonly generation: number;
  readonly interop: ReturnType<typeof createSemanticModuleInterop>;
}>();

export const semanticModuleInteropWithAmbientWrites = (
  state: JavaScriptSemanticAnalysisState,
): ReturnType<typeof createSemanticModuleInterop> => {
  const generation = semanticAmbientEffectGeneration(state);
  const prior = ambientWriteInterops.get(state);
  if (prior?.generation === generation) return prior.interop;
  const interop = createSemanticModuleInterop(state);
  for (const { site, path } of semanticAmbientIntrinsicWrites(state))
    interop.retainWrite(site, path);
  ambientWriteInterops.set(state, { generation, interop });
  return interop;
};

const moduleConversions =
  semanticConsumerMemo<ReturnType<typeof createSemanticModuleInterop>>();

const moduleConversionsFor = (
  state: JavaScriptSemanticAnalysisState,
): ReturnType<typeof createSemanticModuleInterop> => {
  let interop = moduleConversions.get(state);
  if (interop === undefined) {
    interop = createSemanticModuleInterop(state);
    moduleConversions.set(state, interop);
  }
  return interop;
};

export const clearSemanticModuleConversions = (
  state: JavaScriptSemanticAnalysisState,
): void => {
  moduleConversions.delete(state);
};

export const semanticConvertedBuiltinExport = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): ConvertedBuiltinExport | undefined =>
  moduleConversionsFor(state).builtinExport(node);

export const isSemanticModuleConversion = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => moduleConversionsFor(state).conversion(node) !== undefined;

export const semanticConvertedModuleReferences = (
  node: t.Node,
  path: JavaScriptSemanticPropertyPath,
  state: JavaScriptSemanticAnalysisState,
  awaitsResult: boolean,
) => moduleConversionsFor(state).conversionReferences(node, path, awaitsResult);
