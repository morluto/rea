import * as t from "@babel/types";
import { addToMapSet } from "../addToMapSet.js";
import {
  unwrapJavaScriptExpression,
  semanticStaticPropertyKey,
  semanticFinalObjectProperty,
  semanticFinalObjectStringProperty,
} from "./javascriptAstValues.js";
import { range } from "./javascriptStaticAnalysisHelpers.js";
import type { JavaScriptSemanticReference } from "./javascriptSemanticIr.js";
import {
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptBindingIndex,
} from "./javascriptSemanticState.js";
import type {
  JavaScriptRpcEndpoint,
  JavaScriptRpcScan,
} from "./javascriptRpcEndpoint.js";

/**
 * Find source-body string values owned by a GraphQL Source-shaped literal.
 * A later duplicate or spread can make the effective `body` unknown, but the
 * earlier strings still belong to this object and must not become standalone
 * operation findings during the string scan.
 */
const graphqlSourceOwnership = (
  node: t.ObjectExpression,
):
  | {
      readonly bodies: readonly t.StringLiteral[];
      readonly objects: ReadonlySet<t.ObjectExpression>;
    }
  | undefined => {
  const bodies: t.StringLiteral[] = [];
  let hasLocationOffset = false;
  const visited = new Set<t.ObjectExpression>();
  const pending = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    for (const property of current.properties) {
      if (t.isObjectProperty(property)) {
        const key = semanticStaticPropertyKey(property.key, property.computed);
        if (key === "locationOffset") hasLocationOffset = true;
        else if (key === "body" && t.isStringLiteral(property.value))
          bodies.push(property.value);
      } else if (t.isSpreadElement(property)) {
        const spread = unwrapJavaScriptExpression(property.argument).node;
        if (t.isObjectExpression(spread)) pending.push(spread);
      }
    }
  }
  return hasLocationOffset && bodies.length > 0
    ? { bodies, objects: visited }
    : undefined;
};

const GRAPHQL_OPERATION_TYPES: ReadonlySet<string> = new Set([
  "query",
  "mutation",
  "subscription",
]);

const isGraphqlIgnoredCharacter = (character: string): boolean =>
  character === "," ||
  character === "\uFEFF" ||
  character === "\t" ||
  character === " " ||
  character === "\n" ||
  character === "\r";

const skipGraphqlIgnored = (text: string, start: number): number => {
  const limit = text.length;
  let index = start;
  while (index < limit) {
    const character = text.charAt(index);
    if (isGraphqlIgnoredCharacter(character)) index += 1;
    else if (character === "#") {
      while (index < limit && !/[\n\r]/u.test(text.charAt(index))) index += 1;
    } else break;
  }
  return index;
};

const HEX = String.raw`[\dA-Fa-f]`;
const SCALAR_HEX = `(?:[\\dA-Ca-cEFef]${HEX}{3}|[Dd][0-7]${HEX}{2})`;
const SURROGATE_PAIR = String.raw`[Dd][89ABab]${HEX}{2}\\u[Dd][C-Fc-f]${HEX}{2}`;
const CODE_POINT = `(?=${HEX}{1,8}\\})0*(?:${HEX}{1,3}|${SCALAR_HEX}|(?:[1-9A-Fa-f]|10)${HEX}{4})`;
const GRAPHQL_ESCAPE = new RegExp(
  String.raw`\\(?:["\\/bfnrt]|u(?:${SCALAR_HEX}|${SURROGATE_PAIR}|\{${CODE_POINT}\}))`,
  "uy",
);
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

const graphqlStringEnd = (text: string, start: number): number | undefined => {
  if (text.startsWith('"""', start)) {
    let close = text.indexOf('"""', start + 3);
    while (close !== -1 && text.charAt(close - 1) === "\\")
      close = text.indexOf('"""', close + 3);
    return close === -1 ? undefined : close + 3;
  }
  let index = start + 1;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === '"') return index + 1;
    if (character === "\n" || character === "\r") return undefined;
    if (character === "\\") {
      GRAPHQL_ESCAPE.lastIndex = index;
      if (!GRAPHQL_ESCAPE.test(text)) return undefined;
      index = GRAPHQL_ESCAPE.lastIndex;
    } else index += 1;
  }
  return undefined;
};

