import * as t from "@babel/types";

import {
  isObjectPrototypeSetter,
  javaScriptExpressionWrapperTarget,
  readExactJavaScriptLiteral,
  semanticStaticPropertyKey,
  semanticWriteSiteReadsFirst,
  semanticWriteSiteTarget,
  semanticWriteTargets,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { semanticCallableResultExpressions } from "./javascriptSemanticCallableResults.js";
import {
  resolveLocalCallables,
  type LocalCallableResolution,
} from "./javascriptSemanticCallResolution.js";
import type { JavaScriptSemanticInstanceReceiver } from "./javascriptSemanticIr.js";
import { semanticIsNonRepeatingTopLevel } from "./javascriptSemanticMutationInitializers.js";
import { semanticPropertyKeyAtRead } from "./javascriptSemanticPropertyKeys.js";
import { createSemanticReturnedReferences } from "./javascriptSemanticReturnedReferences.js";
import type {
  JavaScriptSemanticAnalysisState,
  JavaScriptSemanticInitializer,
} from "./javascriptSemanticState.js";
import { createSemanticLexicalThisReceiver } from "./javascriptSemanticThisReceivers.js";
import { traverseJavaScriptValueAst } from "./javascriptSemanticTraversal.js";

type Constructor =
  | t.ClassDeclaration
  | t.ClassExpression
  | t.FunctionDeclaration
  | t.FunctionExpression;

interface InstanceFamily {
  readonly methods: Map<string, t.Node[]>;
  readonly privateMethods: Map<string, t.Node[]>;
  uncertainty?: string;
  methodUncertainty?: string;
  allocation?: t.NewExpression;
}

const isConstructor = (node: t.Node | null | undefined): node is Constructor =>
  t.isClass(node) ||
  ((t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) &&
    !node.async &&
    !node.generator);

const isMember = (
  node: t.Node | null | undefined,
): node is t.MemberExpression | t.OptionalMemberExpression =>
  t.isMemberExpression(node) || t.isOptionalMemberExpression(node);

const patternKey = (property: t.ObjectPattern["properties"][number]) =>
  t.isObjectProperty(property)
    ? semanticStaticPropertyKey(property.key, property.computed)
    : null;

const isClassMethod = (
  node: t.Node | null | undefined,
): node is t.ClassMethod | t.ClassPrivateMethod =>
  t.isClassMethod(node) || t.isClassPrivateMethod(node);

const accessorKind = (node: t.Node) =>
  (isClassMethod(node) || t.isObjectMethod(node)) &&
  (node.kind === "get" || node.kind === "set")
    ? node.kind
    : undefined;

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
    const constructors = [...index.ownersOf(owner)];
    const constructor = constructors[0];
    if (constructor === undefined)
      return { kind: "unresolved", reason: "no local instance receiver" };
    const family = index.families.get(constructor);
    const canBeSelectedByPublicKey =
      owner !== constructor ||
      (t.isClassMethod(boundary) && boundary.kind !== "constructor");
    const reason =
      (constructors.length > 1
        ? "the method is installed on multiple prototypes"
        : undefined) ??
      family?.uncertainty ??
      index.methodUncertainty.get(boundary ?? owner) ??
      (canBeSelectedByPublicKey ? family?.methodUncertainty : undefined);
    return {
      kind: "instance",
      ids: constructors.map(
        ({ start, end }) => `instance:${start ?? -1}:${end ?? -1}`,
      ),
      ...(reason === undefined ? {} : { reason }),
    };
  };
};

