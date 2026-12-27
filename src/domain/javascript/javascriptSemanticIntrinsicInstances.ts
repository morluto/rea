import * as t from "@babel/types";

import {
  semanticStaticPropertyName,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { isIntrinsicGlobalReference } from "./javascriptSemanticGlobalReference.js";
import { intrinsicPrototypeMemberMayHaveChanged } from "./javascriptSemanticEffectLog.js";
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
      methods: ["append", "delete", "get", "getSetCookie", "has", "set"],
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

const KEYED_COLLECTION_RECEIVER_RETURNING_CALLS =
  KEYED_COLLECTION_ENTRY_CALLS.map((intrinsic) => ({
    ...intrinsic,
    methods: intrinsic.receiverReturningMethods ?? [],
  }));

const discardedResults = new WeakMap<
  JavaScriptSemanticAnalysisState,
  WeakMap<t.Node, boolean>
>();

const semanticResultDiscarded = (
  node: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
): boolean => {
  const known =
    discardedResults.get(bindings) ?? new WeakMap<t.Node, boolean>();
  discardedResults.set(bindings, known);
  const visited: t.Node[] = [];
  let child = node;
  let discarded = known.get(child);
  while (discarded === undefined) {
    visited.push(child);
    const parent = bindings.parentsByNode.get(child);
    if (
      t.isExpressionStatement(parent) ||
      (t.isSequenceExpression(parent) && parent.expressions.at(-1) !== child)
    )
      discarded = true;
    else if (
      t.isSequenceExpression(parent) ||
      t.isLogicalExpression(parent) ||
      t.isConditionalExpression(parent)
    ) {
      discarded = known.get(parent);
      child = parent;
    } else discarded = false;
  }
  for (const item of visited) known.set(item, discarded);
  return discarded;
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
): boolean | undefined => {
  const proof = intrinsicKeyedCollectionCall(
    KEYED_COLLECTION_ENTRY_CALLS,
    node,
    bindings,
    index,
  );
  if (proof !== false) return proof;
  const receiverProof = intrinsicKeyedCollectionCall(
    KEYED_COLLECTION_RECEIVER_RETURNING_CALLS,
    node,
    bindings,
    index,
  );
  return receiverProof !== false && semanticResultDiscarded(node, bindings)
    ? receiverProof
    : false;
};