const skipGraphqlDescription = (text: string, start: number): number => {
  const index = skipGraphqlIgnored(text, start);
  if (text.charAt(index) !== '"') return index;
  const end = graphqlStringEnd(text, index);
  return end === undefined || UNPAIRED_SURROGATE.test(text.slice(index, end))
    ? index
    : skipGraphqlIgnored(text, end);
};

const graphqlNameAt = (
  text: string,
  index: number,
): { readonly value: string; readonly end: number } | undefined => {
  const name = /^[_A-Za-z][_0-9A-Za-z]*/u.exec(text.slice(index))?.[0];
  return name === undefined
    ? undefined
    : { value: name, end: index + name.length };
};

const graphqlSelectionAt = (text: string, start: number): boolean => {
  let index = skipGraphqlIgnored(text, start);
  for (;;) {
    if (graphqlNameAt(text, index) !== undefined) return true;
    if (!text.startsWith("...", index)) return false;
    index = skipGraphqlIgnored(text, index + 3);
    const fragment = graphqlNameAt(text, index);
    if (fragment !== undefined)
      return (
        fragment.value !== "on" ||
        graphqlNameAt(text, skipGraphqlIgnored(text, fragment.end)) !==
          undefined
      );
    if (text.charAt(index) === "@")
      return (
        graphqlNameAt(text, skipGraphqlIgnored(text, index + 1)) !== undefined
      );
    if (text.charAt(index) !== "{") return false;
    index = skipGraphqlIgnored(text, index + 1);
  }
};

const graphqlParenthesisEnd = (
  text: string,
  start: number,
): number | undefined => {
  let depth = 1;
  let index = start + 1;
  while (index < text.length) {
    index = skipGraphqlIgnored(text, index);
    if (text.charAt(index) === '"') {
      const end = graphqlStringEnd(text, index);
      if (end === undefined) return undefined;
      index = end;
    } else {
      if (text.charAt(index) === "(") depth += 1;
      else if (text.charAt(index) === ")" && (depth -= 1) === 0)
        return index + 1;
      index += 1;
    }
  }
  return undefined;
};

const graphqlDirectivesEnd = (
  text: string,
  start: number,
): number | undefined => {
  let index = start;
  while (text.charAt(index) === "@") {
    const directive = graphqlNameAt(text, skipGraphqlIgnored(text, index + 1));
    if (directive === undefined) return undefined;
    index = skipGraphqlIgnored(text, directive.end);
    if (text.charAt(index) === "(") {
      const end = graphqlParenthesisEnd(text, index);
      if (end === undefined) return undefined;
      index = skipGraphqlIgnored(text, end);
    }
  }
  return index;
};

const graphqlOperationFromText = (
  text: string,
): JavaScriptRpcEndpoint | undefined => {
  const type = graphqlNameAt(text, skipGraphqlDescription(text, 0));
  if (type === undefined || !GRAPHQL_OPERATION_TYPES.has(type.value))
    return undefined;
  const name = graphqlNameAt(text, skipGraphqlIgnored(text, type.end));
  if (name === undefined) return undefined;
  let index = skipGraphqlIgnored(text, name.end);
  if (text.charAt(index) === "(") {
    if (text.charAt(skipGraphqlDescription(text, index + 1)) !== "$")
      return undefined;
    const end = graphqlParenthesisEnd(text, index);
    if (end === undefined) return undefined;
    index = skipGraphqlIgnored(text, end);
  }
  const directivesEnd = graphqlDirectivesEnd(text, index);
  if (directivesEnd === undefined) return undefined;
  index = directivesEnd;
  if (text.charAt(index) !== "{" || !graphqlSelectionAt(text, index + 1))
    return undefined;
  return { value: name.value, mechanism: `graphql:${type.value}` };
};

