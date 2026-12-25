import { z } from "zod";

export type JavaScriptSemanticPrimitive = string | number | boolean | null;

export const javaScriptSemanticResourceLimitSchema = z.enum([
  "primitive-candidates",
  "primitive-bytes",
  "expression-depth",
  "getter-expansion",
  "alias-selections",
]);

export type JavaScriptSemanticResourceLimit = z.infer<
  typeof javaScriptSemanticResourceLimitSchema
>;

type JavaScriptSemanticObjectValue = {
  readonly status: "object";
  readonly properties: readonly JavaScriptSemanticProperty[];
} & (
  | {
      readonly unknownProperties: false;
      readonly omittedProperties: 0;
    }
  | {
      readonly unknownProperties: true;
      readonly omittedProperties: number | null;
    }
);

type JavaScriptSemanticArrayValue = {
  readonly status: "array";
  readonly items: readonly JavaScriptSemanticProperty[];
} & (
  | {
      readonly unknownItems: false;
      readonly omittedItems: 0;
    }
  | {
      readonly unknownItems: true;
      readonly omittedItems: number | null;
    }
);

export type JavaScriptSemanticValue =
  | {
      readonly status: "literal";
      readonly value: JavaScriptSemanticPrimitive;
    }
  | {
      readonly status: "union";
      readonly values: readonly JavaScriptSemanticPrimitive[];
    }
  | JavaScriptSemanticObjectValue
  | JavaScriptSemanticArrayValue
  | {
      readonly status: "unknown" | "ambiguous" | "cycle";
      readonly reason: string;
      readonly resourceLimit?: JavaScriptSemanticResourceLimit;
    };

export interface JavaScriptSemanticProperty {
  readonly name: string;
  readonly value: JavaScriptSemanticValue;
  readonly presence: JavaScriptSemanticSlotPresence;
}

export type JavaScriptSemanticSlotPresence =
  | "present"
  | "absent"
  | "unknown-coverage";
