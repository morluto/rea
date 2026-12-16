import type { ClientRegistrationDialect } from "./ClientConfigurationDocument.js";

export type NativeStdioIncompatibility =
  | {
      readonly kind:
        | "truthy"
        | "non-nullish"
        | "present"
        | "missing"
        | "nullish"
        | "string"
        | "invalid-string";
      readonly field: string;
    }
  | {
      readonly kind: "required-enum" | "optional-enum";
      readonly field: string;
      readonly values: readonly string[];
      /** Remove a legacy selector when the writer emits its canonical equivalent. */
      readonly preserveOnRewrite?: boolean;
    }
  | { readonly kind: "equals"; readonly field: string; readonly value: string }
  | {
      readonly kind: "all";
      readonly conditions: readonly NativeStdioIncompatibility[];
    };

export type ClientRegistrationConnectionProfile =
  | {
      readonly kind: "flat";
      readonly fields: readonly string[];
      readonly stdio: readonly NativeStdioIncompatibility[];
    }
  | { readonly kind: "cline" }
  | { readonly kind: "commandcode" }
  | {
      readonly kind: "stdio-only";
      readonly documentedFields: readonly string[];
    }
  | { readonly kind: "unavailable"; readonly reason: string };

export interface ClientRegistrationProfile {
  readonly nativeClient: string;
  readonly connection: ClientRegistrationConnectionProfile;
}

export interface ClientRegistrationTarget {
  readonly dialect: ClientRegistrationDialect;
  readonly profile: ClientRegistrationProfile;
}

export const stdioSelectingFields = (
  source: Readonly<Record<string, unknown>>,
  connection: Extract<ClientRegistrationConnectionProfile, { kind: "flat" }>,
): ReadonlySet<string> =>
  new Set(
    connection.stdio.flatMap((condition) => {
      if (
        condition.kind !== "required-enum" &&
        condition.kind !== "optional-enum"
      )
        return [];
      if (condition.preserveOnRewrite === false) return [];
      const value = Object.hasOwn(source, condition.field)
        ? source[condition.field]
        : undefined;
      return typeof value === "string" && condition.values.includes(value)
        ? [condition.field]
        : [];
    }),
  );
