import {
  JAVASCRIPT_SEMANTIC_PRECISION_DEFAULTS,
  type JavaScriptSemanticPrecision,
} from "./javascriptSemanticPrecision.js";
import type {
  JavaScriptSemanticPrimitive,
  JavaScriptSemanticProperty,
  JavaScriptSemanticValue,
} from "./javascriptSemanticValueTypes.js";
import { stripRecordedTransportUrlUserInfo } from "../recordedTransportUrl.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { semanticPrimitiveKey } from "./javascriptSemanticProvenance.js";
import {
  exceedsSemanticPrimitiveStringByteBudget,
  semanticResourceLimitUnknown,
} from "./javascriptSemanticResourceLimits.js";

export const semanticPrimitiveSet = (
  values: readonly JavaScriptSemanticPrimitive[],
  precision: JavaScriptSemanticPrecision = JAVASCRIPT_SEMANTIC_PRECISION_DEFAULTS,
): JavaScriptSemanticValue => {
  let uniqueValues: Set<JavaScriptSemanticPrimitive> | undefined;
  for (const value of values) {
    if (typeof value === "number" && !Number.isFinite(value))
      return {
        status: "unknown",
        reason: "Nonfinite numbers are outside the JSON primitive lattice.",
      };
    if (typeof value === "number" && Object.is(value, -0))
      return {
        status: "unknown",
        reason: "Negative zero cannot be preserved by JSON primitive evidence.",
      };
    if (values.length === 1)
      return typeof value === "string" &&
        exceedsSemanticPrimitiveStringByteBudget([value], precision)
        ? semanticResourceLimitUnknown("primitive-bytes", precision)
        : { status: "literal", value };
    uniqueValues ??= new Set<JavaScriptSemanticPrimitive>();
    uniqueValues.add(value);
    if (uniqueValues.size > precision.primitive_candidates)
      return semanticResourceLimitUnknown("primitive-candidates", precision);
  }
  if (uniqueValues === undefined) return { status: "union", values: [] };
  if (
    exceedsSemanticPrimitiveStringByteBudget(
      [...uniqueValues].flatMap((value) =>
        typeof value === "string" ? [value] : [],
      ),
      precision,
    )
  )
    return semanticResourceLimitUnknown("primitive-bytes", precision);
  const unique = [...uniqueValues]
    .map((value) => ({ key: semanticPrimitiveKey(value), value }))
    .sort((left, right) => compareUnicodeCodePoints(left.key, right.key))
    .map(({ value }) => value);
  const only = unique[0];
  return unique.length === 1 && only !== undefined
    ? { status: "literal", value: only }
    : { status: "union", values: unique };
};

export const semanticPrimitiveCandidates = (
  value: JavaScriptSemanticValue,
): readonly JavaScriptSemanticPrimitive[] | null =>
  value.status === "literal"
    ? [value.value]
    : value.status === "union"
      ? value.values
      : null;

const hasUrlCredentials = (value: JavaScriptSemanticPrimitive): boolean =>
  typeof value === "string" &&
  stripRecordedTransportUrlUserInfo(value) !== value;

const retainedContainers = new WeakMap<
  JavaScriptSemanticValue,
  JavaScriptSemanticValue
>();

export const semanticValueForEvidence = (
  value: JavaScriptSemanticValue,
): JavaScriptSemanticValue => {
  if (value.status === "object" || value.status === "array") {
    const cached = retainedContainers.get(value);
    if (cached !== undefined) return cached;
    const slots = value.status === "object" ? value.properties : value.items;
    let changed: JavaScriptSemanticProperty[] | undefined;
    for (const [index, slot] of slots.entries()) {
      const retained = semanticValueForEvidence(slot.value);
      if (retained === slot.value) continue;
      changed ??= [...slots];
      changed[index] = { ...slot, value: retained };
    }
    const retained =
      changed === undefined
        ? value
        : value.status === "object"
          ? { ...value, properties: changed }
          : { ...value, items: changed };
    retainedContainers.set(value, retained);
    return retained;
  }
  if (
    (value.status === "literal" && hasUrlCredentials(value.value)) ||
    (value.status === "union" && value.values.some(hasUrlCredentials))
  )
    return {
      status: "unknown",
      reason: "URL credentials cannot be retained as exact literal evidence.",
    };
  return value;
};

export const semanticLiteralEvidence = (
  literal: JavaScriptSemanticPrimitive,
  precision: JavaScriptSemanticPrecision,
): JavaScriptSemanticValue =>
  semanticValueForEvidence(semanticPrimitiveSet([literal], precision));
