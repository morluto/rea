import * as t from "@babel/types";

import {
  javascriptBootstrapStartup,
  type JavaScriptBootstrap,
  type JavaScriptBootstrapStartup,
} from "./javascriptBootstrapStartup.js";
import { semanticStaticPropertyKey } from "./javascriptAstValues.js";
import { isUnmodifiedGlobalReference } from "./javascriptSemanticGlobalReference.js";
import { semanticIdentifierRole } from "./javascriptSemanticProjection.js";
import {
  identifierBindingId,
  semanticResolutionBlocked,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";
import { traverseJavaScriptValueAst } from "./javascriptSemanticTraversal.js";
import {
  argumentValue,
  moduleFactory,
  modulePropertyName,
} from "./javascriptStaticAnalysisHelpers.js";

type Factory = NonNullable<ReturnType<typeof moduleFactory>>;

interface RuntimeUse {
  readonly key: string | null;
  readonly hoisted: boolean;
  readonly unconditional: boolean;
}

export const modulesCachedBeforeInstallers = (
  bootstrap: JavaScriptBootstrap,
  loader: {
    readonly declaration: t.FunctionDeclaration;
    readonly cacheId: string | undefined;
  },
  loaderIds: ReadonlySet<string>,
  state: JavaScriptSemanticAnalysisState,
): ReadonlySet<string> => {
  if (
    loader.cacheId === undefined ||
    !returnsCachedExports(loader.declaration, loader.cacheId, state)
  )
    return new Set();
  const startup = javascriptBootstrapStartup(bootstrap, state);
  if (startup === undefined) return new Set();
  const loads = new StartupLoads(bootstrap, startup, loaderIds, state);
  loads.load(startup.entry);
  return loads.cached;
};

const returnsCachedExports = (
  loader: t.FunctionDeclaration,
  cacheId: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const [declaration, guard] = loader.body.body;
  if (!t.isVariableDeclaration(declaration) || !t.isIfStatement(guard))
    return false;
  const bindingOf = (node: t.Node | null | undefined): string | undefined =>
    t.isIdentifier(node) ? identifierBindingId(state, node) : undefined;
  const [declarator] = declaration.declarations;
  const slot = declarator?.init;
  const cached = bindingOf(declarator?.id);
  return (
    cached !== undefined &&
    state.bindingsById.get(cached)?.definitions.length === 1 &&
    t.isMemberExpression(slot) &&
    slot.computed &&
    bindingOf(slot.object) === cacheId &&
    bindingOf(slot.property) !== undefined &&
    bindingOf(slot.property) === bindingOf(loader.params[0]) &&
    testsDefined(guard.test, cached, state) &&
    returnsExportsOf(guard.consequent, cached, state) &&
    !evictsEntries(loader, state)
  );
};

const testsDefined = (
  test: t.Expression,
  bindingId: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (!t.isBinaryExpression(test, { operator: "!==" })) return false;
  const isBinding = (node: t.Node): boolean =>
    t.isIdentifier(node) && identifierBindingId(state, node) === bindingId;
  const isUndefined = (node: t.Node): boolean =>
    t.isUnaryExpression(node, { operator: "void" })
      ? t.isLiteral(node.argument)
      : isUnmodifiedGlobalReference(node, state, ["undefined"]);
  return (
    (isBinding(test.left) && isUndefined(test.right)) ||
    (isUndefined(test.left) && isBinding(test.right))
  );
};

const returnsExportsOf = (
  consequent: t.Statement,
  bindingId: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const statement =
    t.isBlockStatement(consequent) && consequent.body.length === 1
      ? consequent.body[0]
      : consequent;
  const value = t.isReturnStatement(statement) ? statement.argument : undefined;
  return (
    t.isMemberExpression(value) &&
    t.isIdentifier(value.object) &&
    identifierBindingId(state, value.object) === bindingId &&
    semanticStaticPropertyKey(value.property, value.computed) === "exports"
  );
};

const evictsEntries = (
  loader: t.FunctionDeclaration,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  let evicts = false;
  traverseJavaScriptValueAst(loader.body, state.erasedSyntaxNodes, {
    skip: () => evicts,
    enter: (node) => {
      evicts = t.isUnaryExpression(node, { operator: "delete" });
    },
  });
  return evicts;
};

class StartupLoads {
  readonly cached = new Set<string>();
  private readonly loading = new Set<string>();
  private readonly installerFree = new Set<string>();
  private readonly factories = new Map<string, Factory | null>();
  private readonly uses = new Map<Factory, readonly RuntimeUse[]>();
  private readonly helpers = new Map<string, boolean>();
  private readonly names: ReadonlySet<string>;

  constructor(
    bootstrap: JavaScriptBootstrap,
    private readonly startup: JavaScriptBootstrapStartup,
    private readonly loaderIds: ReadonlySet<string>,
    private readonly state: JavaScriptSemanticAnalysisState,
  ) {
    for (const property of bootstrap.table.properties) {
      const key = modulePropertyName(property);
      this.factories.set(
        key,
        this.factories.has(key) ? null : (moduleFactory(property) ?? null),
      );
    }
    this.names = new Set([
      "arguments",
      "eval",
      ...[...loaderIds, ...startup.runtimeBindingIds].flatMap(
        (id) => state.bindingsById.get(id)?.name ?? [],
      ),
    ]);
  }

  load(key: string): boolean {
    if (this.cached.has(key) || this.loading.has(key)) return true;
    const factory = this.factories.get(key);
    if (factory === undefined || factory === null) return false;
    const uses = this.runtimeUses(factory);
    if (uses === null) return false;
    this.loading.add(key);
    const completed =
      uses.every((use) => !use.hoisted || this.isInstallerFree(use.key)) &&
      uses.every((use) =>
        use.unconditional && use.key !== null
          ? this.load(use.key)
          : this.isInstallerFree(use.key),
      );
    if (completed) this.cached.add(key);
    return completed;
  }

  private isInstallerFree(first: string | null): boolean {
    const pending = [first];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const key = pending.pop();
      if (key === null || key === undefined) return false;
      if (
        visited.has(key) ||
        this.cached.has(key) ||
        this.loading.has(key) ||
        this.installerFree.has(key)
      )
        continue;
      visited.add(key);
      const factory = this.factories.get(key);
      const uses =
        factory === undefined || factory === null
          ? null
          : this.runtimeUses(factory);
      if (uses === null) return false;
      for (const use of uses) pending.push(use.key);
    }
    for (const key of visited) this.installerFree.add(key);
    return true;
  }

  private runtimeUses(factory: Factory): readonly RuntimeUse[] | null {
    if (factory.async || factory.generator) return null;
    const known = this.uses.get(factory);
    if (known !== undefined) return known;
    const uses: RuntimeUse[] = [];
    let mayExitEarly = false;
    traverseJavaScriptValueAst(factory, this.state.erasedSyntaxNodes, {
      enter: (node, parent, readAncestors) => {
        const exits = t.isReturnStatement(node) || t.isThrowStatement(node);
        const named = t.isIdentifier(node) && this.names.has(node.name);
        if (parent === null || (!exits && !named)) return;
        const ancestors = readAncestors();
        const outermost = ancestors.slice(1).find((node) => t.isFunction(node));
        const nested = outermost !== undefined;
        if (exits) {
          mayExitEarly ||= !nested;
          return;
        }
        if (!t.isIdentifier(node)) return;
        const key = this.runtimeUse(node, parent, ancestors);
        if (key === undefined) return;
        uses.push({
          key,
          hoisted: t.isFunctionDeclaration(outermost),
          unconditional:
            !nested && !mayExitEarly && runsUnconditionally(ancestors),
        });
      },
    });
    this.uses.set(factory, uses);
    return uses;
  }

  private runtimeUse(
    node: t.Identifier,
    parent: t.Node,
    ancestors: readonly t.Node[],
  ): string | null | undefined {
    if (semanticIdentifierRole(node, parent, () => ancestors) === null)
      return undefined;
    if (node.name === "eval") return null;
    if (node.name === "arguments")
      return readsFactoryArguments(ancestors) ? null : undefined;
    const id = identifierBindingId(this.state, node);
    if (id === undefined)
      return semanticResolutionBlocked(this.state, node, node.name)
        ? null
        : undefined;
    if (!this.loaderIds.has(id))
      return this.startup.runtimeBindingIds.has(id) ? null : undefined;
    if (t.isCallExpression(parent) && parent.callee === node)
      return parent.arguments.length === 1
        ? (argumentValue(parent.arguments[0]) ?? null)
        : null;
    return this.readsHelper(node, parent, ancestors.at(-2)) ? undefined : null;
  }

  private readsHelper(
    node: t.Identifier,
    parent: t.Node,
    outer: t.Node | undefined,
  ): boolean {
    if (!t.isMemberExpression(parent) || parent.object !== node) return false;
    const key = semanticStaticPropertyKey(parent.property, parent.computed);
    return (
      key !== null &&
      t.isCallExpression(outer) &&
      outer.callee === parent &&
      this.isSafeHelper(key)
    );
  }

  private isSafeHelper(key: string): boolean {
    const known = this.helpers.get(key);
    if (known !== undefined) return known;
    this.helpers.set(key, false);
    const helper = this.startup.helpers.get(key);
    if (helper === undefined || helper === null) return false;
    let safe = true;
    traverseJavaScriptValueAst(helper, this.state.erasedSyntaxNodes, {
      skip: () => !safe,
      enter: (node, parent, readAncestors) => {
        if (t.isThisExpression(node)) safe = false;
        if (!t.isIdentifier(node) || parent === null) return;
        if (!this.names.has(node.name)) return;
        const ancestors = readAncestors();
        const use = this.runtimeUse(node, parent, ancestors);
        const id = identifierBindingId(this.state, node);
        const local =
          id !== undefined &&
          !this.loaderIds.has(id) &&
          declaredWithin(helper, id, this.state);
        safe = use === undefined || local;
      },
    });
    this.helpers.set(key, safe);
    return safe;
  }
}

