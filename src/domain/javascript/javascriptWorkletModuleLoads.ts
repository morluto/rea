import * as t from "@babel/types";

import {
  semanticStaticPropertyName,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  ambientPathMayHaveChanged,
  opaqueCodeMayChangeGlobalRead,
} from "./javascriptSemanticEffectLog.js";
import { isUnmodifiedGlobalReference } from "./javascriptSemanticGlobalReference.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";
import {
  resolveSemanticBindingState,
  semanticStableInitializer,
  type JavaScriptBindingIndex,
  type JavaScriptSemanticAnalysisState,
} from "./javascriptSemanticState.js";
import { completeSemanticSteps } from "./javascriptSemanticTraversal.js";

const CSS_WORKLETS = ["paintWorklet", "layoutWorklet", "animationWorklet"];

const AUDIO_CONTEXTS = ["AudioContext", "OfflineAudioContext"];

const GLOBAL_WORKLET_PROTOTYPES = ["Worklet"];

const AUDIO_WORKLET_PROTOTYPES = ["AudioWorklet", "Worklet"];

const AUDIO_CONTEXT_PATHS = [
  ["audioWorklet", "addModule"],
  ["audioWorklet", "__proto__"],
  ["__proto__"],
] as const;

const prototypeMemberMayHaveChanged = (
  bindings: JavaScriptSemanticAnalysisState,
  owners: readonly string[],
  member: string,
): boolean =>
  owners.some((owner) =>
    [member, "__proto__"].some((key) =>
      ambientPathMayHaveChanged(
        bindings,
        ["global", owner, "prototype", key],
        "contents",
      ),
    ),
  );

const inheritedAddModuleMayHaveChanged = (
  callee: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
  prototypes: readonly string[],
): boolean =>
  prototypeMemberMayHaveChanged(bindings, prototypes, "addModule") ||
  opaqueCodeMayChangeGlobalRead(callee, bindings, "Worklet");

const isCssWorkletReceiver = (
  callee: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
): boolean =>
  CSS_WORKLETS.some(
    (worklet) =>
      isUnmodifiedGlobalReference(callee, bindings, [
        "CSS",
        worklet,
        "addModule",
      ]) &&
      !ambientPathMayHaveChanged(bindings, [
        "global",
        "CSS",
        worklet,
        "__proto__",
        "addModule",
      ]),
  );

const isSharedStorageWorkletReceiver = (
  callee: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
): boolean =>
  isUnmodifiedGlobalReference(callee, bindings, [
    "sharedStorage",
    "worklet",
    "addModule",
  ]) &&
  !ambientPathMayHaveChanged(bindings, [
    "global",
    "sharedStorage",
    "worklet",
    "__proto__",
    "addModule",
  ]) &&
  !prototypeMemberMayHaveChanged(
    bindings,
    ["SharedStorageWorklet"],
    "addModule",
  );

const audioContextMayHaveChanged = (
  index: Pick<JavaScriptBindingIndex, "mayObserve">,
  site: t.Node,
  context: t.Node,
): boolean =>
  AUDIO_CONTEXT_PATHS.some((path) => index.mayObserve(site, context, path));

const isAudioWorkletReceiver = (
  node: t.CallExpression | t.OptionalCallExpression,
  callee: t.MemberExpression | t.OptionalMemberExpression,
  bindings: JavaScriptSemanticAnalysisState,
  index?: Pick<JavaScriptBindingIndex, "mayObserve">,
): boolean | undefined => {
  const worklet = unwrapJavaScriptExpression(callee.object).node;
  if (
    (!t.isMemberExpression(worklet) &&
      !t.isOptionalMemberExpression(worklet)) ||
    semanticStaticPropertyName(worklet.property, worklet.computed) !==
      "audioWorklet"
  )
    return false;
  let receiver = unwrapJavaScriptExpression(worklet.object).node;
  const seen = new Set<string>();
  while (t.isIdentifier(receiver)) {
    if (
      index !== undefined &&
      audioContextMayHaveChanged(index, node, receiver)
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
  if (!t.isNewExpression(receiver)) return false;
  const construction = receiver;
  const constructor = AUDIO_CONTEXTS.find((name) =>
    isUnmodifiedGlobalReference(construction.callee, bindings, name),
  );
  if (
    constructor === undefined ||
    prototypeMemberMayHaveChanged(
      bindings,
      [constructor, "BaseAudioContext"],
      "audioWorklet",
    )
  )
    return false;
  return index === undefined && seen.size > 0 ? undefined : true;
};

const isWorkletModuleLoad = (
  node: t.Node,
  bindings: JavaScriptSemanticAnalysisState,
  index?: Pick<JavaScriptBindingIndex, "mayObserve">,
): boolean | undefined => {
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
    return false;
  const callee = unwrapJavaScriptExpression(node.callee).node;
  if (
    (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) ||
    semanticStaticPropertyName(callee.property, callee.computed) !== "addModule"
  )
    return false;
  const global =
    isCssWorkletReceiver(node.callee, bindings) ||
    isSharedStorageWorkletReceiver(node.callee, bindings);
  const receiver = global
    ? true
    : isAudioWorkletReceiver(node, callee, bindings, index);
  const prototypes = global
    ? GLOBAL_WORKLET_PROTOTYPES
    : AUDIO_WORKLET_PROTOTYPES;
  if (
    receiver === false ||
    inheritedAddModuleMayHaveChanged(callee, bindings, prototypes)
  )
    return false;
  return receiver;
};

export const createWorkletModuleLoadQuery =
  (index: JavaScriptBindingIndex): ((node: t.Node) => boolean) =>
  (node) => {
    const proof = isWorkletModuleLoad(node, index.bindings);
    if (proof !== undefined) return proof;
    completeSemanticSteps(index.indexMemberMutationFactsSteps());
    return isWorkletModuleLoad(node, index.bindings, index) === true;
  };
