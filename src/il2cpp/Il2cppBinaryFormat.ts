import { ParseFailureError } from "../domain/parseFailure.js";

export const IL2CPP_NATIVE_CANDIDATES_LIMIT = "native-candidates";

export const IL2CPP_MODULE_ARRAY_CANDIDATES_LIMIT = "module-array-candidates";

export const IL2CPP_BINARY_FAILURE_REASONS = {
  unsupported: [
    "unsupported-container",
    "unsupported-pointer-encoding",
    "unsupported-type-kind",
    "generic-methods-unsupported",
  ],
  capacity: [
    "native-index-capacity",
    "type-nesting-capacity",
    "native-type-text-capacity",
  ],
  malformed: ["malformed-container"],
  linkConflict: [
    "code-gen-modules-not-found",
    "ambiguous-code-gen-module",
    "code-registration-not-found",
    "invalid-method-pointer",
    "invalid-method-token",
    "metadata-registration-not-found",
    "invalid-type",
    "generic-method-registration-not-found",
    "ambiguous-generic-method-registration",
  ],
} as const;

export type Il2cppBinaryFailureReason =
  (typeof IL2CPP_BINARY_FAILURE_REASONS)[keyof typeof IL2CPP_BINARY_FAILURE_REASONS][number];
export type Il2cppBinaryCapacityReason =
  (typeof IL2CPP_BINARY_FAILURE_REASONS.capacity)[number];
type Il2cppBinaryFormatReason = Exclude<
  Il2cppBinaryFailureReason,
  Il2cppBinaryCapacityReason
>;

export type NativeBudgetUnit = "entries" | "bytes" | "frames";

export const IL2CPP_BINARY_FORMAT = "il2cpp-binary";

const isUnsupported = (reason: Il2cppBinaryFormatReason) =>
  (IL2CPP_BINARY_FAILURE_REASONS.unsupported as readonly string[]).includes(
    reason,
  );

export const isIl2cppLinkConflict = (reason: Il2cppBinaryFailureReason) =>
  (IL2CPP_BINARY_FAILURE_REASONS.linkConflict as readonly string[]).includes(
    reason,
  );

export class Il2cppBinaryFormatFailure extends ParseFailureError<
  "malformed" | "unsupported" | "limit"
> {
  readonly unit: NativeBudgetUnit | undefined;
  constructor(reason: Il2cppBinaryFormatReason, message: string);
  constructor(
    reason: Il2cppBinaryCapacityReason,
    message: string,
    maximum: number,
    unit: NativeBudgetUnit,
    limitName?: string,
  );
  constructor(
    readonly reason: Il2cppBinaryFailureReason,
    message: string,
    maximum?: number,
    unit?: NativeBudgetUnit,
    limitName: string = reason,
  ) {
    const detail = `${reason}: ${message}`;
    super(
      maximum !== undefined
        ? {
            kind: "limit",
            format: IL2CPP_BINARY_FORMAT,
            detail,
            limit: { name: limitName, maximum },
          }
        : isUnsupported(reason as Il2cppBinaryFormatReason)
          ? {
              kind: "unsupported",
              format: IL2CPP_BINARY_FORMAT,
              detail,
              undecodedContent: false,
            }
          : { kind: "malformed", format: IL2CPP_BINARY_FORMAT, detail },
    );
    this.unit = unit;
    this.name = "Il2cppBinaryFormatFailure";
  }
}