const readsFactoryArguments = (ancestors: readonly t.Node[]): boolean =>
  !ancestors
    .slice(1)
    .some((node) => t.isFunction(node) && !t.isArrowFunctionExpression(node));

const declaredWithin = (
  helper: t.Function,
  id: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  let declared = false;
  traverseJavaScriptValueAst(helper.body, state.erasedSyntaxNodes, {
    skip: () => declared,
    enter: (node) => {
      if (
        (t.isVariableDeclarator(node) || t.isFunctionDeclaration(node)) &&
        t.isIdentifier(node.id)
      )
        declared = identifierBindingId(state, node.id) === id;
    },
  });
  return declared;
};

const runsUnconditionally = (ancestors: readonly t.Node[]): boolean =>
  ancestors.slice(1).every((node, index, chain) => {
    const child = chain[index + 1];
    return (
      child === undefined ||
      t.isBlockStatement(node) ||
      t.isExpressionStatement(node) ||
      t.isVariableDeclaration(node) ||
      t.isVariableDeclarator(node) ||
      t.isSequenceExpression(node) ||
      t.isAssignmentExpression(node, { operator: "=" }) ||
      (t.isMemberExpression(node) && node.object === child) ||
      t.isCallExpression(node) ||
      t.isNewExpression(node)
    );
  });
