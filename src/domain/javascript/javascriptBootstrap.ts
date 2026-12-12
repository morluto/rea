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

/**
 * Whether a loader call in the bootstrap body runs at startup, given its
 * ancestors from the body or one of its statements. A call in another function
 * runs only when that function is called. Webpack runs an entry that waits for
 * split chunks in a `loader.O(result, chunkIds, fn)` (onChunksLoaded) callback,
 * and some targets run startup inside the `loader.x = fn` startup function.
 */
export const runsAtBootstrapStartup = (
  ancestors: readonly t.Node[],
  loaderBindingIds: ReadonlySet<string>,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  ancestors.every((node, index) => {
    if (!t.isFunction(node)) return true;
    const parent = ancestors[index - 1];
    const wrapper =
      t.isCallExpression(parent) && parent.arguments[2] === node
        ? { member: parent.callee, key: "O" }
        : t.isAssignmentExpression(parent, { operator: "=" }) &&
            parent.right === node
          ? { member: parent.left, key: "x" }
          : undefined;
    return (
      wrapper !== undefined &&
      t.isMemberExpression(wrapper.member) &&
      t.isIdentifier(wrapper.member.object) &&
      loaderBindingIds.has(
        identifierBindingId(state, wrapper.member.object) ?? "",
      ) &&
      semanticStaticPropertyKey(
        wrapper.member.property,
        wrapper.member.computed,
      ) === wrapper.key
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
