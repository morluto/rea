/**
 * Why a target could not be read: one owned fact, raised once by the format
 * or filesystem owner that established it. Wrappers carry it unchanged.
 *
 * `failure_kind` is the primary machine identifier (RFC 9457's problem type).
 * The coarse `code`, its `category`, the `retry_class`, the recovery and the
 * `details` are all derived from the kind by {@link TARGET_FAILURE_PROJECTIONS}
 * and {@link targetFailureDetails}. See `docs/reference/target-failures.md`.
 *
 * The model describes the target. A caller's cancellation and an admission
 * limit describe the operation, so they keep their own error types
 * (`AnalysisCancelledError`, `AnalysisResourceConstraintError`).
 *
 * Identifiers are lower-case ASCII in American spelling.
 *
 * Areas migrate onto this model one at a time (#14239). The declarative
 * conformance registry under `tests/support/targetFailure/` lists every
 * migrated reader with a fixture per kind. When the last area has migrated,
 * a guard script rejects any other reason vocabulary.
 */

export const TARGET_FAILURE_KINDS = [
  "selection",
  "unrecognized",
  "unsupported",
  "malformed",
  "truncated",
  "integrity",
  "conflict",
  "changed",
  "access",
  "io",
] as const;
export type TargetFailureKind = (typeof TARGET_FAILURE_KINDS)[number];

export interface TargetFailureFacts {
  readonly format: string;
  readonly detail: string;
  readonly offset?: number;
  readonly offsetSpace?: "decompressed";
  readonly field?: string;
}

export interface TruncatedExtent {
  readonly availableBytes: number;
  readonly requiredBytes: number;
}

export interface TargetFailureInput {
  readonly field: string;
  readonly path: string;
}

export type TargetFailure = TargetFailureFacts &
  (
    | { readonly kind: "selection" }
    | { readonly kind: "unrecognized" }
    | {
        readonly kind: "unsupported";
        readonly undecodedContent: boolean;
      }
    | { readonly kind: "malformed" }
    | {
        readonly kind: "truncated";
        readonly extent?: TruncatedExtent;
      }
    | { readonly kind: "integrity" }
    | {
        readonly kind: "conflict";
        readonly inputs: readonly TargetFailureInput[];
      }
    | { readonly kind: "changed" }
    | { readonly kind: "access" }
    | {
        readonly kind: "io";
        readonly transient: boolean;
      }
  );

export type TargetFailureOf<Kind extends TargetFailureKind> = Extract<
  TargetFailure,
  { readonly kind: Kind }
>;

export const FORMAT_TARGET_FAILURE_KINDS = [
  "unrecognized",
  "malformed",
  "truncated",
  "unsupported",
] as const satisfies readonly TargetFailureKind[];
export type FormatTargetFailureKind =
  (typeof FORMAT_TARGET_FAILURE_KINDS)[number];
export type FormatTargetFailure = TargetFailureOf<FormatTargetFailureKind>;

export const isFormatTargetFailureKind = (
  kind: string,
): kind is FormatTargetFailureKind =>
  (FORMAT_TARGET_FAILURE_KINDS as readonly string[]).includes(kind);

export type TargetFailureRetryClass = "never" | "same_call" | "change_first";

export type TargetFailureRecovery =
  | "fix_request"
  | "choose_another_tool"
  | "choose_another_target"
  | "reacquire_complete_file"
  | "replace_or_record_integrity"
  | "check_input_pairing"
  | "retry_on_stable_copy"
  | "fix_permissions"
  | "check_host";

export interface TargetFailureProjection {
  /** A short summary of the kind that does not change per occurrence (RFC 9457 `title`). */
  readonly title: string;
  readonly code:
    | "invalid_request"
    | "unsupported_target"
    | "target_integrity_mismatch"
    | "input_conflict"
    | "artifact_changed"
    | "access_denied"
    | "host_io_failed";
  readonly category:
    | "invalid_input"
    | "unsupported_target"
    | "integrity_mismatch"
    | "unavailable"
    | "execution_failure";
  readonly retryClass: TargetFailureRetryClass;
  readonly recovery: TargetFailureRecovery;
}