const graphqlOperationFromDocumentNode = (
  node: t.ObjectExpression,
): JavaScriptRpcEndpoint | undefined => {
  if (semanticFinalObjectStringProperty(node, "kind") !== "OperationDefinition")
    return undefined;
  const type = semanticFinalObjectStringProperty(node, "operation");
  if (type === undefined || !GRAPHQL_OPERATION_TYPES.has(type))
    return undefined;
  const name = semanticFinalObjectProperty(node, "name");
  if (
    !t.isObjectExpression(name) ||
    semanticFinalObjectStringProperty(name, "kind") !== "Name"
  )
    return undefined;
  const value = semanticFinalObjectStringProperty(name, "value");
  if (value === undefined) return undefined;
  return graphqlNameAt(value, 0)?.end === value.length
    ? { value, mechanism: `graphql:${type}` }
    : undefined;
};

interface GraphqlSourceDependency {
  readonly bindingId: string;
  readonly name: string;
  readonly location?: JavaScriptSemanticReference["location"];
}

interface GraphqlSourceCopy {
  readonly source: t.ObjectExpression;
  readonly dependencies: readonly GraphqlSourceDependency[];
  readonly operations: readonly JavaScriptRpcEndpoint[];
}

const graphqlPrivateBinding = (
  node: t.Identifier,
  state: JavaScriptSemanticAnalysisState,
  sourceType: t.Program["sourceType"],
) => {
  const binding = resolveSemanticBindingState(state, node, node.name);
  if (binding === undefined || binding.mutable) return undefined;
  const scope = state.scopesById.get(binding.scopeId);
  if (
    scope === undefined ||
    (scope.kind === "program" && sourceType !== "module")
  )
    return undefined;
  const initializer = semanticStableInitializer(binding, state);
  if (initializer?.projection.length !== 0) return undefined;
  const declaration = state.parentsByNode.get(initializer.node);
  const statement = t.isVariableDeclarator(declaration)
    ? state.parentsByNode.get(declaration)
    : undefined;
  return t.isVariableDeclaration(statement) &&
    !t.isExportNamedDeclaration(state.parentsByNode.get(statement))
    ? { binding, initializer }
    : undefined;
};

const graphqlSourceObjectValue = (
  node: t.Node | undefined,
  index: JavaScriptBindingIndex,
  dependencies: GraphqlSourceDependency[],
): t.ObjectExpression | undefined => {
  if (node === undefined) return undefined;
  const state = index.bindings;
  const visited = new Set<t.Node>();
  while (node !== undefined && !visited.has(node)) {
    visited.add(node);
    node = unwrapJavaScriptExpression(node).node;
    if (t.isObjectExpression(node)) return node;
    if (!t.isIdentifier(node)) return undefined;
    const owner = graphqlPrivateBinding(node, state, index.sourceType);
    if (owner === undefined) return undefined;
    const { binding, initializer } = owner;
    if (
      initializer.node.end == null ||
      node.start == null ||
      node.loc == null ||
      initializer.node.end > node.start
    )
      return undefined;
    dependencies.push({
      bindingId: binding.bindingId,
      name: binding.name,
      location: range(node),
    });
    node = initializer.node;
  }
  return undefined;
};

const graphqlDocumentSource = (
  node: t.ObjectExpression,
  location: t.Node,
  index: JavaScriptBindingIndex,
): Omit<GraphqlSourceCopy, "operations"> | undefined => {
  const dependencies: GraphqlSourceDependency[] = [];
  const loc = graphqlSourceObjectValue(location, index, dependencies);
  if (loc === undefined) return undefined;
  const source = graphqlSourceObjectValue(
    semanticFinalObjectProperty(loc, "source"),
    index,
    dependencies,
  );
  return source !== undefined &&
    graphqlContainerOwnership(node, index, dependencies)
    ? { source, dependencies }
    : undefined;
};

