import * as t from "@babel/types";

import {
  semanticStaticPropertyKey,
  runtimeFunctionParameters,
} from "./javascriptAstValues.js";
import { moduleFactory } from "./javascriptStaticAnalysisHelpers.js";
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

/** Return a directly evaluated value from a startup statement. */
const startupStatementValue = (
  statement: t.Node | undefined,
): t.Expression | undefined => {
  if (t.isVariableDeclaration(statement) && statement.declarations.length === 1)
    return statement.declarations[0]?.init ?? undefined;
  if (!t.isExpressionStatement(statement)) return undefined;
  const expression = statement.expression;
  return t.isAssignmentExpression(expression, { operator: "=" }) &&
    t.isIdentifier(expression.left)
    ? expression.right
    : expression;
};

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

/** Match a member of the loader that may be `key`, including dynamic keys. */
const mayBeStartupMember = (
  member: t.Node,
  key: string,
  binding: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (
    !t.isMemberExpression(member) ||
    !t.isIdentifier(member.object) ||
    identifierBindingId(state, member.object) !== binding
  )
    return false;
  const property = semanticStaticPropertyKey(member.property, member.computed);
  return property === null || property === key;
};

/**
 * Webpack's startup chunk dependencies module replaces `x` with a wrapper that
 * calls, or chains through `.then`, the startup function it read before.
 */
const delegatesToStartup = (
  value: t.Node,
  key: string,
  binding: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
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
      startupMemberBinding(initializer, key, state) === binding
    );
  };
  let delegates = false;
  traverseJavaScriptAst(value.body, {
    enter: (node, _parent, ancestors) => {
      if (
        t.isCallExpression(node) &&
        !ancestors().some((ancestor) => t.isFunction(ancestor)) &&
        (previous(node.callee) || node.arguments.some(previous))
      )
        delegates = true;
    },
  });
  return delegates;
};

/** Report whether a statement may replace or delete `key` or rebind the loader. */
const mayReplaceStartup = (
  statement: t.Node,
  key: string,
  binding: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  let replaces = false;
  traverseJavaScriptAst(statement, {
    enter: (node) => {
      if (t.isAssignmentExpression(node))
        replaces ||=
          (t.isIdentifier(node.left) &&
            identifierBindingId(state, node.left) === binding) ||
          (mayBeStartupMember(node.left, key, binding, state) &&
            !(
              node.operator === "=" &&
              delegatesToStartup(node.right, key, binding, state)
            ));
      else if (t.isUnaryExpression(node, { operator: "delete" }))
        replaces ||= mayBeStartupMember(node.argument, key, binding, state);
    },
  });
  return replaces;
};

/** Match the later startup dispatch in the same statement list. */
const hasStartupDispatch = (
  wrapper: t.CallExpression | t.AssignmentExpression,
  key: "x" | "O",
  member: t.Node,
  loaderBindingIds: ReadonlySet<string>,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const binding = startupMemberBinding(member, key, state);
  if (binding === undefined || !loaderBindingIds.has(binding)) return false;
  let statement: t.Node | undefined = wrapper;
  while (statement !== undefined && !t.isStatement(statement))
    statement = state.parentsByNode.get(statement);
  if (statement === undefined || startupStatementValue(statement) !== wrapper)
    return false;
  const block = state.parentsByNode.get(statement);
  if (!t.isBlockStatement(block) || !t.isStatement(statement)) return false;
  const index = block.body.indexOf(statement);
  if (index < 0) return false;
  // Webpack installs runtime helpers before the startup call and queues every
  // entry before one onChunksLoaded drain.
  for (const later of block.body.slice(index + 1)) {
    const dispatch = startupStatementValue(later);
    if (
      t.isCallExpression(dispatch) &&
      startupMemberBinding(dispatch.callee, key, state) === binding &&
      (key === "x" || dispatch.arguments.length <= 1)
    )
      return true;
    if (mayReplaceStartup(later, key, binding, state)) return false;
  }
  return false;
};

/** Match loader calls reached through directly evidenced Webpack startup dispatch. */
export const runsAtBootstrapStartup = (
  ancestors: readonly t.Node[],
  loaderBindingIds: ReadonlySet<string>,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  ancestors.every((node, index) => {
    if (!t.isFunction(node)) return true;
    const parent = ancestors[index - 1];
    if (t.isCallExpression(parent) && parent.arguments[2] === node)
      return hasStartupDispatch(
        parent,
        "O",
        parent.callee,
        loaderBindingIds,
        state,
      );
    if (
      t.isAssignmentExpression(parent, { operator: "=" }) &&
      parent.right === node
    )
      return hasStartupDispatch(
        parent,
        "x",
        parent.left,
        loaderBindingIds,
        state,
      );
    return false;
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