export const TARGET_FAILURE_PROJECTIONS = {
  selection: {
    title: "Unselectable",
    code: "invalid_request",
    category: "invalid_input",
    retryClass: "change_first",
    recovery: "fix_request",
  },
  unrecognized: {
    title: "Unrecognized",
    code: "unsupported_target",
    category: "unsupported_target",
    retryClass: "never",
    recovery: "choose_another_tool",
  },
  unsupported: {
    title: "Unsupported",
    code: "unsupported_target",
    category: "unsupported_target",
    retryClass: "never",
    recovery: "choose_another_tool",
  },
  malformed: {
    title: "Malformed",
    code: "unsupported_target",
    category: "unsupported_target",
    retryClass: "never",
    recovery: "choose_another_target",
  },
  truncated: {
    title: "Truncated",
    code: "unsupported_target",
    category: "unsupported_target",
    retryClass: "never",
    recovery: "reacquire_complete_file",
  },
  integrity: {
    title: "Integrity-mismatched",
    code: "target_integrity_mismatch",
    category: "integrity_mismatch",
    retryClass: "never",
    recovery: "replace_or_record_integrity",
  },
  conflict: {
    title: "Conflicting",
    code: "input_conflict",
    category: "invalid_input",
    retryClass: "change_first",
    recovery: "check_input_pairing",
  },
  changed: {
    title: "Changed",
    code: "artifact_changed",
    category: "integrity_mismatch",
    retryClass: "same_call",
    recovery: "retry_on_stable_copy",
  },
  access: {
    title: "Inaccessible",
    code: "access_denied",
    category: "unavailable",
    retryClass: "change_first",
    recovery: "fix_permissions",
  },
  io: {
    title: "Unreadable",
    code: "host_io_failed",
    category: "execution_failure",
    retryClass: "never",
    recovery: "check_host",
  },
} as const satisfies Readonly<
  Record<TargetFailureKind, TargetFailureProjection>
>;

export const unhandledTargetFailureCase = (value: never): never => {
  throw new TypeError(
    `Unhandled target failure case: ${JSON.stringify(value)}`,
  );
};

export const targetFailureRetryClass = (
  failure: TargetFailure,
): TargetFailureRetryClass =>
  failure.kind === "io" && failure.transient
    ? "same_call"
    : TARGET_FAILURE_PROJECTIONS[failure.kind].retryClass;

type DetailValue =
  | string
  | number
  | readonly Readonly<Record<string, string>>[];

export const targetFailureDetails = (
  failure: TargetFailure,
): Readonly<Record<string, DetailValue>> => {
  const common = {
    failure_kind: failure.kind,
    format: failure.format,
    ...(failure.offset === undefined ? {} : { offset: failure.offset }),
    ...(failure.offsetSpace === undefined
      ? {}
      : { offset_space: failure.offsetSpace }),
    ...(failure.field === undefined ? {} : { field: failure.field }),
  };
  switch (failure.kind) {
    case "truncated":
      return {
        ...common,
        ...(failure.extent === undefined
          ? {}
          : {
              available_bytes: failure.extent.availableBytes,
              required_bytes: failure.extent.requiredBytes,
            }),
      };
    case "conflict":
      return {
        ...common,
        inputs: failure.inputs.map(({ field, path }) => ({ field, path })),
      };
    case "selection":
    case "unrecognized":
    case "unsupported":
    case "malformed":
    case "integrity":
    case "changed":
    case "access":
    case "io":
      return common;
    default:
      return unhandledTargetFailureCase(failure);
  }
};

export interface TargetFailureAlternatives {
  readonly operations?: readonly string[];
  readonly providers?: readonly string[];
}

export interface TargetFailureSpelling {
  readonly operation: (operation: string) => string;
  readonly provider: (providerId: string) => string;
}