const graphqlContainerOwnership = (
  document: t.ObjectExpression,
  index: JavaScriptBindingIndex,
  dependencies: GraphqlSourceDependency[],
): boolean => {
  const state = index.bindings;
  let node: t.Node = document;
  for (;;) {
    const parent = state.parentsByNode.get(node);
    if (parent === undefined) return false;
    if (t.isObjectProperty(parent) && parent.value === node) {
      const object = state.parentsByNode.get(parent);
      if (!t.isObjectExpression(object)) return false;
      node = object;
    } else if (
      t.isArrayExpression(parent) ||
      unwrapJavaScriptExpression(parent).node === node
    )
      node = parent;
    else if (t.isExpressionStatement(parent)) return true;
    else if (t.isVariableDeclarator(parent) && parent.init === node) {
      if (!t.isIdentifier(parent.id)) return false;
      const owner = graphqlPrivateBinding(parent.id, state, index.sourceType);
      if (owner?.initializer.node !== node) return false;
      const { binding } = owner;
      dependencies.push({ bindingId: binding.bindingId, name: binding.name });
      return true;
    } else return false;
  }
};

const graphqlDocumentOperations = (
  node: t.ObjectExpression,
  operation: JavaScriptRpcEndpoint | undefined,
): readonly JavaScriptRpcEndpoint[] => {
  if (operation !== undefined) return [operation];
  if (semanticFinalObjectStringProperty(node, "kind") !== "Document") return [];
  const definitions = semanticFinalObjectProperty(node, "definitions");
  return t.isArrayExpression(definitions)
    ? definitions.elements.flatMap((definition) => {
        const recovered = t.isObjectExpression(definition)
          ? graphqlOperationFromDocumentNode(definition)
          : undefined;
        return recovered === undefined ? [] : [recovered];
      })
    : [];
};

const graphqlOperationKey = (operation: JavaScriptRpcEndpoint): string =>
  `${operation.mechanism}:${operation.value}`;

interface GraphqlSourceReferenceIndex {
  readonly allowed: Map<string, Set<string>>;
  readonly neighbors: Map<string, Set<string>>;
  readonly byName: Map<string, Set<string>>;
}

function* graphqlSourceReferenceIndexSteps(
  copies: readonly GraphqlSourceCopy[],
): Generator<void, GraphqlSourceReferenceIndex> {
  const allowed = new Map<string, Set<string>>();
  const neighbors = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  let examined = 0;
  for (const { dependencies } of copies) {
    const first = dependencies[0]?.bindingId;
    for (const { bindingId, name, location } of dependencies) {
      if (++examined % 1024 === 0) yield;
      const sites = allowed.get(bindingId) ?? new Set<string>();
      if (location !== undefined) sites.add(JSON.stringify(location));
      allowed.set(bindingId, sites);
      addToMapSet(byName, name, bindingId);
      if (first === undefined || first === bindingId) continue;
      addToMapSet(neighbors, first, bindingId);
      addToMapSet(neighbors, bindingId, first);
    }
  }
  return { allowed, neighbors, byName };
}

function* uncertainGraphqlSourceBindingsSteps(
  index: GraphqlSourceReferenceIndex,
  references: readonly JavaScriptSemanticReference[],
): Generator<void, ReadonlySet<string>> {
  const { allowed, neighbors, byName } = index;
  const uncertain = new Set<string>();
  let examined = 0;
  for (const reference of references) {
    if (++examined % 1024 === 0) yield;
    if (reference.name === "eval") return new Set(allowed.keys());
    if (reference.bindingId !== null) {
      const sites = allowed.get(reference.bindingId);
      if (
        sites !== undefined &&
        (reference.role !== "read" ||
          !sites.has(JSON.stringify(reference.location)))
      )
        uncertain.add(reference.bindingId);
    } else if (
      reference.resolution === "unknown" ||
      reference.resolution === "ambiguous"
    )
      for (const bindingId of byName.get(reference.name) ?? [])
        uncertain.add(bindingId);
  }
  const pending = [...uncertain];
  for (
    let bindingId = pending.pop();
    bindingId !== undefined;
    bindingId = pending.pop()
  )
    for (const neighbor of neighbors.get(bindingId) ?? []) {
      if (++examined % 1024 === 0) yield;
      if (!uncertain.has(neighbor)) {
        uncertain.add(neighbor);
        pending.push(neighbor);
      }
    }
  return uncertain;
}

