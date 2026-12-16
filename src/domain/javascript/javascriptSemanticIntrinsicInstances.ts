import * as t from "@babel/types";

import {
  semanticStaticPropertyName,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { isIntrinsicGlobalReference } from "./javascriptSemanticGlobalReference.js";
import {
  ambientPathMayHaveChanged,
  ambientPathMayObserveAt,
} from "./javascriptSemanticEffectLog.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";
import {
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";

interface JavaScriptIntrinsicInstanceMethods {
  readonly constructor: string;
  readonly methods: readonly string[];
  readonly constructionHooks?: readonly string[];
  readonly receiverReturningMethods?: readonly string[];
}

export const intrinsicPrototypeMemberMayHaveChanged = (
  state: JavaScriptSemanticAnalysisState,
  constructor: string,
  member: string,
  read?: t.Node,
): boolean =>
  [constructor, "Object"].some((owner) =>
    [member, "__proto__"].some((key) => {
      const path = ["global", owner, "prototype", key];
      return read === undefined
        ? ambientPathMayHaveChanged(state, path, "contents")
        : ambientPathMayObserveAt(state, read, path, "contents");
    }),
  );

export const isIntrinsicInstanceMethodCall = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  bindings: JavaScriptSemanticAnalysisState,
  intrinsic: JavaScriptIntrinsicInstanceMethods,
  index?: Pick<JavaScriptBindingIndex, "mayObserve">,
): boolean | undefined => {
  const callee = unwrapJavaScriptExpression(node.callee).node;
  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee))
    return false;
  const method = semanticStaticPropertyName(callee.property, callee.computed);
  if (method === undefined || !intrinsic.methods.includes(method)) return false;
  if (
    intrinsicPrototypeMemberMayHaveChanged(
      bindings,
      intrinsic.constructor,
      method,
    )
  )
    return false;
  let receiver = unwrapJavaScriptExpression(callee.object).node;
  const seen = new Set<string>();
  while (t.isIdentifier(receiver)) {
    if (
      index !== undefined &&
      (index.mayObserve(node, receiver, [method]) ||
        index.mayObserve(node, receiver, ["__proto__"]))
    )
      return false;
    const binding = resolveSemanticBindingState(
      bindings,
      receiver,
      receiver.name,
    );
    if (binding === undefined || seen.has(binding.bindingId)) return false;
    seen.add(binding.bindingId);
    const initializer = semanticStableInitializer(binding, bindings);
    if (
      initializer === undefined ||
      initializer.projection.length !== 0 ||
      !semanticBindingAtRead(binding, receiver, bindings).hasDefiniteInitializer
    )
      return false;
    receiver = unwrapJavaScriptExpression(initializer.node).node;
  }
  if (
    !t.isNewExpression(receiver) ||
    !isIntrinsicGlobalReference(
      receiver.callee,
      bindings,
      intrinsic.constructor,
      callee,
    )
  )
    return false;
  if (
    receiver.arguments.length > 0 &&
    (intrinsic.constructionHooks ?? []).some((hook) =>
      intrinsicPrototypeMemberMayHaveChanged(
        bindings,
        intrinsic.constructor,
        hook,
      ),
    )
  )
    return false;
  return index === undefined && seen.size > 0 ? undefined : true;
};

const KEYED_COLLECTION_ENTRY_CALLS: readonly JavaScriptIntrinsicInstanceMethods[] =
  [
    {
      constructor: "Map",
      methods: ["get", "has", "delete"],
      constructionHooks: ["set"],
      receiverReturningMethods: ["set"],
    },
    {
      constructor: "WeakMap",
      methods: ["get", "has", "delete"],
      constructionHooks: ["set"],
      receiverReturningMethods: ["set"],
    },
    {
      constructor: "Set",
      methods: ["has", "delete"],
      constructionHooks: ["add"],
      receiverReturningMethods: ["add"],
    },
    {
      constructor: "WeakSet",
      methods: ["has", "delete"],
      constructionHooks: ["add"],
      receiverReturningMethods: ["add"],
    },
    {
      constructor: "Headers",
      methods: ["append", "delete", "get", "has", "set"],
    },
    {
      constructor: "URLSearchParams",
      methods: ["append", "delete", "get", "getAll", "has", "set"],
    },
    {
      constructor: "FormData",
      methods: ["append", "delete", "get", "getAll", "has", "set"],
    },
  ];

const KEYED_COLLECTION_LOOKUPS = KEYED_COLLECTION_ENTRY_CALLS.map(
  (intrinsic) => ({
    ...intrinsic,
    methods: intrinsic.methods.filter(
      (method) => method === "get" || method === "delete",
    ),
  }),
);

const KEYED_COLLECTION_DISCARDED_ENTRY_CALLS = KEYED_COLLECTION_ENTRY_CALLS.map(
  (intrinsic) => ({
    ...intrinsic,
    methods: [
      ...intrinsic.methods,
      ...(intrinsic.receiverReturningMethods ?? []),
    ],
  }),
);

const semanticResultDiscarded = (
  node: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
): boolean => {
  const parent = bindings.parentsByNode.get(node);
  if (t.isSequenceExpression(parent) && parent.expressions.at(-1) !== node)
    return true;
  return (
    t.isExpressionStatement(parent) ||
    ((t.isSequenceExpression(parent) ||
      t.isLogicalExpression(parent) ||
      t.isConditionalExpression(parent)) &&
      semanticResultDiscarded(parent, bindings))
  );
};

const intrinsicKeyedCollectionCall = (
  intrinsics: readonly JavaScriptIntrinsicInstanceMethods[],
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  bindings: JavaScriptSemanticAnalysisState,
  index?: Pick<JavaScriptBindingIndex, "mayObserve">,
): boolean | undefined => {
  for (const intrinsic of intrinsics) {
    const proof = isIntrinsicInstanceMethodCall(
      node,
      bindings,
      intrinsic,
      index,
    );
    if (proof !== false) return proof;
  }
  return false;
};

export const isIntrinsicKeyedCollectionLookup = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  bindings: JavaScriptSemanticAnalysisState,
  index?: Pick<JavaScriptBindingIndex, "mayObserve">,
): boolean | undefined =>
  intrinsicKeyedCollectionCall(KEYED_COLLECTION_LOOKUPS, node, bindings, index);

export const isIntrinsicKeyedCollectionEntryCall = (
  node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
  bindings: JavaScriptSemanticAnalysisState,
  index?: Pick<JavaScriptBindingIndex, "mayObserve">,
): boolean | undefined =>
  intrinsicKeyedCollectionCall(
    semanticResultDiscarded(node, bindings)
      ? KEYED_COLLECTION_DISCARDED_ENTRY_CALLS
      : KEYED_COLLECTION_ENTRY_CALLS,
    node,
    bindings,
    index,
  );
