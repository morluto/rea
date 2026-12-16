import { appendToMapList } from "../appendToMapList.js";
import * as t from "@babel/types";
import { Budget } from "../budget.js";
import {
  staticObjectPropertyReader,
  readExactJavaScriptLiteral,
  isObjectPrototypeSetter,
  objectDataPropertyValue,
  semanticStaticPropertyKey,
  semanticWriteSiteTarget,
  semanticWriteTargets,
  runtimeFunctionParameters,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { createSemanticExpressionShapeResolver } from "./javascriptSemanticExpressionShapes.js";
import { semanticRequireOriginCandidate } from "./javascriptSemanticRequireOrigin.js";
import { javaScriptRuntimeContext } from "./javascriptSourceParser.js";
import { createGlobalReferenceReader } from "./javascriptSemanticAmbientWrites.js";
import { semanticCallableResultExpressions } from "./javascriptSemanticCallableResults.js";
import { javascriptBootstrapAt } from "./javascriptBootstrap.js";
import { semanticWebpackExportGetterLoaders } from "./javascriptBundledRequireOrigin.js";
import { ELECTRON_MODULE } from "./javascriptElectronMemberWrites.js";
import {
  indexJavaScriptElectronIdentitySteps,
  indexSemanticMemberMutationFactsSteps,
  semanticReferenceChangedSinceDeclaration,
  type JavaScriptElectronIdentity,
} from "./javascriptSemanticAnalysis.js";
import { semanticArrayIndex } from "./javascriptSemanticPropertyPaths.js";
import {
  semanticBindingAtRead,
  semanticDefiniteEffectPrecedesReference,
  semanticReadPrecedesEffectWithinActivation,
} from "./javascriptSemanticMutationInitializers.js";
import {
  ambientBindingHasWrites,
  ambientPathMayHaveChanged,
  ambientPathOrMemberMayHaveChanged,
  bindingHasEscapesOutside,
  bindingHasMemberWrites,
} from "./javascriptSemanticEffectLog.js";
import { symbolicLogicalRight } from "./javascriptSymbolicControlFlow.js";
import { typeScriptEnumInitializer } from "./javascriptTypeScriptEnums.js";
import {
  moduleFactory,
  modulePropertyName,
} from "./javascriptStaticAnalysisHelpers.js";
import { isUnmodifiedImportMetaUrl } from "./javascriptSemanticGlobalReference.js";
import {
  completeSemanticSteps,
  traverseJavaScriptAst,
} from "./javascriptSemanticTraversal.js";
import {
  resolveSemanticBindingState,
  semanticPrototypeOwners,
  semanticResolutionBlocked,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
  type SemanticPrototypeOwner,
} from "./javascriptSemanticState.js";
import {
  symbolicCondition,
  symbolicHasUnknownCount,
  symbolicUnion,
  symbolicUnknown,
  symbolicUnknownCount,
  symbolicVariants,
  symbolicTruth,
  type SymbolicCondition,
  type SymbolicMetadata,
  type SymbolicValue,
  type SymbolicEnvironment,
  type SymbolicFunction,
} from "./javascriptSymbolicValues.js";
import { appendAll } from "../appendAll.js";

interface PropertyWrite {
  readonly path: readonly string[];
  readonly value: t.Node;
  readonly site: t.Node;
  /** A Webpack export getter, which keeps the key's first definition. */
  readonly getter?: true;
  readonly exportReceiver?: "module" | "exports";
  readonly exportValueReceiver?: "module" | "exports";
  readonly receiverUncertain?: true;
  readonly enumeration:
    | { readonly kind: "set" | "conditional-set" | "delete" | "unknown" }
    | {
        readonly kind: "define";
        readonly enumerable: boolean | "preserve" | "unknown";
        readonly preservesValue?: true;
      };
}
interface SymbolicReturnFlow extends SymbolicMetadata {
  readonly values: readonly SymbolicValue[];
  readonly fallsThrough: boolean;
}
interface SymbolicPropertyRead {
  readonly node: t.Node;
  readonly environment: SymbolicEnvironment;
}
interface SymbolicReadBoundary {
  readonly node: t.Node;
  readonly edge: "start" | "end";
}
type SymbolicNamespace = Extract<SymbolicValue, { kind: "namespace" }>;
type LoaderFreeArgument = boolean | t.Expression;

const emptyEnvironment: SymbolicEnvironment = { values: new Map() };

const containsOwnedReturn = (root: t.Node): boolean => {
  let found = false;
  traverseJavaScriptAst(root, {
    skip: (node) => found || t.isFunction(node) || t.isClass(node),
    enter: (node) => {
      if (t.isReturnStatement(node)) found = true;
    },
  });
  return found;
};

/** The expression a Webpack export getter returns: `() => value` or `function () { return value; }`. */
const exportGetterValue = (
  property: t.ObjectMethod | t.ObjectProperty,
): t.Node | undefined => {
  const getter = t.isObjectProperty(property)
    ? unwrapJavaScriptExpression(property.value).node
    : undefined;
  if (
    !(t.isArrowFunctionExpression(getter) || t.isFunctionExpression(getter)) ||
    getter.async ||
    getter.generator ||
    getter.params.length !== 0
  )
    return undefined;
  if (!t.isBlockStatement(getter.body)) return getter.body;
  const [statement] = getter.body.body;
  return getter.body.body.length === 1 && t.isReturnStatement(statement)
    ? (statement.argument ?? undefined)
    : undefined;
};

const LOADER_FREE_AMBIENT_VALUES: ReadonlySet<string> = new Set([
  "Boolean",
  "String",
  "clearTimeout",
  "queueMicrotask",
  "setTimeout",
  "undefined",
]);

const literalPrototypeOwner = (
  node: t.Node,
): SemanticPrototypeOwner | undefined => {
  if (t.isObjectExpression(node)) return "Object";
  if (t.isArrayExpression(node)) return "Array";
  if (t.isStringLiteral(node) || t.isTemplateLiteral(node)) return "String";
  if (t.isFunction(node) || t.isClass(node)) return "Function";
  if (t.isNumericLiteral(node)) return "Number";
  if (t.isBooleanLiteral(node)) return "Boolean";
  if (t.isRegExpLiteral(node)) return "RegExp";
  if (t.isBigIntLiteral(node)) return "BigInt";
  return undefined;
};

const isImportMeta = (node: t.Node): node is t.MetaProperty =>
  t.isMetaProperty(node) &&
  node.meta.name === "import" &&
  node.property.name === "meta";

const isFreshConstruction = (node: t.Node): boolean => {
  if (!t.isNewExpression(node)) return false;
  const constructor = unwrapJavaScriptExpression(node.callee).node;
  if (
    !t.isClass(constructor) ||
    constructor.superClass !== null ||
    constructor.decorators?.length
  )
    return false;
  const method = constructor.body.body.find(
    (member): member is t.ClassMethod =>
      t.isClassMethod(member) && member.kind === "constructor",
  );
  return (
    method === undefined ||
    semanticCallableResultExpressions(method).every(
      ({ node: result }) => result === null,
    )
  );
};

const isFreshObject = (node: t.Node): boolean =>
  t.isObjectExpression(node) ||
  t.isArrayExpression(node) ||
  t.isFunction(node) ||
  (t.isClass(node) && !node.decorators?.length) ||
  t.isRegExpLiteral(node) ||
  isFreshConstruction(node);

/**
 * Elements a read of a rest parameter's array observes after its writes.
 * Writes are not ordered against reads, so a written index is unknown. A
 * written length or an index past the known elements leaves the count
 * unknown from that point, which one unknown-count element stands for.
 * Only `extending` members can add an element: `delete` past the end
 * neither creates one nor changes the length.
 */
const writtenArrayElements = (
  elements: readonly SymbolicValue[],
  members: ReadonlySet<string>,
  extending: ReadonlySet<string>,
): readonly SymbolicValue[] => {
  if (members.has("length"))
    return [symbolicUnknownCount("overwritten array length")];
  const open = symbolicHasUnknownCount(elements.at(-1));
  const known = open ? elements.length - 1 : elements.length;
  const written = [...elements];
  let grows = false;
  for (const member of members) {
    const index = semanticArrayIndex(member);
    if (index === null) continue;
    if (index < known)
      written[index] = symbolicUnknown("overwritten object members");
    else if (extending.has(member)) grows = true;
  }
  if (grows && !open)
    written.push(symbolicUnknownCount("overwritten array length"));
  return written;
};

/**
 * The value at one position of an argument list or array. A position holds
 * exactly one value, so an unknown-count element selected there is a plain
 * unknown and cannot extend a later argument list.
 */
const selectedElement = (
  values: readonly SymbolicValue[],
  index: number,
): SymbolicValue | undefined => {
  const value = values[index];
  return value?.kind === "unknown" && value.unknownCount === true
    ? symbolicUnknown(value.reason)
    : value;
};

/** Demand-driven substitutions for local bindings, closures and literal module tables. */
export class JavaScriptSymbolicBindings {
  readonly #writes = new Map<string, PropertyWrite[]>();
  readonly #aliasMemberWrites = new Map<ReadonlySet<string>, PropertyWrite[]>();
  /** Each binding's written top-level members; null when a write replaces it. */
  readonly #writtenMembers = new Map<string, ReadonlySet<string> | null>();
  /** Each binding's written members that a write other than `delete` reaches. */
  readonly #extendingMembers = new Map<string, ReadonlySet<string>>();
  /** Each bound value as read through a binding that writes its members. */
  readonly #writtenViews = new WeakMap<
    SymbolicValue,
    Map<string, SymbolicValue>
  >();
  readonly #enumerationViews = new WeakMap<
    SymbolicValue,
    WeakMap<SymbolicEnvironment, WeakMap<t.Node, SymbolicValue>>
  >();
  readonly #environments = new WeakMap<t.Node, SymbolicEnvironment>();
  #cache = new WeakMap<SymbolicEnvironment, WeakMap<t.Node, SymbolicValue>>();
  readonly #active = new Set<t.Node>();
  readonly #activeFunctions = new Set<t.Function>();
  readonly #exportAliases = new Map<string, string>();
  readonly #moduleBindings = new Set<string>();
  readonly #completedModules = new WeakMap<
    SymbolicEnvironment,
    SymbolicValue
  >();
  readonly #completionGroups = new WeakMap<
    SymbolicValue,
    {
      readonly members: ReadonlySet<SymbolicValue>;
      readonly common: SymbolicNamespace;
    }
  >();
  readonly #propertyActive = new WeakMap<object, Set<string>>();
  readonly #literalPropertyIndex = new WeakMap<
    t.ObjectExpression,
    ReadonlyMap<string, t.ObjectMethod | t.ObjectProperty> | null
  >();
  readonly #mutated = new Set<string>();
  readonly #typeScriptEnums = new Map<
    string,
    NonNullable<ReturnType<typeof typeScriptEnumInitializer>>
  >();
  readonly #mutatedAliasGroups = new Set<ReadonlySet<string>>();
  readonly #electronIdentity: JavaScriptElectronIdentity;
  readonly #indexMemberMutationFacts: (() => boolean | void) | undefined;
  readonly #namespaceOwners = new Map<string, t.Function>();
  readonly #moduleFactories = new WeakSet<t.Function>();
  readonly #unsafeExports = new Set<string>();
  /** Loader bindings whose `d` is a proven Webpack export-getter helper. */
  readonly #exportGetterLoaders = new Set<string>();
  readonly #aliasesByBinding = new Map<string, string[]>();
  readonly #aliasSourcesByBinding = new Map<string, string[]>();
  readonly #bindingAliasGroups = new Map<string, ReadonlySet<string>>();
  readonly #prototypeMutationOwners: ReadonlySet<SemanticPrototypeOwner>;
  readonly #loaderFreeBindings = new Map<string, boolean>();
  readonly #loaderFreeBindingsInProgress = new Set<string>();
  #loaderFreeFunctionCalls = new WeakMap<t.Function, Map<string, boolean>>();
  #loaderProofDepth = 0;
  #memberMutationFactsReady: boolean;
  readonly #bootstrapTables: Array<{
    readonly tableAliases: ReadonlySet<string>;
    readonly modules: Map<string, SymbolicValue>;
  }> = [];
  readonly #wrapperVisits: Budget;
  #depth = 0;
  readonly resourceLimits = new Set<"wrapper_visits" | "wrapper_depth">();

  get truncated(): boolean {
    return this.resourceLimits.size > 0;
  }
  unresolved = false;
  /** An evaluated require named an Electron module. */
  reachedElectron = false;
  /** An evaluated require left its module name unresolved. */
  unresolvedRequire = false;
  /** A read gave up before an initializer that may supply a module loader. */
  unresolvedLoader = false;
  /** A loader-free proof needs the yielding member-mutation index. */
  memberMutationFactsRequired = false;

  constructor(
    readonly state: JavaScriptSemanticAnalysisState,
    program: t.Program,
    electronIdentity = completeSemanticSteps(
      indexJavaScriptElectronIdentitySteps(program, state),
    ),
    indexMemberMutationFacts?: () => boolean | void,
  ) {
    this.#wrapperVisits = new Budget(state.precision.wrapper_visits);
    this.#electronIdentity = electronIdentity;
    this.#indexMemberMutationFacts = indexMemberMutationFacts;
    this.#memberMutationFactsReady =
      state.memberMutationFactsComplete ||
      indexMemberMutationFacts === undefined;
    this.#prototypeMutationOwners = new Set(
      state.prototypeMutationSites.map(({ owner }) => owner),
    );
    const shapes = createSemanticExpressionShapeResolver(state);
    const defineProperty = createGlobalReferenceReader(state, [
      "Object",
      "defineProperty",
    ]);
    this.#indexBindingAliases();
    this.#indexTypeScriptEnums();
    traverseJavaScriptAst(program, {
      enter: (node) => {
        if (t.isCallExpression(node)) this.#indexBootstrap(node);
      },
    });
    traverseJavaScriptAst(program, {
      enter: (node) => {
        const target = semanticWriteSiteTarget(node);
        if (target !== null) this.#indexWriteSite(target, node);
        if (t.isCallExpression(node) && t.isMemberExpression(node.callee)) {
          if (this.#indexExportGetters(node, node.callee)) return;
          const intrinsic = defineProperty(node.callee);
          if (intrinsic.status === "unrelated") return;
          const [target, key, descriptor] = node.arguments;
          if (
            target !== undefined &&
            key !== undefined &&
            descriptor !== undefined
          ) {
            const property = semanticStaticPropertyKey(key, true);
            if (intrinsic.status !== "unmodified") {
              const replacement =
                intrinsic.status === "replacement"
                  ? unwrapJavaScriptExpression(intrinsic.value).node
                  : undefined;
              const unchanged =
                (t.isFunctionExpression(replacement) ||
                  t.isArrowFunctionExpression(replacement)) &&
                (t.isBlockStatement(replacement.body)
                  ? replacement.body.body.length === 0
                  : readExactJavaScriptLiteral(replacement.body).found) &&
                runtimeFunctionParameters(replacement).every(
                  (parameter) =>
                    t.isIdentifier(parameter) ||
                    (t.isRestElement(parameter) &&
                      t.isIdentifier(parameter.argument)),
                );
              if (!unchanged) {
                this.#indexWrite(target, node, node, { member: property });
              }
              return;
            }
            if (property === null) {
              this.#indexWrite(target, node, node, { member: null });
              return;
            }
            const properties = staticObjectPropertyReader(
              unwrapJavaScriptExpression(descriptor).node,
              shapes.isNullish,
            );
            const value = properties("value");
            const hasAccessor =
              properties("get").status !== "missing" ||
              properties("set").status !== "missing";
            const enumerable = properties("enumerable");
            const literal =
              enumerable.status === "explicit"
                ? readExactJavaScriptLiteral(enumerable.value)
                : undefined;
            this.#indexWrite(
              target,
              value.status === "explicit" && !hasAccessor ? value.value : node,
              node,
              {
                member: property,
                enumeration: {
                  kind: "define",
                  ...(value.status === "missing" && !hasAccessor
                    ? { preservesValue: true as const }
                    : {}),
                  enumerable: hasAccessor
                    ? "unknown"
                    : enumerable.status === "missing"
                      ? "preserve"
                      : literal?.found === true
                        ? Boolean(literal.value)
                        : "unknown",
                },
              },
            );
          }
        }
      },
    });
    for (const writes of this.#writes.values())
      writes.sort(
        (left, right) =>
          (left.site.end ?? Infinity) - (right.site.end ?? Infinity) ||
          (right.site.start ?? 0) - (left.site.start ?? 0),
      );
    for (const table of this.#bootstrapTables)
      this.#invalidateBootstrapTable(table.tableAliases, table.modules);
  }

  /** Whether a function is a recognized bundle module factory, which runs once per module load. */
  isModuleFactory(node: t.Node): boolean {
    return t.isFunction(node) && this.#moduleFactories.has(node);
  }

  /**
   * Complete the shared member-effect facts that compiled enum reads consult.
   * Without them such a read stays unknown, so callers run this before reading.
   */
  *prepareSteps(): Generator<void, void> {
    if (this.#typeScriptEnums.size === 0) return;
    yield* indexSemanticMemberMutationFactsSteps(this.state);
    this.#memberMutationFactsReady = this.state.memberMutationFactsComplete;
  }

  environmentAt(node: t.Node): SymbolicEnvironment {
    let current: t.Node | undefined = node;
    while (current) {
      const found = this.#environments.get(current);
      if (found) return found;
      current = this.state.parentsByNode.get(current);
    }
    return emptyEnvironment;
  }

  /** Shared admission; cache hits keep their existing depth-free fast path. */
  #admitEvaluation(): boolean {
    if (!this.#spendWrapperVisits(1)) return false;
    if (this.#depth >= this.state.precision.wrapper_depth) {
      this.resourceLimits.add("wrapper_depth");
      return false;
    }
    return true;
  }

  /** Spend `cost` wrapper visits; past the allowance, spend the rest and record the limit. */
  #spendWrapperVisits(cost: number): boolean {
    if (this.#wrapperVisits.tryCharge(cost)) return true;
    this.#wrapperVisits.tryCharge(this.#wrapperVisits.remaining);
    this.resourceLimits.add("wrapper_visits");
    return false;
  }

  evaluate(
    input: t.Node | null | undefined,
    environment?: SymbolicEnvironment,
  ): SymbolicValue {
    if (!input) return { kind: "literal", value: undefined };
    if (!this.#admitEvaluation())
      return symbolicUnknown("symbolic resource limit");
    const node = unwrapJavaScriptExpression(input).node;
    const env = environment ?? this.environmentAt(node);
    const cache = this.#cache.get(env) ?? new WeakMap<t.Node, SymbolicValue>();
    this.#cache.set(env, cache);
    const cached = cache.get(node);
    if (cached) return cached;
    if (this.#active.has(node)) return symbolicUnknown("cyclic binding");
    this.#active.add(node);
    this.#depth += 1;
    try {
      const value = this.#evaluate(node, env);
      cache.set(node, value);
      return value;
    } finally {
      this.#active.delete(node);
      this.#depth -= 1;
    }
  }

  #withConditions(
    value: SymbolicValue,
    source: SymbolicMetadata,
  ): SymbolicValue {
    const conditions = source.conditions ?? [];
    if (conditions.length === 0 && !source.conditionUnresolved) return value;
    const variants = symbolicVariants(value);
    // Charge the representation expansion before allocating copies. A long
    // sequence of early exits otherwise builds unbounded predicate prefixes.
    for (const variant of variants) {
      const cost =
        1 +
        (conditions.length
          ? conditions.length + (variant.conditions?.length ?? 0)
          : 0);
      if (!this.#spendWrapperVisits(cost))
        return symbolicUnknown("symbolic condition resource limit");
    }
    return symbolicUnion(
      variants.map((variant) => ({
        ...variant,
        ...(conditions.length
          ? { conditions: [...(variant.conditions ?? []), ...conditions] }
          : {}),
        ...(source.conditionUnresolved
          ? { conditionUnresolved: true as const }
          : {}),
      })),
    );
  }

  property(
    value: SymbolicValue,
    key: string,
    read?: SymbolicPropertyRead,
  ): SymbolicValue {
    if (!this.#admitEvaluation())
      return symbolicUnknown("symbolic resource limit");
    this.#depth += 1;
    try {
      let result: SymbolicValue;
      if (value.kind === "union")
        result = symbolicUnion([
          ...this.#commonProperty(value.values, key, read),
          ...value.values.map((variant) => this.property(variant, key, read)),
        ]);
      else result = this.#property(value, key, read);
      return this.#withConditions(result, value);
    } finally {
      this.#depth -= 1;
    }
  }

  #commonProperty(
    values: readonly SymbolicValue[],
    key: string,
    read?: SymbolicPropertyRead,
  ): readonly SymbolicValue[] {
    const first = values[0];
    const group =
      first === undefined ? undefined : this.#completionGroups.get(first);
    if (group === undefined || group.members.size !== values.length) return [];
    if (!this.#spendWrapperVisits(values.length)) return [];
    // Only the complete, original partition proves an unconditional fact.
    // Added predicates or a subset of exits cannot borrow this proof.
    if (!values.every((value) => group.members.has(value))) return [];
    const common = this.property(group.common, key, read);
    return common.kind === "unknown" ? [] : [common];
  }

  #property(
    value: SymbolicValue,
    key: string,
    read?: SymbolicPropertyRead,
  ): SymbolicValue {
    const active = this.#propertyActive.get(value) ?? new Set<string>();
    if (active.has(key)) return symbolicUnknown("cyclic property");
    active.add(key);
    this.#propertyActive.set(value, active);
    try {
      return this.#propertyValue(value, key, read);
    } finally {
      active.delete(key);
    }
  }

  #propertyValue(
    value: SymbolicValue,
    key: string,
    read?: SymbolicPropertyRead,
  ): SymbolicValue {
    if (value.overwrittenMembers?.has(key))
      return symbolicUnknown("overwritten object members");
    if (value.kind === "external") {
      const path = [...value.path, key];
      if (
        ELECTRON_MODULE.test(path[0] ?? "") &&
        !this.#electronIdentity.intactExport(path)
      ) {
        return symbolicUnknown("overwritten Electron API member");
      }
      return {
        kind: "external",
        path,
        ...(value.loaderAuthority === "candidate"
          ? { loaderAuthority: "candidate" as const }
          : {}),
      };
    }
    if (value.kind === "record") {
      const property = value.values.get(key);
      if (
        key === "exports" &&
        property?.kind === "namespace" &&
        this.#namespaceOwners.has(property.bindingId)
      ) {
        // Preserve namespace identity for members, not a known runtime value.
        return { ...property, runtimeValueUnknown: true };
      }
      return property ?? symbolicUnknown("missing property");
    }
    if (value.kind === "namespace") {
      if (
        this.#bindingMutated(value.bindingId) ||
        this.#unsafeExports.has(`${value.bindingId}:${key}`)
      )
        return symbolicUnknown("ambiguous export writes");
      const available = this.#namespaceWrites(value, read, key);
      if (available === undefined) {
        this.unresolved = true;
        return symbolicUnknown("module export read boundary is unavailable");
      }
      const write = available.findLast(
        (write) =>
          write.path.length === 0 ||
          (write.path.length === 1 && write.path[0] === key),
      );
      if (write?.receiverUncertain)
        return symbolicUnknown("uncertain export receiver");
      if (write?.path.length === 0)
        return this.property(
          this.evaluate(write.value, value.environment),
          key,
          read,
        );
      // The helper also skips a key that a replacement object already owns,
      // so a getter after `module.exports = {...}` needs that object's keys.
      // A reconnect such as `module.exports = exports` restores the original
      // object, whose own keys are the keyed writes checked below.
      if (write?.getter) {
        const replacement = available
          .slice(0, available.indexOf(write))
          .findLast((other) => other.path.length === 0);
        const object =
          replacement === undefined
            ? undefined
            : this.evaluate(replacement.value, value.environment);
        const reconnect =
          object?.kind === "namespace" && object.bindingId === value.bindingId;
        if (
          object !== undefined &&
          !reconnect &&
          (this.unknownMembers(object) > 0 ||
            this.members(object).includes(key))
        )
          return symbolicUnknown("export getter skipped by an owned key");
        // A local alias such as `const out = exports` keeps its writes under
        // its own binding, but `out.handle = ...` also owns the getter's key.
        // A write before the replacement object existed reached an earlier
        // object, so the object literal's own site bounds the writes. A
        // reused object, such as `const saved = {...}` assigned twice, may
        // already hold a key an alias wrote, and any other value keeps them all.
        if (
          this.#exportAliasOwnsKey(
            value.bindingId,
            key,
            object?.kind === "object" ? object.node : undefined,
          )
        )
          return symbolicUnknown("export getter skipped by an owned key");
      }
      // A getter keeps the key's first definition: an earlier write makes
      // the helper skip the key, and a later one fails against the accessor.
      if (
        write !== undefined &&
        available.some(
          (other) =>
            other !== write &&
            other.path.length === 1 &&
            other.path[0] === key &&
            (write.getter || other.getter),
        )
      )
        return symbolicUnknown("ambiguous export writes");
      return write
        ? this.evaluate(write.value, value.environment)
        : symbolicUnknown("unresolved module export");
    }
    if (value.kind === "object") {
      const index = this.#literalProperties(value.node);
      if (index !== null) {
        const property = index.get(key);
        if (property !== undefined)
          return this.#objectPropertyValue(property, value.environment);
        if (key === "__proto__") {
          for (let i = value.node.properties.length - 1; i >= 0; i -= 1) {
            const candidate = value.node.properties[i]!;
            if (
              !t.isSpreadElement(candidate) &&
              isObjectPrototypeSetter(candidate)
            )
              return this.#objectPropertyValue(candidate, value.environment);
          }
        }
        return symbolicUnknown("missing property");
      }
      for (let i = value.node.properties.length - 1; i >= 0; i -= 1) {
        const p = value.node.properties[i]!;
        if (t.isSpreadElement(p)) {
          const spread = this.evaluate(p.argument, value.environment);
          const found = this.property(spread, key, {
            node: p.argument,
            environment: value.environment,
          });
          if (found.kind !== "unknown") return found;
          if (
            this.unknownMembers(spread) > 0 ||
            this.members(spread).includes(key)
          )
            return found;
        } else if (semanticStaticPropertyKey(p.key, p.computed) === key) {
          return this.#objectPropertyValue(p, value.environment);
        } else if (semanticStaticPropertyKey(p.key, p.computed) === null)
          return symbolicUnknown("dynamic property overwrite");
      }
    }
    if (value.kind === "array") {
      const index = semanticArrayIndex(key);
      if (index !== null)
        return (
          selectedElement(value.values, index) ??
          symbolicUnknown("missing argument")
        );
    }
    if (value.kind === "iterator" || value.kind === "promise") {
      this.unresolved = true;
      return symbolicUnknown(`${value.kind} members are not modeled`);
    }
    return symbolicUnknown("unresolved property");
  }

  /**
   * An object literal's own static properties, keeping the last property of a
   * repeated key; null when a spread or dynamic key can add any key.
   */
  #literalProperties(
    node: t.ObjectExpression,
  ): ReadonlyMap<string, t.ObjectMethod | t.ObjectProperty> | null {
    let index = this.#literalPropertyIndex.get(node);
    if (index === undefined) {
      const properties = new Map<string, t.ObjectMethod | t.ObjectProperty>();
      index = properties;
      for (const property of node.properties) {
        const name = t.isSpreadElement(property)
          ? null
          : semanticStaticPropertyKey(property.key, property.computed);
        if (name === null || t.isSpreadElement(property)) {
          index = null;
          break;
        }
        if (isObjectPrototypeSetter(property, name)) continue;
        properties.set(name, property);
      }
      this.#literalPropertyIndex.set(node, index);
    }
    return index;
  }

  #objectPropertyValue(
    property: t.ObjectMethod | t.ObjectProperty,
    environment: SymbolicEnvironment,
  ): SymbolicValue {
    const value = objectDataPropertyValue(property);
    return value === undefined
      ? symbolicUnknown("accessor property")
      : this.evaluate(value, environment);
  }

  members(
    value: SymbolicValue,
    active = new Set<SymbolicValue>(),
  ): readonly string[] {
    const members = this.#representedMembers(value, active);
    return value.memberEnumeration === undefined
      ? members
      : [
          ...new Set([
            ...members.filter((key) => {
              const presence = value.memberEnumeration?.get(key);
              return presence === undefined || presence === "present";
            }),
            ...[...value.memberEnumeration].flatMap(([key, presence]) =>
              presence === "present" ? [key] : [],
            ),
          ]),
        ];
  }

  #representedMembers(
    value: SymbolicValue,
    active: Set<SymbolicValue>,
  ): readonly string[] {
    if (active.has(value)) return [];
    if (!this.#admitEvaluation()) return [];
    active.add(value);
    this.#depth += 1;
    try {
      if (value.kind === "union")
        return [
          ...new Set(value.values.flatMap((v) => this.members(v, active))),
        ];
      if (value.kind === "record") return [...value.values.keys()];
      if (value.kind === "array")
        return value.values.flatMap((element, index) =>
          symbolicHasUnknownCount(element) ? [] : [String(index)],
        );
      if (value.kind === "namespace") {
        const available = this.#namespaceWrites(value);
        if (available === undefined) return [];
        const replacementIndex = available.findLastIndex(
          (write) => write.path.length === 0,
        );
        const replacement = available[replacementIndex];
        return [
          ...new Set([
            ...(replacement === undefined
              ? []
              : this.members(
                  this.evaluate(replacement.value, value.environment),
                  active,
                )),
            ...available
              .slice(replacementIndex + 1)
              .flatMap((write) => (write.path.length === 1 ? write.path : [])),
          ]),
        ];
      }
      if (value.kind !== "object") return [];
      return [
        ...new Set(
          value.node.properties.flatMap((p) =>
            t.isSpreadElement(p)
              ? this.members(
                  this.evaluate(p.argument, value.environment),
                  active,
                )
              : [semanticStaticPropertyKey(p.key, p.computed)].filter(
                  (k): k is string =>
                    k !== null && !isObjectPrototypeSetter(p, k),
                ),
          ),
        ),
      ];
    } finally {
      this.#depth -= 1;
    }
  }

  unknownMembers(
    value: SymbolicValue,
    active = new Set<SymbolicValue>(),
  ): number {
    return (
      (value.memberEnumerationUnknownCount ??
        this.#representedUnknownMembers(value, active)) +
      [...(value.memberEnumeration?.values() ?? [])].filter(
        (presence) => presence === "unknown",
      ).length
    );
  }

  #representedUnknownMembers(
    value: SymbolicValue,
    active: Set<SymbolicValue>,
  ): number {
    if (active.has(value)) return 1;
    if (!this.#admitEvaluation()) return 1;
    active.add(value);
    this.#depth += 1;
    try {
      if (value.kind === "union")
        return value.values.reduce(
          (sum, v) => sum + this.unknownMembers(v, active),
          0,
        );
      if (value.kind === "record") return 0;
      if (value.kind === "array")
        return Number(symbolicHasUnknownCount(value.values.at(-1)));
      if (value.kind === "namespace") {
        if (this.#bindingMutated(value.bindingId)) return 1;
        const available = this.#namespaceWrites(value);
        if (available === undefined) return 1;
        if (available.some((write) => write.receiverUncertain)) return 1;
        const replacement = available.findLast(
          (write) => write.path.length === 0,
        );
        return replacement
          ? this.unknownMembers(
              this.evaluate(replacement.value, value.environment),
              active,
            )
          : 0;
      }
      if (value.kind !== "object") return 1;
      return value.node.properties.reduce(
        (sum, p) =>
          sum +
          (t.isSpreadElement(p)
            ? this.unknownMembers(
                this.evaluate(p.argument, value.environment),
                active,
              )
            : Number(semanticStaticPropertyKey(p.key, p.computed) === null)),
        0,
      );
    } finally {
      active.delete(value);
      this.#depth -= 1;
    }
  }

  /** Calling a generator creates an iterator; advancing it is not modeled. */
  callBody(fn: SymbolicFunction): t.Function["body"] | undefined {
    return fn.node.generator ? undefined : fn.node.body;
  }

  bind(
    fn: SymbolicFunction,
    args: readonly SymbolicValue[],
    invocationNode?: t.Node,
    caller?: SymbolicEnvironment,
  ): SymbolicEnvironment {
    const values = new Map<string, SymbolicValue>();
    // Arguments ending in an unknown count leave every later rest unknown.
    const last = args.at(-1);
    const restOf = (index: number): readonly SymbolicValue[] =>
      index >= args.length &&
      last !== undefined &&
      symbolicHasUnknownCount(last)
        ? [last]
        : args.slice(index);
    runtimeFunctionParameters(fn.node).forEach((param, index) => {
      const target = t.isRestElement(param) ? param.argument : param;
      if (!t.isIdentifier(target)) return;
      const binding = resolveSemanticBindingState(
        this.state,
        target,
        target.name,
      );
      if (binding)
        values.set(
          binding.bindingId,
          t.isRestElement(param)
            ? { kind: "array", values: restOf(index) }
            : (selectedElement(args, index) ??
                symbolicUnknown("runtime parameter")),
        );
    });
    const scopeId =
      this.state.scopeByNode.get(fn.node)?.scopeId ??
      this.state.scopeByNode.get(fn.node.body)?.scopeId;
    return {
      values,
      activation: {},
      parent: fn.environment,
      ...(caller === undefined ? {} : { caller }),
      point: invocationNode ?? fn.node,
      scopeNode: fn.node,
      ...(scopeId === undefined ? {} : { scopeId }),
    };
  }

  arguments(
    node: t.CallExpression | t.OptionalCallExpression,
    env: SymbolicEnvironment,
  ): readonly SymbolicValue[] {
    const values: SymbolicValue[] = [];
    for (const a of node.arguments) {
      if (!t.isSpreadElement(a)) {
        values.push(this.evaluate(a, env));
        continue;
      }
      const value = this.evaluate(a.argument, env);
      const spread =
        value.kind === "array"
          ? value.values
          : [symbolicUnknownCount("dynamic spread arguments")];
      for (const element of spread) values.push(element);
      // Arguments after a spread of unknown length have unknown positions.
      if (symbolicHasUnknownCount(spread.at(-1))) break;
    }
    return values;
  }

  /** Retry provisional reads after the yielding mutation index completes. */
  memberMutationFactsIndexed(): void {
    this.memberMutationFactsRequired = false;
    this.#memberMutationFactsReady = true;
    this.#cache = new WeakMap();
    this.#loaderFreeBindings.clear();
    this.#loaderFreeFunctionCalls = new WeakMap();
  }

  #evaluate(node: t.Node, env: SymbolicEnvironment): SymbolicValue {
    if (
      t.isStringLiteral(node) ||
      t.isNumericLiteral(node) ||
      t.isBooleanLiteral(node)
    )
      return { kind: "literal", value: node.value };
    if (t.isNullLiteral(node)) return { kind: "literal", value: null };
    // A template without substitutions spells the same exact string as a
    // quoted literal; templates with substitutions remain unsupported.
    if (t.isTemplateLiteral(node)) {
      const exact = readExactJavaScriptLiteral(node);
      if (exact.found) return { kind: "literal", value: exact.value };
    }
    if (t.isFunction(node))
      return { kind: "function", node, environment: env, origins: [] };
    if (t.isObjectExpression(node))
      return { kind: "object", node, environment: env };
    if (t.isIdentifier(node)) return this.#identifier(node, env);
    if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
      const key = semanticStaticPropertyKey(node.property, node.computed);
      return key === null
        ? symbolicUnknown("dynamic member")
        : this.property(this.evaluate(node.object, env), key, {
            node,
            environment: env,
          });
    }
    if (t.isSequenceExpression(node))
      return this.evaluate(node.expressions.at(-1), env);
    if (t.isAssignmentExpression(node)) {
      if (node.operator === "=") return this.evaluate(node.right, env);
      if (
        node.operator === "&&=" ||
        node.operator === "||=" ||
        node.operator === "??="
      )
        return this.#logicalValue(
          node.operator === "&&="
            ? "&&"
            : node.operator === "||="
              ? "||"
              : "??",
          node.left,
          node.right,
          env,
          true,
        );
      return symbolicUnknown("compound assignment result");
    }
    if (t.isAwaitExpression(node))
      return this.#awaited(this.evaluate(node.argument, env));
    if (t.isUnaryExpression(node)) {
      const value = this.evaluate(node.argument, env);
      if (node.operator === "void")
        return { kind: "literal", value: undefined };
      const truth = symbolicTruth(value);
      if (node.operator === "!" && truth !== undefined)
        return { kind: "literal", value: !truth };
    }
    if (t.isConditionalExpression(node)) {
      const truth = symbolicTruth(this.evaluate(node.test, env));
      return truth === undefined
        ? symbolicUnion([
            symbolicCondition(this.evaluate(node.consequent, env), {
              node: node.test,
              positive: true,
            }),
            symbolicCondition(this.evaluate(node.alternate, env), {
              node: node.test,
              positive: false,
            }),
          ])
        : this.evaluate(truth ? node.consequent : node.alternate, env);
    }
    if (t.isLogicalExpression(node))
      return this.#logicalValue(node.operator, node.left, node.right, env);
    if (t.isCallExpression(node) || t.isOptionalCallExpression(node))
      return this.#call(node, env);
    return symbolicUnknown(`unsupported ${node.type}`);
  }

  #logicalValue(
    operator: t.LogicalExpression["operator"],
    leftNode: t.Node,
    rightNode: t.Node,
    env: SymbolicEnvironment,
    assignment = false,
  ): SymbolicValue {
    const value = this.evaluate(leftNode, env);
    let left = value;
    if (assignment) {
      // A mutable namespace supplies member identity, not a callable root value.
      // Assignment results must not resolve their own write through that identity.
      const alternatives = symbolicUnion(
        symbolicVariants(value).map((variant) =>
          variant.kind === "namespace" && variant.runtimeValueUnknown
            ? this.#withConditions(
                symbolicUnknown("mutable module exports value"),
                variant,
              )
            : variant,
        ),
      );
      left =
        value.kind === "union"
          ? this.#withConditions(alternatives, value)
          : alternatives;
    }
    const right = symbolicLogicalRight(operator, left);
    if (right !== undefined)
      return right ? this.evaluate(rightNode, env) : left;
    const leftCondition: SymbolicCondition = {
      node: leftNode,
      positive:
        operator === "&&" ? false : operator === "||" ? true : "not-nullish",
    };
    const rightCondition: SymbolicCondition = {
      node: leftNode,
      positive:
        operator === "&&" ? true : operator === "||" ? false : "nullish",
    };
    return symbolicUnion([
      symbolicCondition(left, leftCondition),
      symbolicCondition(this.evaluate(rightNode, env), rightCondition),
    ]);
  }

  /**
   * A compiled TypeScript enum's members after its initializer call completes,
   * while no other effect can have changed them. The generic path would
   * evaluate the initializer without the member writes in its function body,
   * so the recognized binding never reaches it.
   */
  #typeScriptEnum(
    binding: JavaScriptSemanticBindingState,
    env: SymbolicEnvironment,
    node: t.Identifier,
  ): SymbolicValue | undefined {
    const enumeration = this.#typeScriptEnums.get(binding.bindingId);
    if (enumeration === undefined) return undefined;
    // Writes, aliases and calls that receive the object are the semantic
    // owner's member-effect facts, ordered against this read.
    if (
      semanticReferenceChangedSinceDeclaration(
        this.state,
        node,
        node,
        enumeration.call,
      )
    )
      return symbolicUnknown("enum members may have changed");
    const boundary = this.#readBoundary(binding.scopeId, env, node);
    const point =
      boundary === undefined ? undefined : boundary.node[boundary.edge];
    const end = enumeration.call.end;
    if (end != null && point != null && end <= point) return enumeration.value;
    this.unresolved = true;
    return symbolicUnknown("initializer not available at this read");
  }

  #identifier(node: t.Identifier, env: SymbolicEnvironment): SymbolicValue {
    const binding = resolveSemanticBindingState(this.state, node, node.name);
    if (
      !binding &&
      node.name === "undefined" &&
      !semanticResolutionBlocked(this.state, node, node.name)
    )
      return { kind: "literal", value: undefined };
    if (!binding)
      return !semanticResolutionBlocked(this.state, node, node.name) &&
        ["require", "navigator", "String", "Boolean"].includes(node.name)
        ? node.name === "require" &&
          javaScriptRuntimeContext(this.state.program) === "module"
          ? symbolicUnknown("CommonJS require is unavailable in an ES module")
          : {
              kind: "external",
              path: [node.name],
              ...(node.name === "require" &&
              javaScriptRuntimeContext(this.state.program) === "unknown"
                ? { loaderAuthority: "candidate" as const }
                : {}),
            }
        : symbolicUnknown("unbound identifier");
    const enumeration = this.#typeScriptEnum(binding, env, node);
    if (enumeration !== undefined) return enumeration;
    if (binding.definitions.some((d) => d.kind === "assignment"))
      return symbolicUnknown("reassigned binding");
    // Electron member identity is checked at the selected property. A write
    // to one method must not erase the module origin or unaffected siblings.
    const electronOrigin =
      this.#electronIdentity.exportPath(node) ??
      this.#electronIdentity.candidateExportPath(node);
    if (electronOrigin === undefined && this.#bindingMutated(binding.bindingId))
      return symbolicUnknown("dynamic member writes");
    for (let e: SymbolicEnvironment | undefined = env; e; e = e.parent) {
      const value = e.values.get(binding.bindingId);
      if (value)
        return electronOrigin === undefined
          ? this.#withMemberWrites(value, binding.bindingId, node, env)
          : value;
    }
    if (
      electronOrigin === undefined &&
      this.#bindingHasWrites(binding.bindingId)
    )
      return symbolicUnknown("overwritten object members");
    const initializer =
      binding.initializers.length === 1 ? binding.initializers[0] : undefined;
    if (!initializer)
      return symbolicUnknown("missing or ambiguous initializer");
    const boundary = this.#readBoundary(binding.scopeId, env, node);
    const point =
      boundary === undefined ? undefined : boundary.node[boundary.edge];
    if (
      !initializer.entryBody &&
      !binding.definitions.every(({ kind }) => kind === "function") &&
      (initializer.node.end == null ||
        point == null ||
        initializer.node.end > point)
    ) {
      this.unresolved = true;
      const invocation = this.#calleeInvocation(node);
      if (
        !this.#isLoaderFreeBinding(binding, invocation) &&
        !this.memberMutationFactsRequired
      )
        this.unresolvedLoader = true;
      return symbolicUnknown("initializer not available at this read");
    }
    if (this.state.conditionallySkippedExpressions.has(initializer.node))
      return symbolicUnknown("conditional initializer");
    let value = this.evaluate(initializer.node, env);
    for (const key of initializer.projection) {
      if (key === null) return symbolicUnknown("dynamic destructuring");
      value = this.property(value, String(key), {
        node: initializer.node,
        environment: env,
      });
    }
    return value;
  }

  /**
   * A bound value, such as a parameter's argument, read through a binding
   * that visibly writes some of its members. Only those members lose the
   * bound value, and the result carries them through aliases and calls.
   * The value-invalidation view is independent of read position.
   */
  #valueWithMemberWrites(
    value: SymbolicValue,
    bindingId: string,
  ): SymbolicValue {
    const members = this.#writtenMembersOf(bindingId);
    if (members === undefined) return value;
    if (members === null) return symbolicUnknown("overwritten object members");
    const views =
      this.#writtenViews.get(value) ?? new Map<string, SymbolicValue>();
    const cached = views.get(bindingId);
    if (cached !== undefined) return cached;
    const variants = symbolicVariants(value);
    // Charge each copy, merged member set and rewritten element list before
    // allocating it.
    const cost = variants.reduce(
      (sum, variant) =>
        sum +
        1 +
        (variant.overwrittenMembers === undefined
          ? 0
          : variant.overwrittenMembers.size + members.size) +
        (variant.kind === "array"
          ? 2 * variant.values.length + members.size
          : 0),
      0,
    );
    if (!this.#spendWrapperVisits(cost))
      return symbolicUnknown("symbolic resource limit");
    const view = symbolicUnion(
      variants.map((variant) => {
        if (variant.kind === "unknown") return variant;
        const overwrittenMembers =
          variant.overwrittenMembers === undefined
            ? members
            : new Set([...variant.overwrittenMembers, ...members]);
        // A spread or index read of a rest parameter observes its writes too.
        return variant.kind === "array"
          ? {
              ...variant,
              overwrittenMembers,
              // Keep membership before invalidating values and spread length.
              memberEnumeration: new Map(
                variant.memberEnumeration ??
                  this.members(variant).map((key) => [key, "present" as const]),
              ),
              memberEnumerationUnknownCount:
                variant.memberEnumerationUnknownCount ??
                this.#representedUnknownMembers(variant, new Set()),
              values: writtenArrayElements(
                variant.values,
                members,
                this.#extendingMembersOf(bindingId),
              ),
            }
          : { ...variant, overwrittenMembers };
      }),
    );
    views.set(bindingId, view);
    this.#writtenViews.set(value, views);
    return view;
  }

  /** Enumeration gets its own read- and activation-specific view. */
  #withMemberWrites(
    value: SymbolicValue,
    bindingId: string,
    read: t.Node,
    environment: SymbolicEnvironment,
  ): SymbolicValue {
    const base = this.#valueWithMemberWrites(value, bindingId);
    const writes = this.#bindingWrites(bindingId, true);
    if (writes.length === 0 || base.kind === "unknown") return base;
    const environments = this.#enumerationViews.get(base) ?? new WeakMap();
    const views =
      environments.get(environment) ?? new WeakMap<t.Node, SymbolicValue>();
    const cached = views.get(read);
    if (cached !== undefined) return cached;
    const variants = symbolicVariants(base);
    const cost = variants.reduce(
      (sum, variant) =>
        sum +
        1 +
        writes.length +
        (variant.memberEnumeration?.size ?? 0) +
        (variant.memberDescriptorChanges?.size ?? 0),
      0,
    );
    if (!this.#spendWrapperVisits(cost))
      return symbolicUnknown("symbolic resource limit");
    const view = symbolicUnion(
      variants.map((variant) =>
        variant.kind === "unknown"
          ? variant
          : {
              ...variant,
              ...this.#memberEnumeration(
                variant,
                bindingId,
                read,
                environment,
                writes,
                symbolicVariants(value).some((original) =>
                  original.overwrittenMembers?.has("__proto__"),
                ),
              ),
            },
      ),
    );
    views.set(read, view);
    environments.set(environment, views);
    this.#enumerationViews.set(base, environments);
    return view;
  }

  /** Project enumeration separately from the conservative member-value invalidation. */
  #memberEnumeration(
    value: SymbolicValue,
    bindingId: string,
    read: t.Node,
    environment: SymbolicEnvironment,
    writes: readonly PropertyWrite[],
    inheritedPrototypeWrite: boolean,
  ): Pick<
    SymbolicValue,
    | "memberEnumeration"
    | "memberDescriptorChanges"
    | "memberEnumerationUnknownCount"
  > {
    const members = new Set(this.members(value));
    let unknownCount =
      value.memberEnumerationUnknownCount ??
      this.#representedUnknownMembers(value, new Set());
    const known = unknownCount === 0;
    const enumeration = new Map(value.memberEnumeration);
    const descriptors = new Set(value.memberDescriptorChanges);
    const uncertain = new Set(
      [...enumeration].flatMap(([key, presence]) =>
        presence === "unknown" ? [key] : [],
      ),
    );
    const ordinary =
      value.kind === "record" ||
      value.kind === "array" ||
      (value.kind === "object" &&
        value.node.properties.every((property) => {
          if (t.isSpreadElement(property)) return true;
          const key = semanticStaticPropertyKey(
            property.key,
            property.computed,
          );
          return (
            !(t.isObjectMethod(property) && property.kind !== "method") &&
            (key === null || !isObjectPrototypeSetter(property, key))
          );
        }));
    const binding = this.state.bindingsById.get(bindingId);
    const boundary =
      binding === undefined
        ? undefined
        : this.#readBoundary(binding.scopeId, environment, read);
    const followsRead = (write: PropertyWrite): boolean =>
      boundary !== undefined &&
      semanticReadPrecedesEffectWithinActivation(
        boundary.node,
        write.site,
        this.state.parentsByNode,
      );
    const prototypeWritten =
      inheritedPrototypeWrite ||
      writes.some(
        (write) => write.path[0] === "__proto__" && !followsRead(write),
      );
    for (const write of writes) {
      // A nested property write cannot add or remove its containing member.
      if (write.path.length !== 1) continue;
      if (followsRead(write)) continue;
      const key = write.path[0]!;
      if (value.kind === "array" && key === "length") {
        unknownCount = Math.max(1, unknownCount);
        for (const member of members)
          if (semanticArrayIndex(member) !== null)
            enumeration.set(member, "unknown");
        for (const member of enumeration.keys())
          if (semanticArrayIndex(member) !== null)
            enumeration.set(member, "unknown");
        continue;
      }
      const current =
        enumeration.get(key) ??
        (members.has(key) ? "present" : known ? "absent" : "unknown");
      const definite =
        boundary !== undefined &&
        semanticDefiniteEffectPrecedesReference(
          write.site,
          boundary.node,
          this.state.parentsByNode,
        );
      const plain =
        ordinary && known && !descriptors.has(key) && !prototypeWritten;
      let next: "present" | "absent" | "unknown";
      if (
        write.enumeration.kind === "set" ||
        write.enumeration.kind === "conditional-set"
      ) {
        const inherited =
          ambientPathMayHaveChanged(
            this.state,
            ["global", "Object", "prototype", key],
            "contents",
          ) ||
          this.#prototypeMutationOwners.has("Object") ||
          (value.kind === "array" &&
            this.#prototypeMutationOwners.has("Array"));
        next =
          plain &&
          (current === "present" ||
            (definite &&
              write.enumeration.kind === "set" &&
              !inherited &&
              key !== "__proto__"))
            ? "present"
            : "unknown";
      } else if (write.enumeration.kind === "delete") {
        next =
          current === "absent" || (plain && definite) ? "absent" : "unknown";
      } else if (write.enumeration.kind === "define") {
        const requested =
          write.enumeration.enumerable === "preserve"
            ? current
            : write.enumeration.enumerable === true
              ? "present"
              : write.enumeration.enumerable === false
                ? "absent"
                : "unknown";
        next =
          requested === current || (plain && definite) ? requested : "unknown";
        descriptors.add(key);
      } else {
        next = "unknown";
        descriptors.add(key);
      }
      // Unordered effects cannot be erased by a later source-positioned write.
      if (next === "unknown") uncertain.add(key);
      enumeration.set(key, uncertain.has(key) ? "unknown" : next);
    }
    return {
      memberEnumeration: enumeration,
      memberDescriptorChanges: descriptors,
      ...(value.kind === "array"
        ? { memberEnumerationUnknownCount: unknownCount }
        : {}),
    };
  }

  /** A binding's written top-level members, collected once from its writes. */
  #writtenMembersOf(bindingId: string): ReadonlySet<string> | null | undefined {
    const cached = this.#writtenMembers.get(bindingId);
    if (cached !== undefined) return cached;
    // Writes through an alias of the binding reach the same object.
    const writes = this.#bindingWrites(bindingId);
    if (writes.length === 0) return undefined;
    const members = writes.some((write) => write.path.length === 0)
      ? null
      : new Set(writes.map((write) => write.path[0]!));
    this.#writtenMembers.set(bindingId, members);
    return members;
  }

  /** Written top-level members with at least one write that is not `delete`. */
  #extendingMembersOf(bindingId: string): ReadonlySet<string> {
    const cached = this.#extendingMembers.get(bindingId);
    if (cached !== undefined) return cached;
    const members = new Set(
      this.#bindingWrites(bindingId)
        .filter(
          (write) =>
            write.path.length === 1 && write.enumeration.kind !== "delete",
        )
        .map((write) => write.path[0]!),
    );
    this.#extendingMembers.set(bindingId, members);
    return members;
  }

  #isLoaderFreeBinding(
    binding: JavaScriptSemanticBindingState,
    invocation?: t.CallExpression | t.OptionalCallExpression,
    callerParameterLoaderFree?: ReadonlyMap<string, LoaderFreeArgument>,
    proofInvocation?: t.CallExpression | t.OptionalCallExpression,
  ): boolean {
    if (!this.#memberMutationFactsReady) {
      if (this.#indexMemberMutationFacts?.() === false) {
        this.memberMutationFactsRequired = true;
        return false;
      }
      this.#memberMutationFactsReady = true;
    }
    if (
      this.#bindingMutated(binding.bindingId) ||
      this.#bindingHasWrites(binding.bindingId) ||
      bindingHasMemberWrites(binding) ||
      bindingHasEscapesOutside(binding, proofInvocation)
    )
      return false;
    if (invocation === undefined && proofInvocation === undefined) {
      const cached = this.#loaderFreeBindings.get(binding.bindingId);
      if (cached !== undefined) return cached;
    }
    if (this.#loaderFreeBindingsInProgress.has(binding.bindingId)) return false;
    if (this.#loaderProofDepth >= this.state.precision.wrapper_depth) {
      this.resourceLimits.add("wrapper_depth");
      return false;
    }
    const initializer =
      binding.definitions.length === 1 &&
      ["variable", "function", "class"].includes(
        binding.definitions[0]?.kind ?? "",
      ) &&
      binding.initializers.length === 1
        ? binding.initializers[0]
        : undefined;
    if (initializer === undefined) {
      if (invocation === undefined && proofInvocation === undefined)
        this.#loaderFreeBindings.set(binding.bindingId, false);
      return false;
    }
    this.#loaderFreeBindingsInProgress.add(binding.bindingId);
    this.#loaderProofDepth += 1;
    try {
      let projected = initializer.node;
      for (const key of initializer.projection) {
        if (
          key === null ||
          (!t.isExpression(projected) && !t.isSuper(projected))
        )
          return false;
        projected = t.memberExpression(
          projected,
          typeof key === "number"
            ? t.numericLiteral(key)
            : t.stringLiteral(key),
          true,
        );
      }
      const loaderFree = this.#isLoaderFree(
        projected,
        0,
        invocation,
        callerParameterLoaderFree,
      );
      if (invocation === undefined && proofInvocation === undefined)
        this.#loaderFreeBindings.set(binding.bindingId, loaderFree);
      return loaderFree;
    } finally {
      this.#loaderProofDepth -= 1;
      this.#loaderFreeBindingsInProgress.delete(binding.bindingId);
    }
  }

  #isLoaderFree(
    node: t.Node,
    depth = 0,
    invocation?: t.CallExpression | t.OptionalCallExpression,
    callerParameterLoaderFree?: ReadonlyMap<string, LoaderFreeArgument>,
  ): boolean {
    if (!this.#chargeLoaderProof()) return false;
    if (depth >= this.state.precision.wrapper_depth) {
      this.resourceLimits.add("wrapper_depth");
      return false;
    }
    if (t.isTemplateLiteral(node))
      return (
        node.quasis.every(
          (quasi) =>
            this.#chargeLoaderProof() &&
            !ELECTRON_MODULE.test(quasi.value.cooked ?? quasi.value.raw),
        ) &&
        node.expressions.every((expression) =>
          this.#isLoaderFree(expression, depth + 1),
        )
      );
    if (t.isLiteral(node)) return true;
    if (t.isIdentifier(node)) {
      const binding = resolveSemanticBindingState(this.state, node, node.name);
      return binding !== undefined
        ? this.#isLoaderFreeBinding(
            binding,
            invocation,
            callerParameterLoaderFree,
          )
        : this.#isLoaderFreeAmbientReference(node);
    }
    if (t.isUnaryExpression(node))
      return (
        node.operator === "typeof" ||
        this.#isLoaderFree(node.argument, depth + 1)
      );
    if (t.isBinaryExpression(node))
      return (
        this.#isLoaderFree(node.left, depth + 1) &&
        this.#isLoaderFree(node.right, depth + 1)
      );
    if (t.isLogicalExpression(node))
      return (
        this.#isLoaderFree(
          node.left,
          depth + 1,
          invocation,
          callerParameterLoaderFree,
        ) &&
        this.#isLoaderFree(
          node.right,
          depth + 1,
          invocation,
          callerParameterLoaderFree,
        )
      );
    if (t.isConditionalExpression(node))
      return (
        this.#isLoaderFree(node.test, depth + 1) &&
        this.#isLoaderFree(
          node.consequent,
          depth + 1,
          invocation,
          callerParameterLoaderFree,
        ) &&
        this.#isLoaderFree(
          node.alternate,
          depth + 1,
          invocation,
          callerParameterLoaderFree,
        )
      );
    if (t.isSequenceExpression(node))
      return node.expressions.every((expression, index) =>
        this.#isLoaderFree(
          expression,
          depth + 1,
          index === node.expressions.length - 1 ? invocation : undefined,
          callerParameterLoaderFree,
        ),
      );
    if (t.isObjectExpression(node))
      return node.properties.every((property) => {
        if (!this.#chargeLoaderProof()) return false;
        if (t.isSpreadElement(property))
          return this.#isLoaderFree(property.argument, depth + 1);
        if (t.isObjectMethod(property))
          return (
            (!property.computed ||
              this.#isLoaderFree(property.key, depth + 1)) &&
            this.#isLoaderFreeFunction(property)
          );
        return (
          (!property.computed || this.#isLoaderFree(property.key, depth + 1)) &&
          this.#isLoaderFree(property.value, depth + 1)
        );
      });
    if (t.isArrayExpression(node))
      return node.elements.every(
        (element) =>
          element === null ||
          (t.isSpreadElement(element)
            ? this.#chargeLoaderProof() &&
              this.#isLoaderFree(element.argument, depth + 1)
            : this.#isLoaderFree(element, depth + 1)),
      );
    if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node))
      return this.#isLoaderFreeLiteralMember(node, depth) ?? false;
    if (t.isFunction(node))
      return this.#isLoaderFreeFunction(
        node,
        invocation,
        callerParameterLoaderFree,
      );
    return false;
  }

  #isLoaderFreeFunction(
    node: t.Function,
    invocation?: t.CallExpression | t.OptionalCallExpression,
    callerParameterLoaderFree?: ReadonlyMap<string, LoaderFreeArgument>,
  ): boolean {
    const functionScope = this.state.scopeByNode.get(node);
    if (functionScope === undefined) return false;
    const parameterLoaderFree = new Map<string, LoaderFreeArgument>();
    const parameterStates: string[] = [];
    const argumentLoaderFree = (
      argument: t.CallExpression["arguments"][number] | undefined,
    ): LoaderFreeArgument => {
      if (argument === undefined || !t.isExpression(argument)) return false;
      if (t.isIdentifier(argument)) {
        const binding = resolveSemanticBindingState(
          this.state,
          argument,
          argument.name,
        );
        if (binding?.kind === "parameter")
          return callerParameterLoaderFree?.get(binding.bindingId) ?? false;
      }
      return this.#isLoaderFree(
        argument,
        0,
        undefined,
        callerParameterLoaderFree,
      )
        ? argument
        : false;
    };
    const firstSpread =
      invocation?.arguments.findIndex(t.isSpreadElement) ?? -1;
    runtimeFunctionParameters(node).forEach((parameter, index) => {
      const target = t.isRestElement(parameter)
        ? parameter.argument
        : parameter;
      if (!t.isIdentifier(target)) {
        parameterStates.push("0");
        return;
      }
      const binding = resolveSemanticBindingState(
        this.state,
        target,
        target.name,
      );
      const loaderFree: LoaderFreeArgument = t.isRestElement(parameter)
        ? firstSpread < 0 &&
          invocation !== undefined &&
          invocation.arguments
            .slice(index)
            .every((argument) => argumentLoaderFree(argument) !== false)
        : firstSpread >= 0 && index >= firstSpread
          ? false
          : argumentLoaderFree(invocation?.arguments[index]);
      if (binding !== undefined)
        parameterLoaderFree.set(binding.bindingId, loaderFree);
      parameterStates.push(
        loaderFree === false
          ? "0"
          : loaderFree === true
            ? "1"
            : `1:${loaderFree.start ?? "?"}:${loaderFree.end ?? "?"}`,
      );
    });
    const signature = parameterStates.join("|");
    if (invocation !== undefined) {
      const cached = this.#loaderFreeFunctionCalls.get(node)?.get(signature);
      if (cached !== undefined) return cached;
    }
    let loaderFree = true;
    traverseJavaScriptAst(node, {
      skip: () => !loaderFree,
      enter: (child, parent, readAncestors) => {
        if (!this.#chargeLoaderProof()) {
          loaderFree = false;
          return;
        }
        const literalMemberProof =
          t.isMemberExpression(child) || t.isOptionalMemberExpression(child)
            ? (this.#isLoaderFreeLiteralMember(child, 0) ??
              this.#isLoaderFreeImportMetaMember(child))
            : undefined;
        if (
          (t.isIdentifier(child) &&
            parent !== null &&
            t.isReferenced(child, parent, readAncestors().at(-2)) &&
            !this.#isLoaderFreeFunctionReference(
              child,
              functionScope.scopeId,
              parameterLoaderFree,
              invocation,
            )) ||
          t.isThisExpression(child) ||
          t.isSuper(child) ||
          t.isImport(child) ||
          t.isImportExpression(child) ||
          literalMemberProof === false ||
          (t.isStringLiteral(child) &&
            ELECTRON_MODULE.test(child.value) &&
            !(t.isBinaryExpression(parent) && parent.operator === "+"))
        )
          loaderFree = false;
      },
    });
    if (loaderFree)
      loaderFree = semanticCallableResultExpressions(node).every(
        ({ node: result }) =>
          this.#chargeLoaderProof() && this.#isLoaderFreeResult(node, result),
      );
    if (invocation !== undefined) {
      const cached = this.#loaderFreeFunctionCalls.get(node) ?? new Map();
      cached.set(signature, loaderFree);
      this.#loaderFreeFunctionCalls.set(node, cached);
    }
    return loaderFree;
  }

  /**
   * The caller selects members on a late function's result after this proof,
   * so a result whose prototype chain or `import.meta` gained members can
   * supply a loader without a member expression inside the function.
   */
  #isLoaderFreeResult(fn: t.Function, result: t.Node | null): boolean {
    if ((fn.async || fn.generator) && this.#inheritedMembersChanged("Object"))
      return false;
    if (result === null) return true;
    const value = unwrapJavaScriptExpression(result).node;
    if (
      t.isNullLiteral(value) ||
      t.isUnaryExpression(value, { operator: "void" }) ||
      (t.isIdentifier(value) &&
        value.name === "undefined" &&
        resolveSemanticBindingState(this.state, value, value.name) ===
          undefined &&
        !semanticResolutionBlocked(this.state, value, value.name))
    )
      return true;
    if (isImportMeta(value)) return !this.#importMetaMembersChanged();
    const owner = literalPrototypeOwner(value);
    if (owner !== undefined) return !this.#inheritedMembersChanged(owner);
    return (
      !semanticPrototypeOwners.some((candidate) =>
        this.#inheritedMembersChanged(candidate),
      ) && !this.#importMetaMembersChanged()
    );
  }

  /** Whether any member a value of this prototype inherits may have changed. */
  #inheritedMembersChanged(owner: SemanticPrototypeOwner): boolean {
    const owners: readonly SemanticPrototypeOwner[] =
      owner === "Object" ? [owner] : [owner, "Object"];
    return owners.some((prototypeOwner) => {
      const path = ["global", prototypeOwner, "prototype"] as const;
      return (
        this.#prototypeMutationOwners.has(prototypeOwner) ||
        ambientPathOrMemberMayHaveChanged(this.state, path)
      );
    });
  }

  #importMetaMembersChanged(): boolean {
    return ambientPathOrMemberMayHaveChanged(this.state, ["import-meta"]);
  }

  #isLoaderFreeFunctionReference(
    node: t.Identifier,
    functionScopeId: string,
    parameterLoaderFree: ReadonlyMap<string, LoaderFreeArgument>,
    proofInvocation?: t.CallExpression | t.OptionalCallExpression,
  ): boolean {
    const binding = resolveSemanticBindingState(this.state, node, node.name);
    if (binding === undefined) return this.#isLoaderFreeAmbientReference(node);
    if (binding.kind === "parameter") {
      const argument = parameterLoaderFree.get(binding.bindingId) ?? false;
      const parent = this.state.parentsByNode.get(node);
      const memberReceiver =
        (t.isMemberExpression(parent) ||
          t.isOptionalMemberExpression(parent)) &&
        parent.object === node;
      if (!memberReceiver) return argument !== false;
      if (argument === false || argument === true) return false;
      const member = this.#parameterMemberExpression(node, argument);
      return member !== undefined && this.#isLoaderFree(member);
    }
    if (binding.kind === "catch") return false;
    const invocation = this.#calleeInvocation(node);
    // The walk visits a local's inline initializer, but a destructuring
    // projection reads a member without a member expression to inspect.
    return (
      (this.#scopeContains(binding.scopeId, functionScopeId) &&
        binding.initializers.every(
          ({ projection }) => projection.length === 0,
        )) ||
      this.#isLoaderFreeBinding(
        binding,
        invocation,
        parameterLoaderFree,
        proofInvocation,
      )
    );
  }

  #isLoaderFreeAmbientReference(node: t.Identifier): boolean {
    if (
      semanticResolutionBlocked(this.state, node, node.name) ||
      ambientBindingHasWrites(this.state, node.name) ||
      !LOADER_FREE_AMBIENT_VALUES.has(node.name)
    )
      return false;
    const path = ["global", node.name] as const;
    if (ambientPathMayHaveChanged(this.state, path, "contents")) return false;
    const parent = this.state.parentsByNode.get(node);
    if (
      !(t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) ||
      parent.object !== node
    ) {
      // Direct invocation and typeof use the global itself. A value read can
      // hand the object to a later member selection, including through an alias.
      return (
        this.#calleeInvocation(node) !== undefined ||
        t.isUnaryExpression(parent, { operator: "typeof" }) ||
        !ambientPathOrMemberMayHaveChanged(this.state, path)
      );
    }
    const key = semanticStaticPropertyKey(parent.property, parent.computed);
    if (key === null) return false;
    const memberPath = [...path, key] as const;
    const inheritedMemberPaths = [
      [...path, "__proto__", key],
      ["global", "Function", "prototype", key],
      ["global", "Object", "prototype", key],
    ] as const;
    return (
      !ambientPathMayHaveChanged(this.state, memberPath, "contents") &&
      inheritedMemberPaths.every(
        (inheritedPath) =>
          !ambientPathMayHaveChanged(this.state, inheritedPath, "contents"),
      )
    );
  }

  #parameterMemberExpression(
    node: t.Identifier,
    argument: LoaderFreeArgument,
  ): t.Expression | undefined {
    if (argument === false || argument === true) return undefined;
    let source: t.Expression = node;
    let projected = argument;
    let parent = this.state.parentsByNode.get(source);
    if (
      !(t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) ||
      parent.object !== source
    )
      return undefined;
    do {
      projected = t.isOptionalMemberExpression(parent)
        ? t.optionalMemberExpression(
            projected,
            parent.property,
            parent.computed,
            parent.optional,
          )
        : t.memberExpression(projected, parent.property, parent.computed);
      source = parent;
      parent = this.state.parentsByNode.get(source);
    } while (
      (t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) &&
      parent.object === source
    );
    return projected;
  }

  #chargeLoaderProof(): boolean {
    return this.#spendWrapperVisits(1);
  }

  #calleeInvocation(
    node: t.Node,
  ): t.CallExpression | t.OptionalCallExpression | undefined {
    let callee = node;
    let parent = this.state.parentsByNode.get(callee);
    while (
      t.isSequenceExpression(parent) &&
      parent.expressions.at(-1) === callee
    ) {
      callee = parent;
      parent = this.state.parentsByNode.get(callee);
    }
    return (t.isCallExpression(parent) || t.isOptionalCallExpression(parent)) &&
      parent.callee === callee
      ? parent
      : undefined;
  }

  #isLoaderFreeLiteralMember(
    node: t.MemberExpression | t.OptionalMemberExpression,
    depth: number,
  ): boolean | undefined {
    const object = unwrapJavaScriptExpression(node.object).node;
    const owner = literalPrototypeOwner(object);
    if (owner === undefined) return undefined;
    const key = semanticStaticPropertyKey(node.property, node.computed);
    const ownObjectProperty =
      key !== null &&
      t.isObjectExpression(object) &&
      object.properties.some(
        (property) =>
          !t.isSpreadElement(property) &&
          !isObjectPrototypeSetter(property, key) &&
          semanticStaticPropertyKey(property.key, property.computed) === key,
      );
    const inheritedMemberChanged =
      key !== null &&
      (owner === "Object" ? [owner] : [owner, "Object"]).some(
        (prototypeOwner) => {
          const path = ["global", prototypeOwner, "prototype", key] as const;
          return ambientPathMayHaveChanged(this.state, path, "contents");
        },
      );
    return (
      this.#isLoaderFree(object, depth + 1) &&
      (!node.computed || this.#isLoaderFree(node.property, depth + 1)) &&
      (ownObjectProperty ||
        (!inheritedMemberChanged &&
          !this.#prototypeMutationOwners.has(owner) &&
          !this.#prototypeMutationOwners.has("Object")))
    );
  }

  #isLoaderFreeImportMetaMember(
    node: t.MemberExpression | t.OptionalMemberExpression,
  ): boolean | undefined {
    const object = unwrapJavaScriptExpression(node.object).node;
    if (!isImportMeta(object)) return undefined;
    return isUnmodifiedImportMetaUrl(node, this.state);
  }

  #readBoundary(
    bindingScopeId: string,
    environment: SymbolicEnvironment,
    readNode: t.Node,
  ): SymbolicReadBoundary | undefined {
    let current: SymbolicEnvironment | undefined = environment;
    let child: SymbolicEnvironment | undefined;
    while (current) {
      if (this.#scopeContains(bindingScopeId, current.scopeId)) {
        const point = child?.point ?? readNode;
        if (current.completedAt !== undefined)
          return { node: current.completedAt, edge: "end" };
        if (current.scopeNode && !this.#nodeWithin(point, current.scopeNode))
          return undefined;
        return { node: point, edge: "start" };
      }
      child = current;
      current = current.parent;
    }
    let outermost = environment;
    while (outermost.parent) outermost = outermost.parent;
    const point = outermost.point ?? environment.point ?? readNode;
    return { node: point, edge: "start" };
  }

  #scopeContains(bindingScopeId: string, environmentScopeId?: string): boolean {
    let scopeId: string | null = bindingScopeId;
    while (scopeId !== null) {
      if (scopeId === environmentScopeId) return true;
      scopeId = this.state.scopesById.get(scopeId)?.parentScopeId ?? null;
    }
    return false;
  }

  #nodeWithin(node: t.Node, ancestor?: t.Node): boolean {
    if (!ancestor) return false;
    let current: t.Node | undefined = node;
    while (current) {
      if (current === ancestor) return true;
      current = this.state.parentsByNode.get(current);
    }
    return false;
  }

  #completedEnvironment(
    environment: SymbolicEnvironment,
    activation: SymbolicEnvironment,
    returnPoint: t.Node,
  ): SymbolicEnvironment | undefined {
    if (environment === activation)
      return { ...environment, completedAt: returnPoint };
    if (environment.parent === undefined) return undefined;
    const parent = this.#completedEnvironment(
      environment.parent,
      activation,
      returnPoint,
    );
    return parent === undefined ? undefined : { ...environment, parent };
  }

  #awaited(value: SymbolicValue): SymbolicValue {
    return symbolicUnion(
      symbolicVariants(value).map((variant) =>
        variant.kind === "promise"
          ? this.#withConditions(this.#awaited(variant.value), variant)
          : variant,
      ),
    );
  }

  #completeReturnedValue(
    value: SymbolicValue,
    activation: SymbolicEnvironment,
    fallbackPoint: t.Node,
    origins: readonly t.Node[],
  ): SymbolicValue {
    if (value.kind === "union")
      return symbolicUnion(
        value.values.map((variant) =>
          this.#completeReturnedValue(
            variant,
            activation,
            fallbackPoint,
            origins,
          ),
        ),
      );
    if (value.kind !== "function" && value.kind !== "promise") return value;
    const { returnPoint, ...returned } = value;
    const point = returnPoint ?? fallbackPoint;
    if (returned.kind === "promise")
      return {
        ...returned,
        value: this.#completeReturnedValue(
          returned.value,
          activation,
          point,
          origins,
        ),
      };
    const environment = this.#completedEnvironment(
      returned.environment,
      activation,
      point,
    );
    return {
      ...returned,
      environment: environment ?? returned.environment,
      origins: [...origins, ...returned.origins],
    };
  }

  #namespaceReadBoundary(
    value: SymbolicNamespace,
    read: SymbolicPropertyRead,
  ): SymbolicReadBoundary | undefined {
    const scopeId = value.environment.scopeId;
    const activation = value.environment.activation;
    if (scopeId === undefined || activation === undefined) return undefined;
    const captured = this.#hasActivation(read.environment, activation);
    // Replaying a factory-owned initializer/spread reads at capture, even
    // when a later closure observes it after the activation completed.
    if (
      captured &&
      this.#owningFunction(read.node) === value.environment.scopeNode
    )
      return { node: read.node, edge: "start" };
    const caller = this.#namespaceCallerBoundary(
      value,
      read.environment,
      activation,
    );
    if (caller !== undefined) return caller;
    if (!captured) return undefined;
    const boundary = this.#readBoundary(scopeId, read.environment, read.node);
    return boundary !== undefined &&
      this.#owningFunction(boundary.node) === value.environment.scopeNode
      ? boundary
      : undefined;
  }

  #hasActivation(
    environment: SymbolicEnvironment,
    activation: object,
  ): boolean {
    for (
      let current: SymbolicEnvironment | undefined = environment;
      current;
      current = current.parent
    ) {
      if (!this.#spendWrapperVisits(1)) return false;
      if (current.activation === activation) return true;
    }
    return false;
  }

  #namespaceCallerBoundary(
    value: SymbolicNamespace,
    environment: SymbolicEnvironment,
    activation: object,
  ): SymbolicReadBoundary | undefined {
    for (
      let current = environment;
      current.caller !== undefined;
      current = current.caller
    ) {
      if (!this.#spendWrapperVisits(1)) return undefined;
      const point = current.point;
      if (
        point !== undefined &&
        this.#owningFunction(point) === value.environment.scopeNode &&
        this.#hasActivation(current.caller, activation)
      )
        return { node: point, edge: "start" };
    }
    return undefined;
  }

  #owningFunction(node: t.Node): t.Function | undefined {
    let current: t.Node | undefined = node;
    while (current !== undefined && !t.isFunction(current))
      current = this.state.parentsByNode.get(current);
    return current;
  }

  #namespaceWrites(
    value: SymbolicNamespace,
    read?: SymbolicPropertyRead,
    selectedKey?: string,
  ): readonly PropertyWrite[] | undefined {
    const writes = this.#bindingWrites(value.bindingId);
    const completedAt = value.environment.completedAt;
    const boundary =
      read === undefined ? undefined : this.#namespaceReadBoundary(value, read);
    if (this.#wrapperVisits.remaining === 0) {
      this.resourceLimits.add("wrapper_visits");
      return undefined;
    }
    const sourcePoint = boundary?.node[boundary.edge];
    if (boundary !== undefined && sourcePoint == null) return undefined;
    if (completedAt !== undefined && completedAt.end == null) return undefined;
    if (sourcePoint == null && completedAt === undefined)
      return read === undefined
        ? this.#publicNamespaceWrites(writes)
        : undefined;
    // An owned snapshot cannot read beyond either its capture or this exit.
    const point = Math.min(
      sourcePoint ?? Infinity,
      completedAt?.end ?? Infinity,
    );
    const commonThrough = value.environment.commonThrough?.end;
    const changed = new Set<string>();
    if (commonThrough != null) {
      if (!this.#spendWrapperVisits(writes.length)) return undefined;
      for (const write of writes) {
        if (write.site.end == null) return undefined;
        if (
          write.site.end > completedAt!.end! &&
          write.site.end <= commonThrough
        ) {
          if (write.path.length === 0) return [];
          changed.add(write.path[0]!);
        }
      }
    }
    return this.#publicNamespaceWrites(
      writes.filter(
        (write) =>
          write.site.end != null &&
          write.site.end <= point &&
          (changed.size === 0 ||
            (write.path.length > 0
              ? !changed.has(write.path[0]!)
              : selectedKey !== undefined && !changed.has(selectedKey))),
      ),
    );
  }

  /** Keep publication separate from writes through a detached or rebound alias. */
  #publicNamespaceWrites(
    writes: readonly PropertyWrite[],
  ): readonly PropertyWrite[] {
    let relation: "connected" | "detached" | "uncertain" = "connected";
    const published: PropertyWrite[] = [];
    for (const write of writes) {
      if (write.path.length === 0 && write.exportReceiver === "exports") {
        if (write.exportValueReceiver === "module") relation = "connected";
        else if (write.exportValueReceiver !== "exports")
          relation = "uncertain";
        continue;
      }
      if (write.path.length === 0 && write.exportReceiver === "module") {
        if (
          write.exportValueReceiver === "module" ||
          (write.exportValueReceiver === "exports" && relation === "connected")
        )
          continue;
        relation =
          write.exportValueReceiver === "exports"
            ? "connected"
            : relation === "uncertain"
              ? "uncertain"
              : "detached";
      }
      if (write.exportReceiver === "exports") {
        if (relation === "detached") continue;
        if (relation === "uncertain") {
          published.push({ ...write, receiverUncertain: true });
          continue;
        }
      }
      published.push(write);
    }
    return published;
  }

  #exportValueReceiver(
    input: t.Node,
    alias: string,
  ): "module" | "exports" | undefined {
    const expression = unwrapJavaScriptExpression(input).node;
    const node = t.isAssignmentExpression(expression, { operator: "=" })
      ? expression.left
      : expression;
    const root = t.isMemberExpression(node) ? node.object : node;
    if (!t.isIdentifier(root)) return undefined;
    const binding = resolveSemanticBindingState(this.state, root, root.name);
    if (
      binding === undefined ||
      this.#exportAliases.get(binding.bindingId) !== alias
    )
      return undefined;
    if (t.isIdentifier(node))
      return this.#moduleBindings.has(binding.bindingId)
        ? undefined
        : "exports";
    return t.isMemberExpression(node) &&
      this.#moduleBindings.has(binding.bindingId) &&
      semanticStaticPropertyKey(node.property, node.computed) === "exports"
      ? "module"
      : undefined;
  }

  #completeNamespace(
    value: SymbolicNamespace,
    point: t.Node,
    commonThrough?: t.Node,
  ): SymbolicNamespace {
    const values = new Map(value.environment.values);
    const environment: SymbolicEnvironment = {
      ...value.environment,
      values,
      completedAt: point,
      ...(commonThrough === undefined ? {} : { commonThrough }),
    };
    const completed: SymbolicNamespace = { ...value, environment };
    // A completed activation owns coherent views of both parameter aliases.
    // Merely copying completedAt loses that proof when `exports` escapes.
    // This map has only the recognized factory's module/exports/loader slots.
    for (const [bindingId, slot] of value.environment.values) {
      if (slot === value) values.set(bindingId, completed);
      else if (
        this.#moduleBindings.has(bindingId) &&
        this.#exportAliases.get(bindingId) === value.bindingId &&
        slot.kind === "record" &&
        slot.values.get("exports") === value
      ) {
        values.set(bindingId, {
          ...slot,
          values: new Map(slot.values).set("exports", completed),
        });
      }
    }
    return completed;
  }

  #moduleExports(value: SymbolicNamespace): SymbolicValue {
    const factory = this.#namespaceOwners.get(value.bindingId);
    if (factory === undefined) return value;
    const cached = this.#completedModules.get(value.environment);
    if (cached !== undefined) return cached;
    if (this.#activeFunctions.has(factory))
      return symbolicUnknown("recursive module completion");
    this.#activeFunctions.add(factory);
    try {
      // Factory return values are ignored by the loader. Each reachable exit
      // still owns a distinct initialization boundary and branch predicates.
      const flow = this.#returnFlow(
        t.isBlockStatement(factory.body) ? factory.body.body : [],
        value.environment,
        (statement) => this.#completeNamespace(value, statement),
      );
      const completed = symbolicUnion([
        ...flow.values,
        ...(flow.fallsThrough
          ? [
              this.#withConditions(
                this.#completeNamespace(value, factory.body),
                flow,
              ),
            ]
          : []),
      ]);
      const variants = symbolicVariants(completed);
      if (
        variants.length > 1 &&
        variants.every(
          (variant) =>
            variant.kind === "namespace" &&
            variant.environment.completedAt?.end != null &&
            !variant.conditionUnresolved,
        )
      ) {
        if (this.#spendWrapperVisits(variants.length)) {
          const exits = variants as readonly SymbolicNamespace[];
          let first = exits[0]!.environment.completedAt!;
          let last = first;
          for (const exit of exits) {
            const point = exit.environment.completedAt!;
            if (point.end! < first.end!) first = point;
            if (point.end! > last.end!) last = point;
          }
          const common = this.#completeNamespace(value, first, last);
          const group = { members: new Set(variants), common };
          for (const variant of variants)
            this.#completionGroups.set(variant, group);
        }
      }
      this.#completedModules.set(value.environment, completed);
      return completed;
    } finally {
      this.#activeFunctions.delete(factory);
    }
  }

  #call(
    node: t.CallExpression | t.OptionalCallExpression,
    env: SymbolicEnvironment,
  ): SymbolicValue {
    const callee = this.evaluate(node.callee, env);
    const args = this.arguments(node, env);
    return symbolicUnion(
      symbolicVariants(callee).map((value) => {
        let result: SymbolicValue;
        if (value.kind === "loader") {
          const key = args[0];
          const loaded =
            key?.kind === "literal"
              ? (value.modules.get(String(key.value)) ??
                symbolicUnknown("missing module"))
              : symbolicUnknown("dynamic module");
          result =
            loaded.kind === "namespace" ? this.#moduleExports(loaded) : loaded;
        } else if (
          value.kind === "external" &&
          value.path.join(".") === "require"
        ) {
          const spec = args[0];
          if (spec?.kind === "literal" && typeof spec.value === "string") {
            if (ELECTRON_MODULE.test(spec.value)) this.reachedElectron = true;
            result = {
              kind: "external",
              path: [spec.value],
              ...(semanticRequireOriginCandidate(node, this.state)?.origin
                .loaderAuthority === "candidate" ||
              value.loaderAuthority === "candidate"
                ? { loaderAuthority: "candidate" as const }
                : {}),
            };
          } else {
            this.unresolvedRequire = true;
            result = symbolicUnknown("dynamic require");
          }
        } else if (
          value.kind !== "function" ||
          this.#activeFunctions.has(value.node)
        ) {
          result = symbolicUnknown("unresolved or recursive call");
        } else if (this.callBody(value) === undefined) {
          // Calling a generator creates an iterator without running its body.
          result = { kind: "iterator" };
        } else {
          this.#activeFunctions.add(value.node);
          try {
            const bound = this.bind(value, args, node, env);
            const returned = t.isBlockStatement(value.node.body)
              ? this.#returns(value.node.body.body, bound)
              : this.evaluate(value.node.body, bound);
            const completed = this.#completeReturnedValue(
              returned,
              bound,
              value.node.body,
              [...value.origins, node],
            );
            // Async calls return a truthy Promise; only await selects its value.
            result = value.node.async
              ? { kind: "promise", value: this.#awaited(completed) }
              : completed;
          } finally {
            this.#activeFunctions.delete(value.node);
          }
        }
        return this.#withConditions(result, value);
      }),
    );
  }

  #returns(
    statements: readonly t.Statement[],
    env: SymbolicEnvironment,
  ): SymbolicValue {
    const flow = this.#returnFlow(statements, env, (statement) => {
      const value = this.evaluate(statement.argument, env);
      return symbolicUnion(
        symbolicVariants(value).map((variant) =>
          variant.kind === "function" || variant.kind === "promise"
            ? { ...variant, returnPoint: statement }
            : variant,
        ),
      );
    });
    return symbolicUnion([
      ...flow.values,
      ...(flow.fallsThrough
        ? [this.#withConditions({ kind: "literal", value: undefined }, flow)]
        : []),
    ]);
  }

  #returnFlow(
    statements: readonly t.Statement[],
    env: SymbolicEnvironment,
    returnedValue: (statement: t.ReturnStatement) => SymbolicValue,
    depth = 0,
  ): SymbolicReturnFlow {
    const possible: SymbolicValue[] = [];
    let unresolvedFallthrough = false;
    const continuationConditions: SymbolicCondition[] = [];
    const guardCurrentPath = (value: SymbolicValue): SymbolicValue =>
      this.#withConditions(value, {
        conditions: continuationConditions,
        ...(unresolvedFallthrough ? { conditionUnresolved: true } : {}),
      });
    for (const statement of statements) {
      const visited = this.#spendWrapperVisits(1);
      if (!visited || depth >= this.state.precision.wrapper_depth) {
        if (visited) this.resourceLimits.add("wrapper_depth");
        return {
          values: [...possible, symbolicUnknown("symbolic resource limit")],
          fallsThrough: false,
        };
      }
      if (t.isThrowStatement(statement))
        return {
          values: [...possible, symbolicUnknown("wrapper exits by throwing")],
          fallsThrough: false,
        };
      if (t.isReturnStatement(statement)) {
        return {
          values: [...possible, guardCurrentPath(returnedValue(statement))],
          fallsThrough: false,
        };
      }
      if (t.isBlockStatement(statement)) {
        const flow = this.#returnFlow(
          statement.body,
          env,
          returnedValue,
          depth + 1,
        );
        appendAll(possible, flow.values.map(guardCurrentPath));
        if (!flow.fallsThrough)
          return { values: possible, fallsThrough: false };
        appendAll(continuationConditions, flow.conditions ?? []);
        unresolvedFallthrough ||= flow.conditionUnresolved === true;
      }
      if (t.isIfStatement(statement)) {
        const truth = symbolicTruth(this.evaluate(statement.test, env));
        const branches =
          truth === undefined
            ? [statement.consequent, statement.alternate]
            : [truth ? statement.consequent : statement.alternate];
        const flows = branches.map((branch) =>
          this.#returnFlow(
            branch ? [branch] : [],
            env,
            returnedValue,
            depth + 1,
          ),
        );
        appendAll(
          possible,
          flows.flatMap((flow, index) =>
            flow.values.map((value) => {
              const guarded = guardCurrentPath(value);
              return truth === undefined
                ? symbolicCondition(guarded, {
                    node: statement.test,
                    positive: index === 0,
                  })
                : guarded;
            }),
          ),
        );
        if (flows.every((flow) => !flow.fallsThrough))
          return { values: possible, fallsThrough: false };
        if (truth !== undefined) {
          appendAll(continuationConditions, flows[0]?.conditions ?? []);
          unresolvedFallthrough ||= flows[0]?.conditionUnresolved === true;
        } else {
          const fallthrough = flows.flatMap((flow, index) =>
            flow.fallsThrough ? [{ flow, index }] : [],
          );
          if (
            fallthrough.length === 1 &&
            fallthrough[0]?.flow.values.length === 0
          )
            continuationConditions.push({
              node: statement.test,
              positive: fallthrough[0].index === 0,
            });
          else if (
            fallthrough.length > 0 &&
            (fallthrough.length < flows.length ||
              fallthrough.some(({ flow }) => flow.values.length > 0))
          )
            unresolvedFallthrough = true;
        }
      }
      if (
        t.isLoop(statement) ||
        t.isSwitchStatement(statement) ||
        t.isTryStatement(statement) ||
        t.isLabeledStatement(statement) ||
        t.isWithStatement(statement)
      ) {
        if (containsOwnedReturn(statement)) {
          possible.push(
            symbolicUnknown(
              `unsupported return control flow: ${statement.type}`,
            ),
          );
          unresolvedFallthrough = true;
        }
      }
    }
    return {
      values: possible,
      fallsThrough: true,
      ...(continuationConditions.length
        ? { conditions: continuationConditions }
        : {}),
      ...(unresolvedFallthrough ? { conditionUnresolved: true } : {}),
    };
  }

  #indexBootstrap(call: t.CallExpression): void {
    const bootstrap = javascriptBootstrapAt(call, this.state);
    if (!bootstrap) return;
    for (const loaderId of semanticWebpackExportGetterLoaders(call, this.state))
      this.#exportGetterLoaders.add(loaderId);
    const modules = new Map<string, SymbolicValue>();
    const tableAliases = new Set([bootstrap.tableBindingId]);
    const pendingAliases = [bootstrap.tableBindingId];
    while (pendingAliases.length > 0) {
      const source = pendingAliases.pop()!;
      for (const alias of this.#aliasesByBinding.get(source) ?? [])
        if (!tableAliases.has(alias)) {
          tableAliases.add(alias);
          pendingAliases.push(alias);
        }
    }
    for (const property of bootstrap.table.properties) {
      const factory = moduleFactory(property);
      if (!factory) continue;
      this.#moduleFactories.add(factory);
      const moduleKey = modulePropertyName(property);
      const values = new Map<string, SymbolicValue>();
      const environment: SymbolicEnvironment = {
        values,
        activation: {},
        point: factory.body,
        scopeNode: factory,
        ...(this.state.scopeByNode.get(factory)?.scopeId === undefined
          ? {}
          : { scopeId: this.state.scopeByNode.get(factory)!.scopeId }),
      };
      const [first, second, third] = runtimeFunctionParameters(factory);
      const binding = (n: t.Node | undefined) =>
        t.isIdentifier(n)
          ? resolveSemanticBindingState(this.state, n, n.name)?.bindingId
          : undefined;
      const moduleId = binding(first);
      const exportsId = binding(second);
      const loaderId = binding(third);
      const namespaceId = `${String(factory.start)}:exports`;
      this.#namespaceOwners.set(namespaceId, factory);
      const namespace: SymbolicValue = {
        kind: "namespace",
        bindingId: namespaceId,
        environment,
      };
      if (moduleId) {
        values.set(moduleId, {
          kind: "record",
          values: new Map([["exports", namespace]]),
        });
        this.#exportAliases.set(moduleId, namespaceId);
        this.#moduleBindings.add(moduleId);
      }
      if (exportsId) {
        values.set(exportsId, namespace);
        this.#exportAliases.set(exportsId, namespaceId);
      }
      if (loaderId) values.set(loaderId, { kind: "loader", modules });
      this.#environments.set(factory, environment);
      modules.set(moduleKey, namespace);
    }
    this.#bootstrapTables.push({ tableAliases, modules });
  }

  /**
   * Index a proven Webpack `d(exports, {key: () => value})` as live export
   * getters: a read evaluates the returned expression in the module's
   * environment. Other getter shapes are writes of unknown values.
   */
  #indexExportGetters(
    call: t.CallExpression,
    callee: t.MemberExpression,
  ): boolean {
    const [target, definitions, ...rest] = call.arguments;
    const binding = (node: t.Node | undefined) =>
      t.isIdentifier(node)
        ? resolveSemanticBindingState(this.state, node, node.name)?.bindingId
        : undefined;
    const exportsId = binding(target);
    const namespaceId =
      exportsId === undefined || this.#moduleBindings.has(exportsId)
        ? undefined
        : this.#exportAliases.get(exportsId);
    if (
      semanticStaticPropertyKey(callee.property, callee.computed) !== "d" ||
      !this.#exportGetterLoaders.has(binding(callee.object) ?? "") ||
      !t.isIdentifier(target) ||
      namespaceId === undefined
    )
      return false;
    // `d` sees the literal's own keys, so a repeated key is one definition.
    const properties = t.isObjectExpression(definitions)
      ? this.#literalProperties(definitions)
      : null;
    if (rest.length > 0 || properties === null) this.#mutated.add(namespaceId);
    else
      for (const [key, property] of properties)
        this.#addWrite(
          target,
          [key],
          exportGetterValue(property) ?? call,
          call,
          undefined,
          true,
        );
    return true;
  }

  #indexBindingAliases(): void {
    for (const binding of this.state.bindingsById.values()) {
      const initializer = binding.initializers[0];
      if (
        !initializer ||
        initializer.entryBody !== undefined ||
        initializer.projection.length !== 0 ||
        !t.isIdentifier(initializer.node)
      )
        continue;
      const source = resolveSemanticBindingState(
        this.state,
        initializer.node,
        initializer.node.name,
      );
      if (!source) continue;
      if (!this.#sharesInitialAliases(source, initializer.node)) continue;
      appendToMapList(
        this.#aliasesByBinding,
        source.bindingId,
        binding.bindingId,
      );
      appendToMapList(
        this.#aliasSourcesByBinding,
        binding.bindingId,
        source.bindingId,
      );
    }
  }

  #indexTypeScriptEnums(): void {
    for (const binding of this.state.bindingsById.values()) {
      const enumeration = typeScriptEnumInitializer(binding, this.state);
      if (enumeration !== undefined)
        this.#typeScriptEnums.set(binding.bindingId, enumeration);
    }
  }

  #sharesInitialAliases(
    binding: JavaScriptSemanticBindingState,
    read: t.Node,
  ): boolean {
    if (!binding.definitions.some(({ kind }) => kind === "assignment"))
      return true;
    const selected = semanticBindingAtRead(
      binding,
      read,
      this.state.parentsByNode,
    );
    // A definite fresh replacement has its own object identity. Captures of
    // the original value and uncertain rebindings retain their shared writes.
    return (
      selected.status !== "ordered" ||
      !selected.hasDefiniteInitializer ||
      selected.binding.initializers.length === 0 ||
      selected.binding.initializers.some(
        (initializer) =>
          initializer === binding.initializers[0] ||
          initializer.projection.length > 0 ||
          !this.#isFreshValue(initializer.node),
      )
    );
  }

  /** A fresh allocation, inline or held by a binding that only ever received one. */
  #isFreshValue(node: t.Node): boolean {
    if (isFreshObject(node)) return true;
    if (!t.isIdentifier(node)) return false;
    const binding = resolveSemanticBindingState(this.state, node, node.name);
    const initializer = semanticStableInitializer(binding, this.state);
    return (
      binding !== undefined &&
      binding.referenceInitializers.length === 0 &&
      initializer !== undefined &&
      initializer.entryBody === undefined &&
      initializer.projection.length === 0 &&
      isFreshObject(initializer.node)
    );
  }

  #bindingAliasGroup(bindingId: string): ReadonlySet<string> {
    const cached = this.#bindingAliasGroups.get(bindingId);
    if (cached !== undefined) return cached;
    const group = new Set<string>();
    const pending = [bindingId];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (group.has(current)) continue;
      group.add(current);
      for (const alias of this.#aliasesByBinding.get(current) ?? [])
        pending.push(alias);
      for (const source of this.#aliasSourcesByBinding.get(current) ?? [])
        pending.push(source);
    }
    for (const member of group) this.#bindingAliasGroups.set(member, group);
    return group;
  }

  #bindingHasWrites(bindingId: string): boolean {
    return this.#bindingWrites(bindingId).length > 0;
  }

  /**
   * Whether a local alias of a factory's exports parameter writes `key`, or
   * an unknown key, on the namespace object. A keyed write placed before
   * `after`, a whole-object replacement, reached the replaced object.
   */
  #exportAliasOwnsKey(
    namespaceId: string,
    key: string,
    after?: t.Node,
  ): boolean {
    for (const [bindingId, alias] of this.#exportAliases) {
      if (alias !== namespaceId || this.#moduleBindings.has(bindingId))
        continue;
      const group = this.#bindingAliasGroup(bindingId);
      if (this.#mutatedAliasGroups.has(group)) return true;
      for (const member of group) {
        if (this.#exportAliases.has(member)) continue;
        if (this.#mutated.has(member)) return true;
        if (
          this.#bindingWrites(member, true).some(
            (write) =>
              write.path.length > 0 &&
              write.path[0] === key &&
              (after === undefined ||
                (write.site.start ?? -1) >= (after.start ?? -1)),
          )
        )
          return true;
      }
    }
    return false;
  }

  #bindingWrites(
    bindingId: string,
    includeEnumeration = false,
  ): readonly PropertyWrite[] {
    const own = this.#writes.get(bindingId) ?? [];
    const group = this.#bindingAliasGroups.get(bindingId);
    const shared =
      group === undefined ? [] : (this.#aliasMemberWrites.get(group) ?? []);
    const writes =
      own.length === 0
        ? shared
        : shared.length === 0
          ? own
          : [...own, ...shared].sort(
              (left, right) =>
                (left.site.start ?? -1) - (right.site.start ?? -1),
            );
    return includeEnumeration
      ? writes
      : writes.filter(
          (write) =>
            write.enumeration.kind !== "define" ||
            !write.enumeration.preservesValue ||
            // Nested descriptor changes invalidate the containing object;
            // its member inventory cannot retain the original descriptor.
            write.path.length !== 1,
        );
  }

  #bindingMutated(bindingId: string): boolean {
    if (this.#mutated.has(bindingId)) return true;
    const group = this.#bindingAliasGroups.get(bindingId);
    return group !== undefined && this.#mutatedAliasGroups.has(group);
  }

  #invalidateBootstrapTable(
    tableAliases: ReadonlySet<string>,
    modules: Map<string, SymbolicValue>,
  ): void {
    let invalidateAll = false;
    const invalidSlots = new Set<string>();
    for (const bindingId of tableAliases) {
      if (this.#bindingMutated(bindingId)) invalidateAll = true;
      for (const definition of this.state.bindingsById.get(bindingId)
        ?.definitions ?? [])
        if (definition.kind === "assignment") invalidateAll = true;
      for (const write of this.#bindingWrites(bindingId)) {
        if (write.path.length === 0) invalidateAll = true;
        else invalidSlots.add(write.path[0]!);
      }
    }
    if (invalidateAll) modules.clear();
    else for (const key of invalidSlots) modules.delete(key);
  }

  #indexWriteSite(target: t.Node, site: t.Node): void {
    const direct = unwrapJavaScriptExpression(target).node;
    if (
      (t.isIdentifier(direct) || t.isMemberExpression(direct)) &&
      !t.isForOfStatement(site) &&
      !t.isForInStatement(site)
    ) {
      // Retain the operator so stored writes use the same result semantics as
      // inline assignments, rather than treating every write as its RHS.
      this.#indexWrite(direct, site, site);
      return;
    }
    for (const leaf of semanticWriteTargets(target))
      this.#indexWrite(leaf, site, site, { exact: false });
  }

  #indexWrite(
    target: t.Node,
    value: t.Node,
    site: t.Node,
    options: {
      readonly exact?: boolean;
      readonly member?: string | null;
      readonly enumeration?: PropertyWrite["enumeration"];
    } = {},
  ): void {
    const path: string[] =
      typeof options.member === "string" ? [options.member] : [];
    let root = unwrapJavaScriptExpression(target).node;
    let dynamic = options.exact === false || options.member === null;
    while (t.isMemberExpression(root) || t.isOptionalMemberExpression(root)) {
      const key = semanticStaticPropertyKey(root.property, root.computed);
      if (key === null) dynamic = true;
      else path.unshift(key);
      root = unwrapJavaScriptExpression(root.object).node;
    }
    if (dynamic && t.isIdentifier(root)) {
      this.#invalidateDynamicMembers(root);
      return;
    }
    if (t.isIdentifier(root))
      this.#addWrite(root, path, value, site, options.enumeration);
  }

  #invalidateDynamicMembers(root: t.Identifier): void {
    const binding = resolveSemanticBindingState(this.state, root, root.name);
    if (binding === undefined) return;
    const alias = this.#exportAliases.get(binding.bindingId);
    if (alias === undefined && this.#sharesInitialAliases(binding, root))
      this.#mutatedAliasGroups.add(this.#bindingAliasGroup(binding.bindingId));
    else this.#mutated.add(alias ?? binding.bindingId);
  }

  #addWrite(
    root: t.Identifier,
    path: readonly string[],
    value: t.Node,
    site: t.Node,
    enumeration?: PropertyWrite["enumeration"],
    getter = false,
  ): void {
    const binding = resolveSemanticBindingState(this.state, root, root.name);
    if (!binding) return;
    const alias = this.#exportAliases.get(binding.bindingId);
    if (
      alias &&
      this.#moduleBindings.has(binding.bindingId) &&
      path.length === 0
    ) {
      this.#mutated.add(alias);
      return;
    }
    if (this.#moduleBindings.has(binding.bindingId) && path[0] !== "exports")
      return;
    const selected = this.#moduleBindings.has(binding.bindingId)
      ? path.slice(1)
      : path;
    if (alias) {
      const owner = this.#namespaceOwners.get(alias);
      for (
        let parent = this.state.parentsByNode.get(site);
        parent && parent !== owner;
        parent = this.state.parentsByNode.get(parent)
      ) {
        if (
          t.isFunction(parent) ||
          t.isIfStatement(parent) ||
          t.isConditionalExpression(parent) ||
          t.isLogicalExpression(parent) ||
          t.isLoop(parent) ||
          t.isSwitchCase(parent) ||
          t.isTryStatement(parent)
        ) {
          if (selected.length === 0) this.#mutated.add(alias);
          else this.#unsafeExports.add(`${alias}:${selected[0] ?? ""}`);
          return;
        }
      }
    }
    const exportValueReceiver =
      alias !== undefined &&
      selected.length === 0 &&
      t.isAssignmentExpression(value, { operator: "=" })
        ? this.#exportValueReceiver(value.right, alias)
        : undefined;
    const write = {
      path: selected,
      value,
      site,
      enumeration: enumeration ?? {
        kind: t.isUnaryExpression(site, { operator: "delete" })
          ? ("delete" as const)
          : t.isAssignmentExpression(site) &&
              ["&&=", "||=", "??="].includes(site.operator)
            ? ("conditional-set" as const)
            : t.isAssignmentExpression(site) || t.isUpdateExpression(site)
              ? ("set" as const)
              : ("unknown" as const),
      },
      ...(getter ? { getter } : {}),
      ...(alias === undefined
        ? {}
        : {
            exportReceiver: this.#moduleBindings.has(binding.bindingId)
              ? ("module" as const)
              : ("exports" as const),
          }),
      ...(exportValueReceiver === undefined ? {} : { exportValueReceiver }),
    };
    if (
      alias === undefined &&
      selected.length > 0 &&
      this.#sharesInitialAliases(binding, root)
    ) {
      const group = this.#bindingAliasGroup(binding.bindingId);
      appendToMapList(this.#aliasMemberWrites, group, write);
      return;
    }
    const key = alias ?? binding.bindingId;
    appendToMapList(this.#writes, key, write);
  }
}