function* provenGraphqlSourceCopiesSteps(
  copies: readonly GraphqlSourceCopy[],
  references: readonly JavaScriptSemanticReference[],
): Generator<GraphqlSourceCopy | void, void> {
  const index = yield* graphqlSourceReferenceIndexSteps(copies);
  const uncertain = yield* uncertainGraphqlSourceBindingsSteps(
    index,
    references,
  );
  for (const copy of copies)
    yield copy.dependencies.every(({ bindingId }) => !uncertain.has(bindingId))
      ? copy
      : undefined;
}

const graphqlOperationFromTemplate = (
  node: t.TemplateLiteral,
): JavaScriptRpcEndpoint | undefined => {
  for (const quasi of node.quasis) {
    const cooked = quasi.value.cooked;
    if (cooked === undefined || cooked === null) return undefined;
    if (skipGraphqlIgnored(cooked, 0) === cooked.length) continue;
    return graphqlOperationFromText(cooked);
  }
  return undefined;
};

export const createJavaScriptGraphqlScan = (
  index: JavaScriptBindingIndex,
): JavaScriptRpcScan => {
  const bodies = new WeakSet<t.Node>();
  const ownedSources = new WeakSet<t.ObjectExpression>();
  const copied = new WeakMap<t.ObjectExpression, Set<string>>();
  const copies: GraphqlSourceCopy[] = [];
  const sources: {
    readonly source: t.ObjectExpression;
    readonly node: t.StringLiteral;
    readonly operation: JavaScriptRpcEndpoint;
  }[] = [];
  const retainCopy = ({ source, operations }: GraphqlSourceCopy) => {
    const keys = copied.get(source) ?? new Set<string>();
    for (const operation of operations)
      keys.add(graphqlOperationKey(operation));
    copied.set(source, keys);
  };
  return {
    inspect: (node: t.Node): JavaScriptRpcEndpoint | undefined => {
      if (t.isStringLiteral(node))
        return bodies.has(node)
          ? undefined
          : graphqlOperationFromText(node.value);
      if (t.isTemplateLiteral(node)) return graphqlOperationFromTemplate(node);
      if (!t.isObjectExpression(node)) return undefined;
      const operation = graphqlOperationFromDocumentNode(node);
      const location = semanticFinalObjectProperty(node, "loc");
      if (location !== undefined) {
        const operations = graphqlDocumentOperations(node, operation);
        const source =
          operations.length === 0
            ? undefined
            : graphqlDocumentSource(node, location, index);
        if (source !== undefined) {
          copies.push({ ...source, operations });
        }
      }
      const owned = ownedSources.has(node)
        ? undefined
        : graphqlSourceOwnership(node);
      if (owned !== undefined) {
        for (const body of owned.bodies) bodies.add(body);
        for (const object of owned.objects) ownedSources.add(object);
        const body = semanticFinalObjectProperty(node, "body");
        const recovered = t.isStringLiteral(body)
          ? graphqlOperationFromText(body.value)
          : undefined;
        if (t.isStringLiteral(body) && recovered !== undefined)
          sources.push({ source: node, node: body, operation: recovered });
      }
      return operation;
    },
    *finish() {
      if (sources.length > 0 && copies.length > 0) {
        const references = yield* index.referencesSteps();
        for (const copy of provenGraphqlSourceCopiesSteps(copies, references)) {
          if (copy !== undefined) retainCopy(copy);
          yield;
        }
      }
      for (const { source, node, operation } of sources)
        yield copied.get(source)?.has(graphqlOperationKey(operation))
          ? undefined
          : { node, ...operation };
      sources.length = 0;
      copies.length = 0;
    },
  };
};
