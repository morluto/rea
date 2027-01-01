import type * as t from "@babel/types";

export interface SymbolicEnvironment {
  readonly values: ReadonlyMap<string, SymbolicValue>;
  readonly parent?: SymbolicEnvironment;
  readonly activation?: object;
  readonly caller?: SymbolicEnvironment;
  readonly point?: t.Node;
  readonly scopeId?: string;
  readonly scopeNode?: t.Function;
  readonly completedAt?: t.Node;
  readonly commonThrough?: t.Node;
}

export interface SymbolicCondition {
  readonly node: t.Node;
  readonly positive: boolean | "nullish" | "not-nullish";
}

export interface SymbolicMetadata {
  readonly conditions?: readonly SymbolicCondition[];
  readonly conditionUnresolved?: true;
}

export interface SymbolicMemberWrites {
  readonly overwrittenMembers?: ReadonlySet<string>;
  readonly memberEnumeration?: ReadonlyMap<
    string,
    "present" | "absent" | "unknown"
  >;
  readonly memberEnumerationUnknownCount?: number;
  readonly memberDescriptorChanges?: ReadonlySet<string>;
}

export interface SymbolicFunction extends SymbolicMetadata {
  readonly kind: "function";
  readonly node: t.Function;
  readonly environment: SymbolicEnvironment;
  readonly origins: readonly t.Node[];
  readonly returnPoint?: t.Node;
}

export type SymbolicValue = (
  | {
      readonly kind: "unknown";
      readonly reason: string;
      readonly unknownCount?: true;
    }
  | {
      readonly kind: "literal";
      readonly value: string | number | boolean | null | undefined;
    }
  | {
      readonly kind: "external";
      readonly path: readonly string[];
      readonly loaderAuthority?: "candidate";
    }
  | {
      readonly kind: "object";
      readonly node: t.ObjectExpression;
      readonly environment: SymbolicEnvironment;
    }
  | {
      readonly kind: "namespace";
      readonly loaderAuthority?: "candidate";
      readonly bindingId: string;
      readonly environment: SymbolicEnvironment;
      readonly runtimeValueUnknown?: true;
    }
  | {
      readonly kind: "loader";
      readonly modules: ReadonlyMap<string, SymbolicValue>;
    }
  | { readonly kind: "array"; readonly values: readonly SymbolicValue[] }
  | {
      readonly kind: "record";
      readonly values: ReadonlyMap<string, SymbolicValue>;
    }
  | { readonly kind: "union"; readonly values: readonly SymbolicValue[] }
  | { readonly kind: "iterator" }
  | {
      readonly kind: "promise";
      readonly value: SymbolicValue;
      readonly returnPoint?: t.Node;
    }
  | SymbolicFunction
) &
  SymbolicMetadata &
  SymbolicMemberWrites;

export const symbolicUnknown = (reason: string): SymbolicValue => ({
  kind: "unknown",
  reason,
});
export const symbolicUnknownCount = (reason: string): SymbolicValue => ({
  kind: "unknown",
  reason,
  unknownCount: true,
});
export const symbolicHasUnknownCount = (
  value: SymbolicValue | undefined,
): boolean => value?.kind === "unknown" && value.unknownCount === true;
export const symbolicVariants = (
  value: SymbolicValue,
): readonly SymbolicValue[] =>
  value.kind === "union" ? value.values : [value];
export const symbolicUnion = (
  values: readonly SymbolicValue[],
): SymbolicValue => {
  const unique = [...new Set(values.flatMap(symbolicVariants))];
  return unique.length === 1 ? unique[0]! : { kind: "union", values: unique };
};
export const symbolicTruth = (value: SymbolicValue): boolean | undefined => {
  if (value.kind === "namespace" && value.runtimeValueUnknown) return undefined;
  if (value.kind === "union") {
    const choices = value.values.map(symbolicTruth);
    return choices.length > 0 &&
      choices.every((choice) => choice === choices[0])
      ? choices[0]
      : undefined;
  }
  return value.kind === "literal"
    ? Boolean(value.value)
    : [
          "function",
          "object",
          "namespace",
          "array",
          "record",
          "loader",
          "promise",
          "iterator",
        ].includes(value.kind)
      ? true
      : undefined;
};

export const symbolicCondition = (
  value: SymbolicValue,
  condition: SymbolicCondition,
): SymbolicValue => {
  if (value.kind === "union")
    return symbolicUnion(
      value.values.map((variant) => symbolicCondition(variant, condition)),
    );
  return { ...value, conditions: [...(value.conditions ?? []), condition] };
};

export const symbolicConditionsUnresolved = (
  value: SymbolicValue,
): SymbolicValue => {
  if (value.kind === "union")
    return symbolicUnion(value.values.map(symbolicConditionsUnresolved));
  return { ...value, conditionUnresolved: true };
};
