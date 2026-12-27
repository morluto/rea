import { ParseFailureError } from "../domain/parseFailure.js";
import type { TargetFailureOf } from "../domain/targetFailure.js";
import type {
  DEB_PACKAGE_LIMIT_MAXIMA,
  DebPackage,
} from "../domain/deb/debPackage.js";

type DebFormatKind = "malformed" | "unsupported" | "truncated";

export class DebPackageFormatFailure extends ParseFailureError<DebFormatKind> {
  constructor(
    failure: TargetFailureOf<DebFormatKind>,
    readonly partial?: DebPackage,
    options?: ErrorOptions,
  ) {
    super(failure, options);
    this.name = "DebPackageFormatFailure";
  }
}

export const debFormatFailure = (
  kind: DebFormatKind,
  detail: string,
  options?: ErrorOptions,
) =>
  new DebPackageFormatFailure(
    kind === "unsupported"
      ? { kind, format: "deb", detail, undecodedContent: true }
      : { kind, format: "deb", detail },
    undefined,
    options,
  );

export class DebPackageCapacityFailure extends ParseFailureError<"limit"> {
  constructor(
    readonly resource: Exclude<
      keyof typeof DEB_PACKAGE_LIMIT_MAXIMA,
      "max_file_bytes"
    >,
    readonly maximum: number,
    message: string,
    readonly partial?: DebPackage,
    options?: ErrorOptions,
  ) {
    super(
      {
        kind: "limit",
        format: "deb",
        detail: message,
        limit: { name: resource, maximum },
      },
      options,
    );
    this.name = "DebPackageCapacityFailure";
  }
}

export const DEB_PACKAGE_FIXED_ALLOWANCES = {
  ar_member_name_bytes: "The ar member name allowance",
  tar_extension_headers: "The tar extension header allowance",
  relationship_alternatives: "The control relationship alternatives allowance",
  zstd_window_bytes: "The Zstandard decoder window allowance",
  xz_dictionary_bytes: "The XZ LZMA2 dictionary allowance",
} as const;

export class DebPackageAllowanceFailure extends ParseFailureError<"limit"> {
  constructor(
    readonly allowance: keyof typeof DEB_PACKAGE_FIXED_ALLOWANCES,
    readonly maximum: number,
    message: string,
    readonly partial?: DebPackage,
    options?: ErrorOptions,
  ) {
    super(
      {
        kind: "limit",
        format: "deb",
        detail: message,
        limit: { name: allowance, maximum },
      },
      options,
    );
    this.name = "DebPackageAllowanceFailure";
  }
}
