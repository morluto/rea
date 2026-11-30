import * as t from "@babel/types";

import {
  isObjectPrototypeSetter,
  javaScriptExpressionWrapperTarget,
  readExactJavaScriptLiteral,
  semanticStaticPropertyKey,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { semanticCallableResultExpressions } from "./javascriptSemanticCallableResults.js";
import {
  resolveLocalCallables,
  type LocalCallableResolution,
} from "./javascriptSemanticCallResolution.js";
import type { JavaScriptSemanticInstanceReceiver } from "./javascriptSemanticIr.js";
import { semanticIsNonRepeatingTopLevel } from "./javascriptSemanticMutationInitializers.js";
import {
  resolveSemanticBindingState,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
  type JavaScriptSemanticInitializer,
} from "./javascriptSemanticState.js";
import { createSemanticLexicalThisReceiver } from "./javascriptSemanticThisReceivers.js";
import { traverseJavaScriptValueAst } from "./javascriptSemanticTraversal.js";

type Constructor =
  | t.ClassDeclaration
  | t.ClassExpression
  | t.FunctionDeclaration
  | t.FunctionExpression;

interface InstanceFamily {
  readonly methods: Map<string, t.Node>;
  uncertainty?: string;
  methodUncertainty?: string;
  allocation?: t.NewExpression;
}

const isConstructor = (node: t.Node | undefined): node is Constructor =>
  t.isClass(node) ||
  ((t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) &&
    !node.async &&
    !node.generator);

const isMember = (
  node: t.Node | null | undefined,
): node is t.MemberExpression | t.OptionalMemberExpression =>
  t.isMemberExpression(node) || t.isOptionalMemberExpression(node);

const propertyKey = (node: t.MemberExpression | t.OptionalMemberExpression) =>
  semanticStaticPropertyKey(node.property, node.computed);

const mayReplaceReceiver = (constructor: Constructor): boolean => {
  const body = t.isClass(constructor)
    ? constructor.body.body.find(
        (member) => t.isClassMethod(member) && member.kind === "constructor",
      )
    : constructor;
  return (
    body !== undefined &&
    semanticCallableResultExpressions(body).some(({ node }) => {
      if (node === null) return false;
      const result = unwrapJavaScriptExpression(node).node;
      return (
        !t.isThisExpression(result) &&
        !t.isUnaryExpression(result, { operator: "void" }) &&
        !readExactJavaScriptLiteral(result).found
      );
    })
  );
};

/** Recover constructor-scoped source slots and qualify locally visible uses. */
export const createSemanticInstanceReceiver = (
  state: JavaScriptSemanticAnalysisState,
): ((node: t.ThisExpression) => JavaScriptSemanticInstanceReceiver) => {
  const lexicalReceiver = createSemanticLexicalThisReceiver(state);
  let index: ReturnType<typeof indexInstanceReceivers> | undefined;
  return (node) => {
    const { owner, side, boundary } = lexicalReceiver(node);
    if (side === "static" || owner === undefined)
      return { kind: "unresolved", reason: "no local instance receiver" };
    index ??= indexInstanceReceivers(state, lexicalReceiver);
    const constructor = index.prototypeMethods.get(owner) ?? owner;
    if (!isConstructor(constructor))
      return { kind: "unresolved", reason: "no local instance receiver" };
    const family = index.families.get(constructor);
    if (family === undefined)
      return { kind: "unresolved", reason: "no local instance receiver" };
    const rebindableMethod =
      owner !== constructor ||
      (t.isClassMethod(boundary) && boundary.kind === "method");
    const reason =
      family.uncertainty ??
      index.methodUncertainty.get(boundary ?? owner) ??
      (rebindableMethod ? family.methodUncertainty : undefined);
    return {
      kind: "instance",
      id: `instance:${constructor.start ?? -1}:${constructor.end ?? -1}`,
      ...(reason === undefined ? {} : { reason }),
    };
  };
};

const indexInstanceReceivers = (
  state: JavaScriptSemanticAnalysisState,
  lexicalReceiver: ReturnType<typeof createSemanticLexicalThisReceiver>,
) => {
  const families = new Map<Constructor, InstanceFamily>();
  const prototypeMethods = new Map<t.Node, Constructor>();
  const methodUncertainty = new Map<t.Node, string>();
  const definitions = new WeakSet<t.Node>();
  const allocations = new WeakMap<t.NewExpression, readonly Constructor[]>();
  const callableById = new Map(
    state.callables.map((callable) => [callable.callableId, callable]),
  );
  const bindingCache = new WeakMap<t.Identifier, LocalCallableResolution>();
  const seenInitializers = new Set<JavaScriptSemanticInitializer>();
  const constructorSelection = (node: t.Node) => {
    const { callableIds, complete } = resolveLocalCallables({
      node,
      state,
      callableById,
      bindingCache,
      seenInitializers,
    });
    const owners = callableIds
      .map((id) => state.callableNodesById.get(id))
      .filter(isConstructor);
    return {
      owners,
      complete: complete && owners.length === callableIds.length,
    };
  };
  const constructors = (node: t.Node) => constructorSelection(node).owners;
  const familyFor = (constructor: Constructor): InstanceFamily => {
    let family = families.get(constructor);
    if (family === undefined) {
      family = { methods: new Map() };
      if (mayReplaceReceiver(constructor))
        family.uncertainty =
          "the constructor may return a replacement receiver";
      families.set(constructor, family);
    }
    return family;
  };
  const methodNames = new Set<string>();
  const addMethod = (
    family: InstanceFamily,
    key: string | null,
    method: t.Node,
  ): void => {
    if (key === null || family.methods.has(key))
      family.uncertainty ??= "the instance method definition is ambiguous";
    if (key !== null) {
      family.methods.set(key, method);
      methodNames.add(key);
    }
  };
  const prototypeOwners = (node: t.Node): readonly Constructor[] => {
    node = unwrapJavaScriptExpression(node).node;
    return isMember(node) && propertyKey(node) === "prototype"
      ? constructors(node.object)
      : [];
  };
  const definePrototype = (node: t.AssignmentExpression): void => {
    const target = unwrapJavaScriptExpression(node.left).node;
    if (!isMember(target) || node.operator !== "=") return;
    const right = unwrapJavaScriptExpression(node.right).node;
    const replacement =
      propertyKey(target) === "prototype" && t.isObjectExpression(right);
    const prototype = replacement
      ? target
      : unwrapJavaScriptExpression(target.object).node;
    if (!isMember(prototype) || propertyKey(prototype) !== "prototype") return;
    if (!replacement && !t.isFunctionExpression(right)) return;
    const { owners, complete } = constructorSelection(prototype.object);
    if (owners.length === 0) return;
    definitions.add(target);
    for (const constructor of owners) {
      const family = familyFor(constructor);
      if (!complete || owners.length !== 1)
        family.uncertainty ??=
          "the prototype assignment has an uncertain owner";
      const method = (key: string | null, callable: t.Node): void => {
        addMethod(family, key, callable);
        if (owners.length === 1) prototypeMethods.set(callable, constructor);
      };
      if (replacement) {
        if (family.methods.size !== 0)
          family.uncertainty ??=
            "the source replaces an already populated prototype";
        for (const property of right.properties) {
          if (
            t.isSpreadElement(property) ||
            isObjectPrototypeSetter(property)
          ) {
            family.uncertainty ??=
              "the prototype has additional or inherited properties";
            continue;
          }
          const callable = t.isObjectMethod(property)
            ? property
            : unwrapJavaScriptExpression(property.value).node;
          if (t.isObjectMethod(callable) || t.isFunctionExpression(callable))
            method(
              semanticStaticPropertyKey(property.key, property.computed),
              callable,
            );
        }
      } else method(propertyKey(target), right);
    }
  };
  traverseJavaScriptValueAst(state.program, state.erasedSyntaxNodes, {
    enter(node) {
      if (t.isClass(node)) {
        const family = familyFor(node);
        if (node.superClass != null && !t.isNullLiteral(node.superClass)) {
          family.uncertainty ??= "the class has an inherited receiver";
          for (const base of constructors(node.superClass))
            familyFor(base).uncertainty ??=
              "a subclass can supply the receiver";
        }
        for (const method of node.body.body)
          if (
            t.isClassMethod(method) &&
            !method.static &&
            method.kind === "method"
          )
            addMethod(
              family,
              semanticStaticPropertyKey(method.key, method.computed),
              method,
            );
      } else if (t.isAssignmentExpression(node)) definePrototype(node);
      else if (t.isNewExpression(node)) {
        const { owners, complete } = constructorSelection(node.callee);
        allocations.set(node, owners);
        for (const constructor of owners) {
          const family = familyFor(constructor);
          if (!semanticIsNonRepeatingTopLevel(node, state.parentsByNode))
            family.uncertainty ??= "the allocation site can run more than once";
          if (!complete || owners.length > 1)
            family.uncertainty ??= "an allocation has an uncertain constructor";
          if (family.allocation !== undefined)
            family.uncertainty ??=
              "multiple allocation sites share this abstract receiver";
          family.allocation = node;
        }
      }
    },
  });

  if (families.size === 0)
    return { families, prototypeMethods, methodUncertainty };

  // Instance aliases are may-use evidence. Memoize each queried binding
  // independently so a cycle cut cannot hide candidates from a later query.
  const bindingOf = (node: t.Node) =>
    t.isIdentifier(node)
      ? resolveSemanticBindingState(state, node, node.name)
      : undefined;
  const instanceAliases = new WeakMap<
    JavaScriptSemanticBindingState,
    ReadonlySet<Constructor>
  >();
  const localInstances = (root: t.Node): ReadonlySet<Constructor> => {
    const binding = bindingOf(unwrapJavaScriptExpression(root).node);
    const cached =
      binding === undefined ? undefined : instanceAliases.get(binding);
    if (cached !== undefined) return cached;
    const pending = [root];
    const seen = new Set<JavaScriptSemanticBindingState>();
    const owners = new Set<Constructor>();
    for (const candidate of pending) {
      const node = unwrapJavaScriptExpression(candidate).node;
      if (t.isIdentifier(node)) {
        const sourceBinding = bindingOf(node);
        if (sourceBinding === undefined || seen.has(sourceBinding)) continue;
        seen.add(sourceBinding);
        const known = instanceAliases.get(sourceBinding);
        if (known !== undefined) {
          for (const owner of known) owners.add(owner);
        } else {
          for (const { node: source, projection } of sourceBinding.initializers)
            if (projection.length === 0) pending.push(source);
        }
      } else if (t.isNewExpression(node)) {
        for (const constructor of allocations.get(node) ?? [])
          owners.add(constructor);
      } else if (t.isThisExpression(node)) {
        const { owner, side } = lexicalReceiver(node);
        if (side === "static" || owner === undefined) continue;
        const constructor = prototypeMethods.get(owner) ?? owner;
        if (isConstructor(constructor) && families.has(constructor))
          owners.add(constructor);
      } else if (t.isConditionalExpression(node)) {
        pending.push(node.consequent, node.alternate);
      } else if (t.isLogicalExpression(node)) {
        pending.push(node.left, node.right);
      } else if (t.isSequenceExpression(node)) {
        const last = node.expressions.at(-1);
        if (last !== undefined) pending.push(last);
      }
    }
    if (binding !== undefined) instanceAliases.set(binding, owners);
    return owners;
  };
  const expressionUse = (node: t.Node) => {
    let parent = state.parentsByNode.get(node);
    while (
      parent !== undefined &&
      javaScriptExpressionWrapperTarget(parent) === node
    ) {
      node = parent;
      parent = state.parentsByNode.get(node);
    }
    return { expression: node, parent };
  };
  const flagMethodUse = (
    constructor: Constructor,
    key: string | null,
  ): void => {
    const family = families.get(constructor);
    if (family === undefined) return;
    if (key === null) {
      family.methodUncertainty ??=
        "a dynamic property use can detach or replace a method";
      return;
    }
    const method = family.methods.get(key);
    if (method !== undefined)
      methodUncertainty.set(
        method,
        "the method is used outside a receiver-preserving call",
      );
  };
  const flagPattern = (pattern: t.ObjectPattern, source: t.Node): void => {
    for (const constructor of localInstances(source))
      for (const property of pattern.properties)
        flagMethodUse(
          constructor,
          t.isObjectProperty(property)
            ? semanticStaticPropertyKey(property.key, property.computed)
            : null,
        );
  };
  traverseJavaScriptValueAst(state.program, state.erasedSyntaxNodes, {
    enter(node) {
      if (
        (t.isCallExpression(node) || t.isOptionalCallExpression(node)) &&
        !isMember(unwrapJavaScriptExpression(node.callee).node)
      ) {
        for (const constructor of constructors(node.callee)) {
          const family = families.get(constructor);
          if (family !== undefined)
            family.uncertainty ??=
              "the constructor is called without a new receiver";
        }
      } else if (
        t.isVariableDeclarator(node) &&
        t.isObjectPattern(node.id) &&
        node.init != null
      ) {
        flagPattern(node.id, node.init);
      } else if (
        t.isAssignmentExpression(node, { operator: "=" }) &&
        t.isObjectPattern(node.left)
      ) {
        flagPattern(node.left, node.right);
      }
      if (!isMember(node) || definitions.has(node)) return;
      const key = propertyKey(node);
      const { expression, parent } = expressionUse(node);
      if (
        key === "prototype" &&
        (!isMember(parent) || parent.object !== expression)
      ) {
        for (const constructor of prototypeOwners(node)) {
          const family = families.get(constructor);
          if (family !== undefined)
            family.uncertainty ??=
              "the prototype is replaced or used outside a member access";
        }
      }
      if (key === "call" || key === "apply" || key === "bind") {
        for (const constructor of constructors(node.object)) {
          const family = families.get(constructor);
          if (family !== undefined)
            family.uncertainty ??=
              "the constructor is accessed through call, apply, or bind";
        }
      }
      if (key !== null && !methodNames.has(key)) return;
      for (const constructor of prototypeOwners(node.object))
        flagMethodUse(constructor, key);
      const directCall =
        (t.isCallExpression(parent) || t.isOptionalCallExpression(parent)) &&
        parent.callee === expression;
      if (!directCall || key === null)
        for (const constructor of localInstances(node.object))
          flagMethodUse(constructor, key);
    },
  });
  return { families, prototypeMethods, methodUncertainty };
};
