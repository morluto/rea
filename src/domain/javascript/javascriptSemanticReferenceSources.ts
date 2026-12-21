import * as t from "@babel/types";
import type { JavaScriptSemanticAnalysisState } from "./javascriptSemanticState.js";
import {
  semanticArrayIndex,
  type JavaScriptSemanticPropertySelection,
  type JavaScriptSemanticPropertyPath as PropertyPath,
} from "./javascriptSemanticPropertyPaths.js";
import {
  evaluateSemanticExpression,
  semanticValueDefinitelyDefined,
} from "./javascriptSemanticValues.js";
import { semanticSlotAtPath } from "./javascriptSemanticSlots.js";
import type { JavaScriptSemanticValue } from "./javascriptSemanticValueTypes.js";
import { ambientPathMayObserveAt } from "./javascriptSemanticEffectLog.js";
import {
  semanticArrayIteratorPrototypePath,
  semanticNativeArrayIteratorIntactAt,
} from "./javascriptSemanticArrayLayout.js";

export const semanticCommonJsRequireOwnEnumerableAt = (
  capture: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  ambientPathMayObserveAt(
    state,
    capture,
    ["commonjs-module", "require"],
    "contents",
  );

interface ReferenceSource {
  readonly node: t.Node;
  readonly projection: PropertyPath;
  readonly iterationSources?: readonly ReferenceSource[];
}

const arrayIteratorReturnGlobalOwners = new Set(["Iterator", "Object"]);

export const semanticArrayIterationPrototypeEffectPath = (
  path: readonly (string | null)[],
  kind: "write" | "escape",
): readonly (string | null)[] | undefined => {
  const [namespace, owner, property] = path;
  if (namespace === semanticArrayIteratorPrototypePath[0]) return path;
  if (
    namespace !== "global" ||
    typeof owner !== "string" ||
    (owner !== "Array" && !arrayIteratorReturnGlobalOwners.has(owner))
  )
    return undefined;
  return property === "prototype" ||
    property === null ||
    (kind === "escape" && path.length === 2)
    ? [namespace, owner, "prototype", ...path.slice(3)]
    : undefined;
};

export const semanticKnownArrayIteration = (
  value: JavaScriptSemanticValue | undefined,
  state: JavaScriptSemanticAnalysisState,
  read: t.Node,
): value is Extract<JavaScriptSemanticValue, { status: "array" }> =>
  value?.status === "array" &&
  semanticNativeArrayIteratorIntactAt(state, read) &&
  value.items.every((item) => semanticArrayIndex(item.name) !== null);

const arrayIteratorReturnPaths = [
  [...semanticArrayIteratorPrototypePath, "return"],
  [...semanticArrayIteratorPrototypePath, "__proto__", "return"],
  [...semanticArrayIteratorPrototypePath, "__proto__", "__proto__", "return"],
  ...Array.from(arrayIteratorReturnGlobalOwners, (owner) => [
    "global",
    owner,
    "prototype",
    "return",
  ]),
] as const;

const semanticArrayIteratorMayHaveReturnAt = (
  pattern: t.ArrayPattern,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  arrayIteratorReturnPaths.some((path) =>
    ambientPathMayObserveAt(state, pattern, path, "contents"),
  );

export const isLexicalPatternDeclaration = (
  owner: t.Node | undefined,
  state: JavaScriptSemanticAnalysisState,
): owner is t.VariableDeclarator => {
  if (!t.isVariableDeclarator(owner)) return false;
  const declaration = state.parentsByNode.get(owner);
  return (
    t.isVariableDeclaration(declaration) &&
    (declaration.kind === "const" || declaration.kind === "let")
  );
};

export const semanticArrayPatternCanResumeAfterClose = (
  pattern: t.ArrayPattern,
  owner: t.Node | undefined,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  isLexicalPatternDeclaration(owner, state) &&
  !semanticArrayIteratorMayHaveReturnAt(pattern, state);

export const semanticArrayPatternCloseSelection = (
  pattern: t.ArrayPattern,
  owner: t.Node | undefined,
  array: Extract<JavaScriptSemanticValue, { status: "array" }>,
  state: JavaScriptSemanticAnalysisState,
): JavaScriptSemanticPropertySelection | undefined => {
  if (!semanticArrayIteratorMayHaveReturnAt(pattern, state)) return undefined;
  const last = pattern.elements.at(-1);
  const hasRest = t.isRestElement(last);
  let consumed = 0;
  if (isLexicalPatternDeclaration(owner, state)) {
    for (const [index, element] of pattern.elements.entries()) {
      if (hasRest && element === last) return undefined;
      const slot = array.items[index];
      const ownSlot =
        consumed === index &&
        slot?.name === String(index) &&
        slot.presence === "present";
      if (
        element !== null &&
        !t.isIdentifier(element) &&
        !(
          hasRest &&
          owner.id === pattern &&
          ownSlot &&
          t.isAssignmentPattern(element) &&
          t.isIdentifier(element.left) &&
          semanticValueDefinitelyDefined(slot.value)
        )
      )
        break;
      if (ownSlot) consumed += 1;
      else if (!hasRest) break;
    }
  }
  return { excludedKeys: [], startIndex: consumed };
};

export const semanticKnownArrayIterationAt = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  semanticKnownArrayIteration(
    evaluateSemanticExpression(node, state, node),
    state,
    node,
  );

export const semanticReferenceIterationUnknown = (
  source: { readonly iterationSources?: readonly ReferenceSource[] },
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  source.iterationSources?.some(
    (iterable) => !selectedReferenceIterationKnown(iterable, state),
  ) === true;

const selectedReferenceIterationKnown = (
  source: ReferenceSource,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  let values = [evaluateSemanticExpression(source.node, state, source.node)];
  for (const key of source.projection) {
    if (typeof key === "object" && key !== null) return false;
    const selected = new Set<JavaScriptSemanticValue>();
    for (const value of values) {
      if (key === null) {
        if (
          !semanticKnownArrayIteration(value, state, source.node) ||
          value.unknownItems
        )
          return false;
        for (const slot of value.items) {
          if (slot.presence !== "present") return false;
          selected.add(slot.value);
        }
      } else {
        const slot = semanticSlotAtPath(value, [String(key)]);
        if (slot.presence !== "present") return false;
        selected.add(slot.value);
      }
    }
    values = [...selected];
  }
  return values.every((value) =>
    semanticKnownArrayIteration(value, state, source.node),
  );
};

export const semanticReferenceSourcesInactive = (
  reference: {
    readonly iterationSources?: readonly ReferenceSource[];
    readonly requiredSources?: readonly ReferenceSource[];
    readonly fallbackSources?: readonly ReferenceSource[];
  },
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  reference.requiredSources?.some(
    (source) =>
      !semanticReferenceIterationUnknown(source, state) &&
      semanticSelectedReferenceSlot(source, state, source.node)?.presence ===
        "absent",
  ) === true ||
  reference.fallbackSources?.some((source) => {
    const slot = semanticSelectedReferenceSlot(source, state, source.node);
    return (
      !semanticReferenceIterationUnknown(source, state) &&
      slot?.presence === "present" &&
      semanticValueDefinitelyDefined(slot.value)
    );
  }) === true;

export const semanticSelectedReferenceSlot = (
  source: ReferenceSource,
  state: JavaScriptSemanticAnalysisState,
  capturePoint?: t.Node,
) => {
  const path: string[] = [];
  for (const key of source.projection) {
    if (key === null || typeof key === "object") return undefined;
    path.push(String(key));
  }
  return semanticSlotAtPath(
    evaluateSemanticExpression(source.node, state, capturePoint),
    path,
  );
};