const indexInstanceReceivers = (
  state: JavaScriptSemanticAnalysisState,
  lexicalReceiver: ReturnType<typeof createSemanticLexicalThisReceiver>,
) => {
  const propertyKey = (node: t.MemberExpression | t.OptionalMemberExpression) =>
    semanticPropertyKeyAtRead(node.property, node.computed, state);
  const families = new Map<Constructor, InstanceFamily>();
  const prototypeMethods = new Map<t.Node, Set<Constructor>>();
  const ownersOf = (node: t.Node) =>
    prototypeMethods.get(node) ??
    (isConstructor(node) && families.has(node) ? [node] : []);
  const methodUncertainty = new Map<t.Node, string>();
  const definitions = new WeakSet<t.Node>();
  const allocations = new WeakMap<t.NewExpression, readonly Constructor[]>();
  const callableById = new Map(
    state.callables.map((callable) => [callable.callableId, callable]),
  );
  const bindingCache = new WeakMap<t.Identifier, LocalCallableResolution>();
  const seenInitializers = new Set<JavaScriptSemanticInitializer>();
  const projectedCallables = createSemanticReturnedReferences(
    state,
    "callable-target",
  );
  const argumentTargets = createSemanticReturnedReferences(
    state,
    "argument-target",
  );
  const spreadArgumentTargets = createSemanticReturnedReferences(
    state,
    "spread-argument-target",
  );
  const callableSelection = (node: t.Node) => {
    const { callableIds, complete } = resolveLocalCallables({
      node,
      state,
      callableById,
      bindingCache,
      seenInitializers,
    });
    const targets = callableIds.flatMap((id) => {
      const target = state.callableNodesById.get(id);
      return target === undefined ? [] : [target];
    });
    if (complete) return { targets, complete };
    // Projected values supply possible targets. Only direct callable resolution
    // establishes that all runtime alternatives are covered.
    const { callables, classes } = projectedCallables(node);
    return {
      targets: [...new Set([...targets, ...callables, ...(classes ?? [])])],
      complete,
    };
  };
  const constructorSelection = (node: t.Node) => {
    const { targets, complete } = callableSelection(node);
    const owners = targets.filter(isConstructor);
    return {
      owners,
      complete: complete && owners.length === targets.length,
    };
  };
  const constructors = (node: t.Node) => constructorSelection(node).owners;
  const methodNames = new Set<string>();
  const addMethod = (
    family: InstanceFamily,
    key: string | t.PrivateName | null,
    method: t.Node,
  ): void => {
    if (key === null) {
      family.uncertainty ??= "the instance method definition is ambiguous";
      return;
    }
    const name = typeof key === "string" ? key : key.id.name;
    const methodTable =
      typeof key === "string" ? family.methods : family.privateMethods;
    const methods = methodTable.get(name);
    const accessor = accessorKind(method);
    if (
      methods?.some((previous) => {
        const previousAccessor = accessorKind(previous);
        return (
          accessor === undefined ||
          previousAccessor === undefined ||
          accessor === previousAccessor
        );
      })
    )
      family.uncertainty ??= "the instance method definition is ambiguous";
    if (methods === undefined) methodTable.set(name, [method]);
    else methods.push(method);
    if (typeof key === "string") methodNames.add(key);
  };
  const familyFor = (constructor: Constructor): InstanceFamily => {
    let family = families.get(constructor);
    if (family === undefined) {
      family = { methods: new Map(), privateMethods: new Map() };
      if (mayReplaceReceiver(constructor))
        family.uncertainty =
          "the constructor may return a replacement receiver";
      families.set(constructor, family);
      if (t.isClass(constructor))
        for (const method of constructor.body.body)
          if (
            isClassMethod(method) &&
            !method.static &&
            method.kind !== "constructor"
          )
            addMethod(
              family,
              t.isClassPrivateMethod(method)
                ? method.key
                : semanticStaticPropertyKey(method.key, method.computed),
              method,
            );
    }
    return family;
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
    const { owners, complete } = constructorSelection(prototype.object);
    if (owners.length === 0) return;
    const selected = (key: string | null, value: t.Node) => {
      const { targets, complete } = callableSelection(value);
      const methods = targets.filter(
        (target) =>
          t.isFunctionDeclaration(target) ||
          t.isFunctionExpression(target) ||
          t.isObjectMethod(target),
      );
      return { key, methods, exact: complete && targets.length === 1 };
    };
    const properties = replacement
      ? right.properties.flatMap((property) =>
          t.isSpreadElement(property) || isObjectPrototypeSetter(property)
            ? []
            : [
                selected(
                  semanticStaticPropertyKey(property.key, property.computed),
                  t.isObjectMethod(property) ? property : property.value,
                ),
              ],
        )
      : [selected(propertyKey(target), right)];
    if (!replacement && properties.every(({ methods }) => methods.length === 0))
      return;
    if (replacement) definitions.add(target);
    for (const constructor of owners) {
      const family = familyFor(constructor);
      if (!complete || owners.length !== 1)
        family.uncertainty ??=
          "the prototype assignment has an uncertain owner";
      if (replacement) {
        if (family.methods.size !== 0)
          family.uncertainty ??=
            "the source replaces an already populated prototype";
        if (
          right.properties.some(
            (property) =>
              t.isSpreadElement(property) || isObjectPrototypeSetter(property),
          )
        )
          family.uncertainty ??=
            "the prototype has additional or inherited properties";
      }
      for (const { key, methods, exact } of properties) {
        if (
          !replacement &&
          key !== null &&
          family.methods
            .get(key)
            ?.some((method) => accessorKind(method) !== undefined)
        )
          continue;
        for (const method of methods) {
          addMethod(family, key, method);
          const methodOwners =
            prototypeMethods.get(method) ?? new Set<Constructor>();
          methodOwners.add(constructor);
          prototypeMethods.set(method, methodOwners);
          if (!exact)
            methodUncertainty.set(
              method,
              "the prototype method assignment has an uncertain callable",
            );
          definitions.add(target);
        }
      }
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

  if (families.size === 0) return { families, ownersOf, methodUncertainty };

  function* localInstances(
    sources: Iterable<t.NewExpression | t.ThisExpression> = [],
  ): Generator<Constructor> {
    for (const source of sources) {
      if (t.isNewExpression(source)) yield* allocations.get(source) ?? [];
      else {
        const { owner, side } = lexicalReceiver(source);
        if (owner !== undefined && side !== "static") yield* ownersOf(owner);
      }
    }
  }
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
  const flagDetachedMethod = (method: t.Node) =>
    methodUncertainty.set(
      method,
      "the method is used outside a receiver-preserving call",
    );
  for (const method of prototypeMethods.keys())
    if (isConstructor(method) && families.has(method))
      flagDetachedMethod(method);
  const flagMethodUse = (
    constructor: Constructor,
    key: string | t.PrivateName | null,
    prototypeAccess?: { read: boolean; write: boolean; definition?: boolean },
  ): void => {
    const family = families.get(constructor);
    if (family === undefined) return;
    if (key === null) {
      family.methodUncertainty ??=
        "a dynamic property use can detach or replace a method";
      return;
    }
    const methods =
      typeof key === "string"
        ? family.methods.get(key)
        : family.privateMethods.get(key.id.name);
    for (const method of methods ?? []) {
      switch (accessorKind(method)) {
        case "get":
          if (prototypeAccess?.read)
            methodUncertainty.set(method, "the getter is read on a prototype");
          break;
        case "set":
          if (prototypeAccess?.write)
            methodUncertainty.set(
              method,
              "the setter is invoked on a prototype",
            );
          break;
        default:
          if (!prototypeAccess?.definition) flagDetachedMethod(method);
      }
    }
  };
  const flagPattern = (pattern: t.ObjectPattern, source: t.Node): void => {
    for (const constructor of localInstances(
      projectedCallables(source).receiverSources,
    ))
      for (const property of pattern.properties)
        flagMethodUse(constructor, patternKey(property));
    for (const property of pattern.properties) {
      if (!t.isObjectProperty(property)) continue;
      const key = patternKey(property);
      if (key !== "prototype" && key !== null) continue;
      const value = t.isAssignmentPattern(property.value)
        ? property.value.left
        : property.value;
      for (const constructor of constructors(source)) {
        if (t.isObjectPattern(value))
          for (const member of value.properties)
            flagMethodUse(constructor, patternKey(member), {
              read: true,
              write: false,
            });
        else flagMethodUse(constructor, null);
      }
    }
  };
  const flagCallableUse = (targets: Iterable<t.Node>, reason: string): void => {
    for (const callable of targets) {
      if (prototypeMethods.has(callable)) flagDetachedMethod(callable);
      if (!isConstructor(callable)) continue;
      const family = families.get(callable);
      if (family !== undefined) family.uncertainty ??= reason;
    }
  };
  const hasCallbackTargets =
    prototypeMethods.size !== 0 ||
    [...families.keys()].some((constructor) => !t.isClass(constructor));
  const flagArgumentEscapes = (arguments_: readonly t.Node[]): void => {
    if (!hasCallbackTargets && methodNames.size === 0) return;
    for (const argument of arguments_) {
      const targets = t.isSpreadElement(argument)
        ? spreadArgumentTargets(argument.argument)
        : t.isExpression(argument)
          ? argumentTargets(argument)
          : undefined;
      if (targets === undefined) continue;
      if (hasCallbackTargets)
        flagCallableUse(
          targets.callables,
          "the constructor escapes as an invocation argument",
        );
      // An argument can expose a public method through a parameter whose
      // receiver is outside the local member-use index.
      for (const constructor of localInstances(targets.receiverSources)) {
        const family = families.get(constructor);
        if (family !== undefined)
          family.methodUncertainty ??=
            "the instance escapes as an invocation argument";
      }
    }
  };
  const writeSites = new WeakMap<t.Node, t.Node>();
  traverseJavaScriptValueAst(state.program, state.erasedSyntaxNodes, {
    enter(node) {
      const writeTarget = semanticWriteSiteTarget(node);
      if (writeTarget !== null)
        for (const target of semanticWriteTargets(writeTarget))
          if (isMember(target)) writeSites.set(target, node);
      if (
        t.isCallExpression(node) ||
        t.isOptionalCallExpression(node) ||
        t.isTaggedTemplateExpression(node)
      ) {
        flagCallableUse(
          callableSelection(
            t.isTaggedTemplateExpression(node) ? node.tag : node.callee,
          ).targets,
          "the constructor is called without a new receiver",
        );
        flagArgumentEscapes(
          t.isTaggedTemplateExpression(node)
            ? node.quasi.expressions
            : node.arguments,
        );
      } else if (t.isNewExpression(node)) {
        flagArgumentEscapes(node.arguments);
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
      if (!isMember(node)) return;
      const key = t.isPrivateName(node.property)
        ? node.property
        : propertyKey(node);
      const { expression, parent } = expressionUse(node);
      if (
        key === "prototype" &&
        !definitions.has(node) &&
        (!isMember(parent) || parent.object !== expression)
      ) {
        for (const constructor of prototypeOwners(node)) {
          const family = families.get(constructor);
          if (family !== undefined)
            family.uncertainty ??=
              "the prototype is replaced or used outside a member access";
        }
      }
      if (key === null || key === "call" || key === "apply" || key === "bind") {
        flagCallableUse(
          callableSelection(node.object).targets,
          "the constructor may be accessed through call, apply, or bind",
        );
      }
      if (typeof key === "string" && !methodNames.has(key)) return;
      const writeSite = writeSites.get(node);
      for (const constructor of prototypeOwners(node.object)) {
        flagMethodUse(constructor, key, {
          read:
            writeSite === undefined || semanticWriteSiteReadsFirst(writeSite),
          write: writeSite !== undefined && !t.isUnaryExpression(writeSite),
          definition: definitions.has(node),
        });
      }
      const directCall = t.isTaggedTemplateExpression(parent)
        ? parent.tag === expression
        : (t.isCallExpression(parent) || t.isOptionalCallExpression(parent)) &&
          parent.callee === expression;
      if (!directCall || key === null)
        for (const constructor of localInstances(
          projectedCallables(node.object).receiverSources,
        ))
          flagMethodUse(constructor, key);
    },
  });
  return { families, ownersOf, methodUncertainty };
};
