import type { AppleApplicationProjectionResult } from "./appleApplication.js";
import type { JsonValue } from "../jsonValue.js";
import type { ParameterBudget } from "../parameterBudget.js";

export const APPLE_DECLARATION_BUDGET = {
  minimum: 1,
  maximum: 1024 * 1024 * 1024,
  default_value: 256 * 1024 * 1024,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const APPLE_HELPER_SECTIONS = {
  info: "__TEXT,__info_plist",
  launchd: "__TEXT,__launchd_plist",
} as const;

export type AppleHelperPlist = keyof typeof APPLE_HELPER_SECTIONS;

export type ApplePropertyListRead =
  | {
      readonly kind: "read";
      readonly values: Readonly<Record<string, JsonValue>>;
    }
  | { readonly kind: "malformed" | "unknown"; readonly reason: string };

export interface AppleHelperSlice {
  readonly architecture: string;
  readonly plists: Readonly<
    Record<
      AppleHelperPlist,
      ApplePropertyListRead | { readonly kind: "absent" }
    >
  >;
}

export type AppleHelperRead =
  | { readonly kind: "read"; readonly slices: readonly AppleHelperSlice[] }
  | { readonly kind: "unknown"; readonly reason: string };

export interface AppleDeclarationRequest {
  readonly path: string;
  readonly sha256: string;
}

export interface AppleDeclarationRequests {
  readonly plists: readonly AppleDeclarationRequest[];
  readonly helpers: readonly AppleDeclarationRequest[];
}

export interface AppleDeclarations {
  readonly plists: ReadonlyMap<string, ApplePropertyListRead>;
  readonly helpers: ReadonlyMap<string, AppleHelperRead>;
}

export type AppleGraph = Pick<
  AppleApplicationProjectionResult,
  "bundles" | "components" | "symlinks" | "unavailable_components"
>;