export const MCP_TARGET_FAILURE_SPELLING: TargetFailureSpelling = {
  operation: (operation) => operation,
  provider: (providerId) => `open_binary with provider_id "${providerId}"`,
};

export interface TargetFailureRecoveryFacts {
  readonly operation: string;
  readonly kind: TargetFailureKind;
  readonly format: string;
  readonly inputFields?: readonly string[];
  readonly transient?: boolean;
  readonly alternatives?: TargetFailureAlternatives;
}

const listed = (names: readonly string[]): string =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} or ${names.at(-1) ?? ""}`;

const alternativeClause = (
  alternatives: TargetFailureAlternatives | undefined,
  spelling: TargetFailureSpelling,
): string => {
  const operations = (alternatives?.operations ?? []).map(spelling.operation);
  const providers = (alternatives?.providers ?? []).map(spelling.provider);
  if (operations.length > 0 && providers.length > 0)
    return `Use ${listed(operations)} for this target, or reopen it with ${listed(providers)}`;
  if (operations.length > 0) return `Use ${listed(operations)} for this target`;
  if (providers.length > 0)
    return `Reopen this target with ${listed(providers)}`;
  return "Choose another operation or provider for this target";
};

export const renderTargetFailureRecovery = (
  facts: TargetFailureRecoveryFacts,
  spelling: TargetFailureSpelling,
): string => {
  const operation = spelling.operation(facts.operation);
  const { recovery } = TARGET_FAILURE_PROJECTIONS[facts.kind];
  switch (recovery) {
    case "fix_request":
      return "Correct the request so it names a valid target for this operation, then retry.";
    case "choose_another_tool":
      return `The selected target's ${facts.format} form is outside what ${operation} reads. ${alternativeClause(facts.alternatives, spelling)}.`;
    case "choose_another_target":
      return `The selected target's ${facts.format} bytes break that format's rules where ${operation} reads them. The request arguments are not at fault, so changing them will not help. ${alternativeClause(facts.alternatives, spelling)}, or select a well-formed copy.`;
    case "reacquire_complete_file":
      return `The selected target's ${facts.format} bytes end before a structure they declare. The request arguments are not at fault. Re-acquire the complete file and retry; do not pad or cut the bytes.`;
    case "replace_or_record_integrity":
      return "The target's bytes contradict a checksum or digest they declare. Get a fresh copy, or rerun with integrity_policy=record-and-continue to keep the observed bytes as untrusted.";
    case "check_input_pairing":
      return `The selected inputs (${facts.inputFields === undefined || facts.inputFields.length === 0 ? "all inputs" : facts.inputFields.join(", ")}) each parse but disagree, so neither is reported as damaged. Select inputs from the same build. If they are from the same build, either may be damaged or its layout may be outside coverage; each input can still be read on its own.`;
    case "retry_on_stable_copy":
      return "The target changed while it was read. Retry once it is stable, or copy it first.";
    case "fix_permissions":
      return "Host permissions denied the read. Grant read access to the selected path, then retry.";
    case "check_host":
      return facts.transient === true
        ? "The host reported a transient read failure. Retry with backoff."
        : "The host could not read the target. Check the device and file before retrying.";
    default:
      return unhandledTargetFailureCase(recovery);
  }
};

export const targetFailureRecovery = (
  operation: string,
  failure: TargetFailure,
  alternatives?: TargetFailureAlternatives,
  spelling: TargetFailureSpelling = MCP_TARGET_FAILURE_SPELLING,
): string =>
  renderTargetFailureRecovery(
    {
      operation,
      kind: failure.kind,
      format: failure.format,
      ...(failure.kind === "conflict"
        ? { inputFields: failure.inputs.map(({ field }) => field) }
        : {}),
      transient: failure.kind === "io" && failure.transient,
      ...(alternatives === undefined ? {} : { alternatives }),
    },
    spelling,
  );
