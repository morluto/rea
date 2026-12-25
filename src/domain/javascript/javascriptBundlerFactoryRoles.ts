import * as t from "@babel/types";
import { javaScriptBindingIdentifiers } from "./javascriptSemanticTraversal.js";

import {
  runtimeFunctionParameters,
  semanticStaticPropertyKey,
} from "./javascriptAstValues.js";
import type { JavaScriptSemanticBindingState } from "./javascriptSemanticState.js";

export interface JavaScriptBundlerFactoryRoles {
  readonly module: t.Identifier | undefined;
  readonly exports: readonly t.Identifier[];
  readonly loader: t.Identifier | undefined;
  /**
   * Default expressions of role parameters and of `{exports: alias}` targets.
   * The convention always supplies the module, its exports object and the
   * loader, so these never run and yield no facts.
   */
  readonly unusedDefaults: ReadonlySet<t.Node>;
  readonly exact: boolean;
}

type FactoryRole = "module" | "exports" | "loader";

const roleOrder = (runtime: string): readonly FactoryRole[] =>
  runtime === "esbuild-commonjs"
    ? ["exports", "module"]
    : runtime.startsWith("esbuild-")
      ? []
      : ["module", "exports", "loader"];

export const javascriptBundlerFactoryRoles = (
  factory: t.Function,
  runtime: string,
): JavaScriptBundlerFactoryRoles => {
  const parameters = runtimeFunctionParameters(factory);
  const roles: {
    module: t.Identifier | undefined;
    exports: t.Identifier[];
    loader: t.Identifier | undefined;
  } = { module: undefined, exports: [], loader: undefined };
  const unusedDefaults = new Set<t.Node>();
  let exact = true;
  const bindingIdentifier = (node: t.Node): t.Identifier | undefined => {
    if (t.isIdentifier(node)) return node;
    if (t.isAssignmentPattern(node) && t.isIdentifier(node.left)) {
      unusedDefaults.add(node.right);
      return node.left;
    }
    return undefined;
  };
  for (const [index, role] of roleOrder(runtime).entries()) {
    const parameter = parameters[index];
    if (parameter === undefined) break;
    if (t.isRestElement(parameter)) {
      exact = false;
      break;
    }
    const pattern = t.isAssignmentPattern(parameter)
      ? parameter.left
      : parameter;
    if (t.isAssignmentPattern(parameter)) unusedDefaults.add(parameter.right);
    if (
      t.isIdentifier(pattern) &&
      (role !== "loader" || pattern === parameter)
    ) {
      if (boundLater(parameters, index, pattern.name)) continue;
      if (role === "exports") roles.exports.push(pattern);
      else roles[role] = pattern;
      continue;
    }
    if (role === "module" && t.isObjectPattern(pattern)) {
      if (!moduleExportsAliases(pattern, bindingIdentifier, roles.exports))
        exact = false;
      continue;
    }
    exact = false;
  }
  return { ...roles, unusedDefaults, exact };
};

const moduleExportsAliases = (
  pattern: t.ObjectPattern,
  bindingIdentifier: (node: t.Node) => t.Identifier | undefined,
  output: t.Identifier[],
): boolean => {
  for (const property of pattern.properties) {
    if (t.isRestElement(property)) return false;
    const key = semanticStaticPropertyKey(property.key, property.computed);
    if (key === null) return false;
    if (key !== "exports") continue;
    const alias = bindingIdentifier(property.value);
    if (alias === undefined) return false;
    output.push(alias);
  }
  return true;
};

const boundLater = (
  parameters: t.Function["params"],
  index: number,
  name: string,
): boolean =>
  parameters
    .slice(index + 1)
    .some((parameter) => javaScriptBindingIdentifiers(parameter).has(name));

/**
 * A role parameter's binding facts at entry. A default the convention never
 * runs is not a possible value, so write ordering must not see it either.
 */
export const withoutUnusedFactoryDefaults = (
  binding: JavaScriptSemanticBindingState,
  roles: Pick<JavaScriptBundlerFactoryRoles, "unusedDefaults">,
): JavaScriptSemanticBindingState => {
  const unused = ({
    node,
    assignment,
  }: JavaScriptSemanticBindingState["referenceInitializers"][number]) =>
    assignment !== true && roles.unusedDefaults.has(node);
  return binding.referenceInitializers.some(unused)
    ? {
        ...binding,
        referenceInitializers: binding.referenceInitializers.filter(
          (initializer) => !unused(initializer),
        ),
      }
    : binding;
};
