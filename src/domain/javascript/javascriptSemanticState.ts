import type { JavaScriptSemanticPrecision } from "./javascriptSemanticPrecision.js";
import type { JavaScriptMemberMutationAllowance } from "./javascriptSemanticWorkAllowance.js";
import type { SemanticPropertyReadSource } from "./javascriptSemanticIterationSources.js";
import * as t from "@babel/types";
import {
  semanticStaticPropertyKey,
  staticJavaScriptTruthiness,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import type { SemanticIterationSource } from "./javascriptSemanticIterationFacts.js";

import type {
  JavaScriptSemanticPropertyPath,
  SemanticPropertyPathCoverage,
} from "./javascriptSemanticPropertyPaths.js";

import type {
  JavaScriptModuleOrigin,
  JavaScriptSemanticDefinition,
  JavaScriptSemanticModuleLink,
  JavaScriptSemanticCallable,
  JavaScriptSemanticScope,
  JavaScriptSemanticReference,
} from "./javascriptSemanticIr.js";
import type { JavaScriptModuleResolutionMode } from "./javascriptModuleResolutionMode.js";
import type {
  JavaScriptSemanticResourceLimit,
  JavaScriptSemanticValue,
} from "./javascriptSemanticValueTypes.js";

export interface JavaScriptSemanticInitializer {
  readonly node: t.Node;
  readonly projection: readonly (string | number | null)[];
  readonly patternTarget?: t.Identifier;
  readonly entryBody?: t.BlockStatement;
  readonly iterationSources?: readonly {
    readonly node: t.Node;
    readonly projection: JavaScriptSemanticPropertyPath;
  }[];
}

interface JavaScriptSemanticReferenceInitializer extends JavaScriptSemanticInitializer {
  readonly assignment?: true;
  readonly copyKind?: "object-rest" | "array-rest";
  readonly copyProjectionOffset?: number;
  readonly copyExcludedKeys?: readonly string[];
  readonly copyStartIndex?: number;
  readonly fallbackSources?: readonly JavaScriptSemanticInitializer[];
  readonly requiredSources?: readonly JavaScriptSemanticInitializer[];
}

export interface JavaScriptSemanticMemberEffect {
  readonly path: JavaScriptSemanticPropertyPath;
  readonly node: t.Node | undefined;
  readonly assignedSources?: readonly SemanticIterationSource[];
  readonly receiverInitializers?: readonly JavaScriptSemanticInitializer[];
  readonly receiverIdentity?: "definite" | "possible";
  readonly receiverAt?: t.Node;
  readonly receiverEscape?: true;
}

export type JavaScriptSemanticEffectTiming = "before" | "after" | "unknown";

export interface JavaScriptSemanticReferenceEffect {
  readonly kind: "binding-write" | "member-write" | "escape" | "ambient-write";
  readonly path?: JavaScriptSemanticPropertyPath;
  readonly timing: JavaScriptSemanticEffectTiming;
}

export interface JavaScriptSemanticReferenceEffectsAtSite {
  readonly bindingId: string | null;
  readonly resolution: JavaScriptSemanticReference["resolution"];
  readonly memberEffectsIndexed: boolean;
  readonly effects: readonly JavaScriptSemanticReferenceEffect[];
}

export interface JavaScriptSemanticReferenceEffectFilter {
  readonly includeMemberWrites?: boolean;
  readonly memberWritePathMatches?: (
    effectPath: JavaScriptSemanticPropertyPath,
  ) => boolean;
}

export interface JavaScriptSemanticRequiredModuleEffect extends JavaScriptSemanticMemberEffect {
  readonly kind: "write" | "escape";
  readonly loaderAuthority?: "candidate";
}

export interface JavaScriptSemanticBindingState {
  readonly hostOrigin?: "commonjs-wrapper";
  readonly bindingId: string;
  readonly scopeId: string;
  readonly name: string;
  kind: JavaScriptSemanticDefinition["kind"];
  declarationKinds: Set<"var" | "let" | "const" | "using" | "await using">;
  letDeclarator?: t.VariableDeclarator | null;
  mutable: boolean;
  readonly memberWrites: JavaScriptSemanticMemberEffect[];
  readonly escapedPaths: JavaScriptSemanticMemberEffect[];
  readonly definitions: JavaScriptSemanticDefinition[];
  readonly initializers: JavaScriptSemanticInitializer[];
  readonly referenceInitializers: JavaScriptSemanticReferenceInitializer[];
  readonly directOrigins: JavaScriptModuleOrigin[];
  runtimeImport: boolean;
  selfNameAssignment?: "always-throws" | "throws-in-strict-mode";
}

export interface JavaScriptSemanticScopeState {
  readonly scopeId: string;
  parentScopeId: string | null;
  readonly namespaceExportScopeId?: string;
  readonly kind: JavaScriptSemanticScope["kind"];
  readonly location: JavaScriptSemanticScope["location"];
  bindingsComplete: boolean;
  readonly bindings: Map<string, JavaScriptSemanticBindingState>;
  readonly dynamicWithStatement?: t.WithStatement;
  readonly implicitArguments?: true;
}

export interface JavaScriptOpaqueScopeEffects {
  mayReferenceGlobalCode: boolean;
  readonly evalCalls: t.CallExpression[];
  readonly sites: WeakSet<t.Node>;
  readonly sloppySites: WeakSet<t.Node>;
  readonly byScope: Map<string, t.CallExpression[]>;
  readonly children: Map<string, Set<string>>;
  readonly globalSites: (
    | t.CallExpression
    | t.OptionalCallExpression
    | t.NewExpression
    | t.TaggedTemplateExpression
  )[];
}

export const semanticPrototypeOwners = [
  "Object",
  "Array",
  "String",
  "Function",
  "Number",
  "Boolean",
  "RegExp",
  "BigInt",
] as const;
export type SemanticPrototypeOwner = (typeof semanticPrototypeOwners)[number];

export interface JavaScriptSemanticObservations {
  readonly valueResourceLimits: Set<JavaScriptSemanticResourceLimit>;
  readonly getterResourceLimits: Set<JavaScriptSemanticResourceLimit>;
  readonly returnedReferenceWidenings: Set<t.Node>;
}

export interface JavaScriptSemanticAnalysisState {
  readonly precision: JavaScriptSemanticPrecision;
  readonly memberMutationAllowance: JavaScriptMemberMutationAllowance;
  arrayIterationUnknown: boolean;
  memberMutationFactsComplete: boolean;
  readonly program: t.Program;
  readonly opaqueEffects: JavaScriptOpaqueScopeEffects;
  readonly staticImportResolutionMode: JavaScriptModuleResolutionMode;
  observations: JavaScriptSemanticObservations;
  readonly indexObservations: JavaScriptSemanticObservations;
  readonly ambientDeclarationFile: boolean;
  readonly parentsByNode: WeakMap<t.Node, t.Node>;
  readonly erasedSyntaxNodes: WeakSet<t.Node>;
  readonly scopes: JavaScriptSemanticScopeState[];
  readonly scopesById: Map<string, JavaScriptSemanticScopeState>;
  readonly namespaceExportScopes: Map<string, JavaScriptSemanticScopeState>;
  readonly scopeByNode: WeakMap<t.Node, JavaScriptSemanticScopeState>;
  readonly bindingsById: Map<string, JavaScriptSemanticBindingState>;
  readonly bindingWrites: Map<string, t.Node[]>;
  prototypeRequireMutationObserved: boolean | undefined;
  prototypeEnumerationMayAffect: boolean | undefined;
  readonly implicitPropertyReads: WeakMap<
    t.Node,
    readonly SemanticPropertyReadSource[]
  >;
  readonly prototypeMutationSites: {
    readonly owner: SemanticPrototypeOwner;
    readonly node: t.Node;
  }[];
  readonly requiredModuleEffects: Map<
    string,
    JavaScriptSemanticRequiredModuleEffect[]
  >;
  readonly callables: JavaScriptSemanticCallable[];
  readonly callableNodesById: Map<string, t.Node>;
  readonly moduleLinks: JavaScriptSemanticModuleLink[];
  readonly linkedRequireCalls: WeakSet<
    t.CallExpression | t.OptionalCallExpression
  >;
  readonly moduleLinkBindings: WeakMap<
    JavaScriptSemanticModuleLink,
    JavaScriptSemanticBindingState
  >;
  readonly defaultExportExpressions: WeakMap<
    JavaScriptSemanticModuleLink,
    t.Node
  >;
  readonly conditionallySkippedExpressions: WeakSet<t.Node>;
  readonly ambientBindingWrites: Map<string, t.Node[]>;
  readonly ambientWrites: SemanticPropertyPathCoverage;
  readonly retainedGlobalCallReceivers: WeakSet<t.Node>;
  readonly escapingThrows: t.ThrowStatement[];
  readonly escapingReferenceStores: WeakSet<t.MemberExpression>;
  readonly projectedPropertyReadSites: WeakSet<t.Node>;
  readonly ambientEscapes: SemanticPropertyPathCoverage;
  readonly ambientEscapeEffects: JavaScriptSemanticMemberEffect[];
  readonly ambientWriteEffects: JavaScriptSemanticMemberEffect[];
}

export const recordSemanticValueLimit = (
  state: JavaScriptSemanticAnalysisState,
  value: JavaScriptSemanticValue,
): void => {
  if (value.status === "unknown" && value.resourceLimit !== undefined)
    state.observations.valueResourceLimits.add(value.resourceLimit);
};

export interface JavaScriptBindingIndex {
  readonly sourceType: t.Program["sourceType"];
  readonly bindings: JavaScriptSemanticAnalysisState;
  indexAmbientWritesSteps(): Generator<void, void>;
  indexMemberMutationFactsSteps(): Generator<void, void>;
  bindingForReferenceAt(
    referenceNode: t.Node,
  ): JavaScriptSemanticBindingState | undefined;
  effectsForReferenceAt(
    site: t.Node,
    referenceNode: t.Node,
    propertyPath?: JavaScriptSemanticPropertyPath,
    filter?: JavaScriptSemanticReferenceEffectFilter,
  ): JavaScriptSemanticReferenceEffectsAtSite;
  effectsForReferenceWithinActivationAt(
    site: t.Node,
    referenceNode: t.Node,
    propertyPath?: JavaScriptSemanticPropertyPath,
  ): JavaScriptSemanticReferenceEffectsAtSite;
  mayObserve(
    read: t.Node,
    target: t.Node,
    path?: JavaScriptSemanticPropertyPath,
  ): boolean;
  referencesSteps(): Generator<void, readonly JavaScriptSemanticReference[]>;
}

/**
 * Return one unconditional source initializer for a declared lexical binding.
 * Repeated variable declarations without another initializer do not write it.
 * This establishes a stable source fact only; it does not prove immutability or
 * that the declaration has executed at a particular program point.
 */
export const semanticStableInitializer = (
  binding: JavaScriptSemanticBindingState | undefined,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticBindingState["initializers"][number] | undefined => {
  const [initializer] = binding?.initializers ?? [];
  const [definition] = binding?.definitions ?? [];
  return binding !== undefined &&
    ((definition?.kind === "variable" &&
      binding.definitions.every(({ kind }) => kind === "variable")) ||
      (binding.definitions.length === 1 &&
        (definition?.kind === "function" ||
          definition?.kind === "class" ||
          (definition?.kind === "import" && !binding.runtimeImport)))) &&
    binding.initializers.length === 1 &&
    initializer !== undefined &&
    !state.conditionallySkippedExpressions.has(initializer.node)
    ? initializer
    : undefined;
};

export const currentSemanticScope = (
  stack: readonly JavaScriptSemanticScopeState[],
): JavaScriptSemanticScopeState => {
  const scope = stack.at(-1);
  if (scope === undefined) throw new TypeError("Missing semantic scope");
  return scope;
};

export const semanticScopeId = (
  kind: JavaScriptSemanticScope["kind"],
  node: t.Node,
): string =>
  `scope:${kind}:${String(node.start ?? -1)}:${String(node.end ?? -1)}`;

export const semanticBindingId = (scopeId: string, name: string): string =>
  `${scopeId}:binding:${encodeURIComponent(name)}`;

export const resolveSemanticBindingState = (
  state: JavaScriptSemanticAnalysisState,
  node: t.Node,
  name: string,
): JavaScriptSemanticBindingState | undefined => {
  const lookup = semanticBindingLookupAt(state, node, name);
  return lookup.kind === "binding" ? lookup.binding : undefined;
};

export const identifierBindingId = (
  state: JavaScriptSemanticAnalysisState,
  identifier: t.Identifier,
): string | undefined =>
  resolveSemanticBindingState(state, identifier, identifier.name)?.bindingId;

export const semanticResolutionBlocked = (
  state: JavaScriptSemanticAnalysisState,
  node: t.Node,
  name: string,
): boolean => {
  const lookup = semanticBindingLookupAt(state, node, name);
  return lookup.kind !== "binding" && lookup.kind !== "ambient";
};

const semanticScopeForNode = (
  state: JavaScriptSemanticAnalysisState,
  node: t.Node,
): JavaScriptSemanticScopeState | undefined => {
  let candidate: t.Node | undefined = node;
  while (candidate !== undefined) {
    const scope = state.scopeByNode.get(candidate);
    if (scope !== undefined) {
      let descendant: t.Node | undefined = node;
      while (descendant !== undefined && descendant !== candidate) {
        state.scopeByNode.set(descendant, scope);
        descendant = state.parentsByNode.get(descendant);
      }
      return scope;
    }
    candidate = state.parentsByNode.get(candidate);
  }
  return undefined;
};

type SemanticBindingLookup =
  | {
      readonly kind: "binding" | "uncertain-binding";
      readonly binding: JavaScriptSemanticBindingState;
    }
  | {
      readonly kind:
        | "ambient"
        | "uncertain-ambient"
        | "captured"
        | "unknown"
        | "implicit-arguments";
    };

export const semanticBindingLookupFromScope = (
  scope: JavaScriptSemanticScopeState | undefined,
  name: string,
  state: JavaScriptSemanticAnalysisState,
): SemanticBindingLookup => {
  let uncertain = false;
  while (scope !== undefined) {
    const binding = scope.bindings.get(name);
    if (binding !== undefined)
      return { kind: uncertain ? "uncertain-binding" : "binding", binding };
    const namespaceBinding = semanticScopedBinding(scope, name, state);
    if (namespaceBinding !== undefined)
      return {
        kind: uncertain ? "uncertain-binding" : "binding",
        binding: namespaceBinding,
      };
    if (name === "arguments" && scope.implicitArguments === true)
      return { kind: "implicit-arguments" };
    if (!scope.bindingsComplete) {
      if (scope.dynamicWithStatement === undefined) return { kind: "unknown" };
      const lookup = semanticWithRequireLookup(
        state,
        scope.dynamicWithStatement,
        name,
      );
      if (lookup === "captures") return { kind: "captured" };
      if (lookup === "unknown") uncertain = true;
    }
    scope =
      scope.parentScopeId === null
        ? undefined
        : state.scopesById.get(scope.parentScopeId);
  }
  return { kind: uncertain ? "uncertain-ambient" : "ambient" };
};

export const semanticBindingLookupAt = (
  state: JavaScriptSemanticAnalysisState,
  node: t.Node,
  name: string,
): SemanticBindingLookup =>
  semanticBindingLookupFromScope(
    semanticScopeForNode(state, node),
    name,
    state,
  );

export const resolveSemanticBindingFromScope = (
  scope: JavaScriptSemanticScopeState,
  name: string,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticBindingState | undefined => {
  const lookup = semanticBindingLookupFromScope(scope, name, state);
  return lookup.kind === "binding" ? lookup.binding : undefined;
};

type SemanticWithRequireLookup = "captures" | "skips" | "unknown";
const semanticUnscopablesKey = Symbol("semantic-unscopables-key");

const semanticWithRequireLookup = (
  state: JavaScriptSemanticAnalysisState,
  statement: t.WithStatement,
  name: string,
): SemanticWithRequireLookup => {
  if (name !== "require") return "unknown";
  const object = unwrapJavaScriptExpression(statement.object).node;
  if (!t.isObjectExpression(object)) return "unknown";
  let ownRequire = false;
  let hasUnknownOwnProperties = false;
  let prototypeIsNull = false;
  let unknownPrototype = false;
  for (const property of object.properties) {
    if (t.isSpreadElement(property)) {
      hasUnknownOwnProperties = true;
      continue;
    }
    const key = semanticWithPropertyName(
      property.key,
      property.computed,
      state,
    );
    if (key === "require") ownRequire = true;
    else if (
      key === "__proto__" &&
      t.isObjectProperty(property) &&
      !property.computed &&
      !property.shorthand
    ) {
      const prototype = unwrapJavaScriptExpression(property.value).node;
      if (t.isNullLiteral(prototype)) prototypeIsNull = true;
      else unknownPrototype = true;
    } else if (key === null && property.computed) {
      hasUnknownOwnProperties = true;
    }
  }
  if (ownRequire) {
    const unscopablesValue = finalSemanticWithProperty(
      object,
      semanticUnscopablesKey,
      (key, computed) => semanticWithPropertyName(key, computed, state),
    );
    if (unscopablesValue === "unknown") return "unknown";
    if (unscopablesValue === undefined)
      return prototypeIsNull ||
        (!unknownPrototype && state.prototypeRequireMutationObserved === false)
        ? "captures"
        : "unknown";
    const unscopables = unwrapJavaScriptExpression(unscopablesValue).node;
    if (!t.isObjectExpression(unscopables))
      return isSemanticWithPrimitive(unscopables) ? "captures" : "unknown";
    const entry = finalSemanticWithProperty(unscopables, "require");
    if (entry === "unknown") return "unknown";
    if (entry === undefined) {
      const prototype = semanticWithPrototypeKind(unscopables);
      return prototype === "null" ||
        (prototype === "ordinary" &&
          state.prototypeRequireMutationObserved === false)
        ? "captures"
        : "unknown";
    }
    const truthiness = staticJavaScriptTruthiness(entry);
    return truthiness === true
      ? "skips"
      : truthiness === false
        ? "captures"
        : "unknown";
  }
  if (hasUnknownOwnProperties || unknownPrototype) return "unknown";
  if (prototypeIsNull) return "skips";
  return state.prototypeRequireMutationObserved === false ? "skips" : "unknown";
};

const semanticWithPropertyName = (
  key: t.Node,
  computed: boolean,
  state: JavaScriptSemanticAnalysisState,
): string | typeof semanticUnscopablesKey | null => {
  if (
    computed &&
    t.isMemberExpression(key) &&
    !key.computed &&
    t.isIdentifier(key.object, { name: "Symbol" }) &&
    semanticStaticPropertyKey(key.property, false) === "unscopables" &&
    semanticBindingLookupAt(state, key.object, "Symbol").kind === "ambient"
  )
    return semanticUnscopablesKey;
  return semanticStaticPropertyKey(key, computed);
};

const semanticWithPrototypeKind = (
  object: t.ObjectExpression,
): "null" | "ordinary" | "other" => {
  for (const property of object.properties) {
    if (
      t.isObjectProperty(property) &&
      !property.computed &&
      !property.shorthand &&
      semanticStaticPropertyKey(property.key, false) === "__proto__"
    )
      return t.isNullLiteral(unwrapJavaScriptExpression(property.value).node)
        ? "null"
        : "other";
  }
  return "ordinary";
};

const finalSemanticWithProperty = (
  object: t.ObjectExpression,
  sought: string | typeof semanticUnscopablesKey,
  keyOf: (
    key: t.Node,
    computed: boolean,
  ) =>
    | string
    | typeof semanticUnscopablesKey
    | null = semanticStaticPropertyKey,
): t.Node | undefined | "unknown" => {
  for (let index = object.properties.length - 1; index >= 0; index -= 1) {
    const property = object.properties[index];
    if (property === undefined || t.isSpreadElement(property)) return "unknown";
    const name = keyOf(property.key, property.computed);
    if (name === sought)
      return t.isObjectProperty(property) ? property.value : "unknown";
    if (name === null && property.computed) return "unknown";
  }
  return undefined;
};

const isSemanticWithPrimitive = (node: t.Node): boolean =>
  t.isNullLiteral(node) ||
  t.isBooleanLiteral(node) ||
  t.isStringLiteral(node) ||
  t.isNumericLiteral(node) ||
  t.isBigIntLiteral(node) ||
  (t.isUnaryExpression(node, { operator: "-" }) &&
    (t.isNumericLiteral(node.argument) || t.isBigIntLiteral(node.argument)));

const semanticScopedBinding = (
  scope: JavaScriptSemanticScopeState,
  name: string,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticBindingState | undefined => {
  const privateBinding = scope.bindings.get(name);
  if (privateBinding !== undefined) return privateBinding;
  let owner =
    scope.namespaceExportScopeId === undefined
      ? undefined
      : state.scopesById.get(scope.namespaceExportScopeId);
  while (owner !== undefined && !deferredNamespaceOwner(owner, scope, state)) {
    const exported = owner.bindings.get(name);
    if (exported !== undefined) return exported;
    if (!owner.bindingsComplete || owner.parentScopeId === null)
      return undefined;
    owner = state.scopesById.get(owner.parentScopeId);
  }
  return undefined;
};

const enclosingLexicalScopeIds = new WeakMap<
  JavaScriptSemanticScopeState,
  ReadonlySet<string>
>();

const lexicalAncestorScopeIds = (
  scope: JavaScriptSemanticScopeState,
  state: JavaScriptSemanticAnalysisState,
): ReadonlySet<string> => {
  const cached = enclosingLexicalScopeIds.get(scope);
  if (cached !== undefined) return cached;
  const ids = new Set<string>();
  let lexical =
    scope.parentScopeId === null
      ? undefined
      : state.scopesById.get(scope.parentScopeId);
  while (lexical !== undefined) {
    ids.add(lexical.scopeId);
    if (lexical.namespaceExportScopeId !== undefined)
      ids.add(lexical.namespaceExportScopeId);
    lexical =
      lexical.parentScopeId === null
        ? undefined
        : state.scopesById.get(lexical.parentScopeId);
  }
  enclosingLexicalScopeIds.set(scope, ids);
  return ids;
};

const deferredNamespaceOwner = (
  owner: JavaScriptSemanticScopeState,
  scope: JavaScriptSemanticScopeState,
  state: JavaScriptSemanticAnalysisState,
): boolean => lexicalAncestorScopeIds(scope, state).has(owner.scopeId);

export const semanticVariableScope = (
  scope: JavaScriptSemanticScopeState,
  parent: t.Node | null,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticScopeState => {
  if (!(parent !== null && t.isVariableDeclaration(parent, { kind: "var" })))
    return scope;
  let candidate = scope;
  while (candidate.kind === "block" || candidate.kind === "catch") {
    const outer =
      candidate.parentScopeId === null
        ? undefined
        : state.scopesById.get(candidate.parentScopeId);
    if (outer === undefined) break;
    candidate = outer;
  }
  return candidate;
};
