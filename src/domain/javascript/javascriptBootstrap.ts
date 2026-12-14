import * as t from "@babel/types";

import {
  semanticStaticPropertyKey,
  runtimeFunctionParameters,
} from "./javascriptAstValues.js";
import { moduleFactory } from "./javascriptStaticAnalysisHelpers.js";
import { isUnmodifiedGlobalReference } from "./javascriptSemanticGlobalReference.js";
import { traverseJavaScriptAst } from "./javascriptSemanticTraversal.js";
import {
  identifierBindingId,
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";

/** A literal module table dispatched by a standalone CommonJS-style runtime. */
interface JavaScriptBootstrap {
  readonly body: t.BlockStatement;
  readonly table: t.ObjectExpression;
  readonly loaderName: string;
  readonly loaderBindingId: string;
  readonly tableBindingId: string;
}

/** Recognize syntax, never invoke a bootstrap or infer it from variable names. */
export const javascriptBootstrapAt = (
  call: t.CallExpression,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptBootstrap | undefined => {
  if (
    (!t.isFunctionExpression(call.callee) &&
      !t.isArrowFunctionExpression(call.callee)) ||
    !t.isBlockStatement(call.callee.body) ||
    runtimeFunctionParameters(call.callee).length !== 0 ||
    call.arguments.length !== 0
  )
    return undefined;
  const body = call.callee.body;
  const tables = new Map<string, t.ObjectExpression>();
  for (const statement of body.body) {
    if (!t.isVariableDeclaration(statement)) continue;
    for (const declaration of statement.declarations) {
      if (
        t.isIdentifier(declaration.id) &&
        t.isObjectExpression(declaration.init) &&
        declaration.init.properties.length > 0 &&
        declaration.init.properties.every(
          (property) => moduleFactory(property) !== undefined,
        )
      ) {
        const binding = resolveSemanticBindingState(
          state,
          declaration.id,
          declaration.id.name,
        );
        if (
          binding !== undefined &&
          semanticStableInitializer(binding, state)?.node === declaration.init
        )
          tables.set(binding.bindingId, declaration.init);
      }
    }
  }
  if (tables.size === 0) return undefined;
  for (const loader of body.body) {
    if (
      !t.isFunctionDeclaration(loader) ||
      loader.id === null ||
      loader.id === undefined ||
      runtimeFunctionParameters(loader).length !== 1
    )
      continue;
    const parameter = runtimeFunctionParameters(loader)[0];
    if (!t.isIdentifier(parameter)) continue;
    const loaderName = loader.id.name;
    const loaderBindingId = identifierBindingId(state, loader.id);
    const parameterBindingId = identifierBindingId(state, parameter);
    if (loaderBindingId === undefined || parameterBindingId === undefined)
      continue;
    let tableBindingId: string | undefined;
    traverseJavaScriptAst(loader.body, {
      enter: (node, _parent, ancestors) => {
        if (
          !t.isCallExpression(node) ||
          ancestors().some((node) => t.isFunction(node))
        )
          return;
        const candidate = dispatchedTableBinding(
          node,
          loaderBindingId,
          parameterBindingId,
          state,
        );
        if (candidate !== undefined && tables.has(candidate))
          tableBindingId = candidate;
      },
    });
    const table =
      tableBindingId === undefined ? undefined : tables.get(tableBindingId);
    if (table !== undefined && tableBindingId !== undefined)
      return { body, table, loaderName, loaderBindingId, tableBindingId };
  }
  return undefined;
};

/** Yield directly evaluated values in statement order without entering branches or calls. */
function* startupExpressionValues(
  expression: t.Expression,
): Generator<t.Expression> {
  if (t.isSequenceExpression(expression)) {
    for (const value of expression.expressions)
      yield* startupExpressionValues(value);
  } else if (
    t.isAssignmentExpression(expression, { operator: "=" }) &&
    t.isIdentifier(expression.left)
  ) {
    yield* startupExpressionValues(expression.right);
  } else {
    yield expression;
  }
}

function* startupStatementValues(
  statement: t.Statement,
): Generator<t.Expression> {
  if (t.isExpressionStatement(statement)) {
    yield* startupExpressionValues(statement.expression);
  } else if (t.isVariableDeclaration(statement)) {
    for (const { init } of statement.declarations)
      if (init != null) yield* startupExpressionValues(init);
  }
}

const startupMemberBinding = (
  member: t.Node,
  key: string,
  state: JavaScriptSemanticAnalysisState,
): string | undefined =>
  t.isMemberExpression(member) &&
  t.isIdentifier(member.object) &&
  semanticStaticPropertyKey(member.property, member.computed) === key
    ? identifierBindingId(state, member.object)
    : undefined;

/**
 * Writes that may select each runtime member of a bootstrap loader, from the
 * shared identity-write scanner: assignment, delete, destructuring, and
 * Object/Reflect mutators.
 */
export type WebpackLoaderMemberWrites = ReadonlyMap<
  string,
  ReadonlySet<t.Node>
>;

/**
 * Webpack's startup chunk dependencies module replaces `x` with a wrapper that
 * calls the startup function it read before, or passes it to `.then` after
 * loading the startup chunks. Any other use of the saved function does not run it.
 */
const delegatesToStartup = (
  write: t.Node,
  binding: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (!t.isAssignmentExpression(write, { operator: "=" })) return false;
  const value = write.right;
  if (!t.isFunctionExpression(value) && !t.isArrowFunctionExpression(value))
    return false;
  const previous = (node: t.Node | undefined): boolean => {
    if (!t.isIdentifier(node)) return false;
    const initializer = semanticStableInitializer(
      resolveSemanticBindingState(state, node, node.name),
      state,
    )?.node;
    return (
      initializer !== undefined &&
      startupMemberBinding(initializer, "x", state) === binding
    );
  };
  // `loader.e(id)` or `Promise.all([...])` loads the chunks the startup needs.
  const loadsChunks = (node: t.Node): boolean =>
    t.isCallExpression(node) &&
    (startupMemberBinding(node.callee, "e", state) === binding ||
      isUnmodifiedGlobalReference(node.callee, state, ["Promise", "all"]));
  let delegates = false;
  traverseJavaScriptAst(value.body, {
    enter: (node, _parent, ancestors) => {
      if (
        !t.isCallExpression(node) ||
        ancestors().some((ancestor) => t.isFunction(ancestor))
      )
        return;
      const callee = node.callee;
      if (
        previous(callee) ||
        (node.arguments.length === 1 &&
          previous(node.arguments[0]) &&
          t.isMemberExpression(callee) &&
          semanticStaticPropertyKey(callee.property, callee.computed) ===
            "then" &&
          loadsChunks(callee.object))
      )
        delegates = true;
    },
  });
  return delegates;
};

/** A bootstrap loader's bindings and the writes that may select its members. */
export interface WebpackStartupLoader {
  readonly bindingIds: ReadonlySet<string>;
  readonly selectingWrites: () => WebpackLoaderMemberWrites;
}

/**
 * Accept `x` when every write that may select it installs this startup
 * function or delegates to the one it saved, and `O` when its only write may
 * install the runtime helper before the entry is queued.
 */
const keepsStartupMember = (
  wrapper: t.CallExpression | t.AssignmentExpression,
  binding: string,
  writes: ReadonlySet<t.Node>,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  t.isAssignmentExpression(wrapper)
    ? [...writes].every(
        (write) =>
          write === wrapper || delegatesToStartup(write, binding, state),
      )
    : writes.size <= 1 &&
      [...writes].every((write) => (write.end ?? 0) <= (wrapper.start ?? 0));

/**
 * Match the later startup dispatch in the same statement list: `loader.x()`
 * after `loader.x = startup`, or the `loader.O(result)` drain after
 * `loader.O(undefined, chunks, entry)`.
 */
const hasStartupDispatch = (
  wrapper: t.CallExpression | t.AssignmentExpression,
  loader: WebpackStartupLoader,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const [key, member] = t.isAssignmentExpression(wrapper)
    ? (["x", wrapper.left] as const)
    : (["O", wrapper.callee] as const);
  const binding = startupMemberBinding(member, key, state);
  if (binding === undefined || !loader.bindingIds.has(binding)) return false;
  let statement: t.Node | undefined = wrapper;
  while (statement !== undefined && !t.isStatement(statement))
    statement = state.parentsByNode.get(statement);
  if (!t.isStatement(statement)) return false;
  const block = state.parentsByNode.get(statement);
  if (!t.isBlockStatement(block)) return false;
  const index = block.body.indexOf(statement);
  if (index < 0) return false;
  const values = [...startupStatementValues(statement)];
  const wrapperIndex = values.indexOf(wrapper);
  if (wrapperIndex < 0) return false;
  const hasDispatch = (values: Iterable<t.Expression>): boolean => {
    for (const value of values)
      if (
        t.isCallExpression(value) &&
        startupMemberBinding(value.callee, key, state) === binding &&
        (key === "x" || value.arguments.length <= 1)
      )
        return true;
    return false;
  };
  // A minifier can join the registration and dispatch in one statement.
  // Later statements may install helpers or queue other startup entries.
  const dispatched =
    hasDispatch(values.slice(wrapperIndex + 1)) ||
    block.body
      .slice(index + 1)
      .some((later) => hasDispatch(startupStatementValues(later)));
  return (
    dispatched &&
    keepsStartupMember(
      wrapper,
      binding,
      loader.selectingWrites().get(key) ?? new Set(),
      state,
    )
  );
};

/** Match loader calls reached through directly evidenced Webpack startup dispatch. */
export const runsAtBootstrapStartup = (
  ancestors: readonly t.Node[],
  loader: WebpackStartupLoader,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  ancestors.every((node, index) => {
    if (!t.isFunction(node)) return true;
    const parent = ancestors[index - 1];
    return (
      ((t.isCallExpression(parent) && parent.arguments[2] === node) ||
        (t.isAssignmentExpression(parent, { operator: "=" }) &&
          parent.right === node)) &&
      hasStartupDispatch(parent, loader, state)
    );
  });

const dispatchedTableBinding = (
  call: t.CallExpression,
  loaderBindingId: string,
  keyBindingId: string,
  state: JavaScriptSemanticAnalysisState,
): string | undefined => {
  const member = call.callee;
  const viaCall =
    t.isMemberExpression(member) &&
    semanticStaticPropertyKey(member.property, member.computed) === "call";
  const dispatch =
    viaCall && t.isMemberExpression(member) ? member.object : member;
  if (
    !t.isMemberExpression(dispatch) ||
    !dispatch.computed ||
    !t.isIdentifier(dispatch.object) ||
    !t.isIdentifier(dispatch.property) ||
    identifierBindingId(state, dispatch.property) !== keyBindingId
  )
    return undefined;
  const args = viaCall ? call.arguments.slice(1) : call.arguments;
  const [module, exports, require] = args;
  if (
    args.length !== 3 ||
    !t.isIdentifier(module) ||
    identifierBindingId(state, module) === undefined ||
    !t.isMemberExpression(exports) ||
    !t.isIdentifier(exports.object) ||
    identifierBindingId(state, exports.object) !==
      identifierBindingId(state, module) ||
    semanticStaticPropertyKey(exports.property, exports.computed) !==
      "exports" ||
    !t.isIdentifier(require) ||
    identifierBindingId(state, require) !== loaderBindingId
  )
    return undefined;
  if (
    viaCall &&
    (!t.isNode(call.arguments[0]) ||
      !t.isNodesEquivalent(call.arguments[0], exports))
  )
    return undefined;
  return identifierBindingId(state, dispatch.object);
};
