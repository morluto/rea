import type { JsonValue } from "./jsonValue.js";
import type { SelectorRecovery } from "./selectorRecovery.js";
import type { AnalysisParameterLimit } from "./analysisSettings.js";
import type { FixedAllowance } from "./fixedAllowanceRemediation.js";
import type {
  AmbiguousSelector,
  HostCapacityAdmission,
} from "./analysisRefusal.js";
import type { ArtifactIntegrityCheck } from "./artifactOperationError.js";
import {
  TARGET_FAILURE_PROJECTIONS,
  type TargetFailure,
  type TargetFailureFacts,
  type TargetFailureKind,
  type TargetFailureOf,
} from "./targetFailure.js";
import {
  AnalysisError,
  type AnalysisErrorOptions,
  type ExclusiveLimitOrRemediation,
} from "./analysisErrorBase.js";

/**
 * The selected target at `path` could not be read, for the reason its owner
 * established. The failure's `kind` alone selects the public code, category,
 * retryability and recovery; see {@link TARGET_FAILURE_PROJECTIONS}.
 */
export class AnalysisTargetFailureError extends AnalysisError {
  readonly _tag = "AnalysisTargetFailureError";
  readonly failure: TargetFailure;
  constructor(
    readonly operation: string,
    readonly path: string,
    failure: TargetFailure,
    options?: AnalysisErrorOptions,
  ) {
    super(
      `${TARGET_FAILURE_PROJECTIONS[failure.kind].title} ${failure.format} target for ${operation} at ${path}: ${failure.detail}`,
      options,
    );
    this.failure = Object.freeze({ ...failure });
  }
}

/** Where an unsupported or unrecognized target's owner located the failure. */
type TargetFormSite = Pick<TargetFailureFacts, "offset" | "field">;

/**
 * The target at `path` holds `format` in a form outside what `operation`
 * reads. `undecodedContent` says the target holds the content in that form.
 * Name the operations or providers that read it in `options.related`.
 */
export const unsupportedTarget = (
  operation: string,
  path: string,
  format: string,
  detail: string,
  {
    undecodedContent = false,
    offset,
    field,
    ...options
  }: AnalysisErrorOptions &
    TargetFormSite & { readonly undecodedContent?: boolean } = {},
): AnalysisTargetFailureError =>
  new AnalysisTargetFailureError(
    operation,
    path,
    {
      kind: "unsupported",
      format,
      detail,
      undecodedContent,
      ...(offset === undefined ? {} : { offset }),
      ...(field === undefined ? {} : { field }),
    },
    options,
  );

/** No reader of `format` claims the target at `path` for `operation`. */
export const unrecognizedTarget = (
  operation: string,
  path: string,
  format: string,
  detail: string,
  options: AnalysisErrorOptions = {},
): AnalysisTargetFailureError =>
  new AnalysisTargetFailureError(
    operation,
    path,
    { kind: "unrecognized", format, detail },
    options,
  );

/** The failure of `error` when it is a target failure of one of `kinds`. */
export const targetFailureOfKind = <Kind extends TargetFailureKind>(
  error: unknown,
  ...kinds: readonly Kind[]
): TargetFailureOf<Kind> | undefined =>
  error instanceof AnalysisTargetFailureError &&
  (kinds as readonly TargetFailureKind[]).includes(error.failure.kind)
    ? (error.failure as TargetFailureOf<Kind>)
    : undefined;

/** An analysis or transport resource failure, distinct from malformed input or unsupported coverage. */
export const ANALYSIS_RESOURCE_KINDS = [
  "memory",
  "cpu",
  "file-size",
  "transport",
  "capacity",
] as const;

/** A measured resource constraint or bounded admission refusal. */
export class AnalysisResourceConstraintError extends AnalysisError {
  readonly _tag = "AnalysisResourceConstraintError";
  /**
   * The one recovery this refusal carries. A fixed allowance and a separate
   * remediation sentence do not co-occur; retryability belongs to that same
   * object.
   */
  readonly recovery: ResourceConstraintRecovery;
  /**
   * Whether the refused request reached its peer: false when it was refused
   * before anything was sent, true when the peer received it and may have
   * acted on it. Undefined when the producer does not know.
   */
  readonly requestSent: boolean | undefined;

  constructor(
    readonly operation: string,
    readonly resource: (typeof ANALYSIS_RESOURCE_KINDS)[number],
    readonly reason: string,
    readonly reportedLimits: Readonly<Record<string, JsonValue>> | null,
    options?: ExclusiveLimitOrRemediation &
      ResourceConstraintRecovery & { readonly requestSent?: boolean },
  ) {
    super(`Resource constraint during ${operation}: ${reason}`, options);
    this.recovery = resourceConstraintRecoveryFrom(options);
    this.requestSent = options?.requestSent;
  }

  /** Projection of `recovery`. Absent when recovery names a fixed allowance. */
  get remediationAction(): string | undefined {
    return this.recovery.remediationAction;
  }

  /**
   * Projection of `recovery`. The fixed format, decoder, or capture allowance
   * that refused the request. Worker limits and host resources do not raise
   * it, so recovery derives from this allowance rather than from `resource`.
   */
  get fixedAllowance(): FixedAllowance | undefined {
    return this.recovery.fixedAllowance;
  }

  /** Launch-derived host admission facts, preserved through reattribution. */
  get hostCapacity(): HostCapacityAdmission | undefined {
    return this.recovery.hostCapacity;
  }

  /**
   * Projection of `recovery`. Whether retrying the same request can succeed.
   * A caller-selected bound is deterministic for the same input, so it is not
   * retryable even when its resource kind would otherwise be treated as
   * admission capacity.
   */
  get retryable(): boolean | undefined {
    return this.recovery.retryable;
  }
}

/** Refuse a measured heap shortfall while retaining the producer's byte counts and recovery. */
export const measuredHeapConstraint = (
  operation: string,
  reason: string,
  reportedLimits: Readonly<Record<string, JsonValue>>,
  remediationAction: string,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    "memory",
    reason,
    reportedLimits,
    {
      measuredExhaustion: true,
      remediationAction,
    },
  );

export const UNREADABLE_ANALYSIS_OUTPUT_CLASSIFICATION = {
  code: "unreadable_output",
  category: "execution_failure",
  retry: "never",
} as const;

const REVIEW_UNREADABLE_ANALYSIS_OUTPUT =
  "Review the reported details and any captured provider output. Correct the cause before retrying.";

export const ANALYSIS_CANCELLED_CLASSIFICATION = {
  code: "cancelled",
  category: "cancelled",
  retry: "same_call",
} as const;

const resourceConstraintRecoveryFrom = (
  options: ResourceConstraintRecovery | undefined,
): ResourceConstraintRecovery => {
  if (options?.hostCapacity !== undefined)
    return {
      hostCapacity: {
        ...options.hostCapacity,
        derivation: { ...options.hostCapacity.derivation },
      },
      retryable: false,
    };
  if (options?.fixedAllowance !== undefined)
    return {
      fixedAllowance: options.fixedAllowance,
      ...(options.retryable === undefined
        ? {}
        : { retryable: options.retryable }),
    };
  return {
    ...(options?.remediationAction === undefined
      ? {}
      : { remediationAction: options.remediationAction }),
    ...(options?.measuredExhaustion === undefined
      ? {}
      : { measuredExhaustion: options.measuredExhaustion }),
    ...(options?.retryable === undefined
      ? {}
      : { retryable: options.retryable }),
  };
};

/**
 * Re-attribute a resource refusal to another operation. Recovery and the
 * structured setting limit travel with it; a new error that keeps only the
 * sentence drops the setting, source, and effective value.
 */
export const reattributedResourceConstraint = (
  operation: string,
  error: AnalysisResourceConstraintError,
  options?: Omit<AnalysisErrorOptions, "limit">,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    error.resource,
    error.reason,
    error.reportedLimits,
    {
      ...options,
      ...resourceConstraintRecovery(error),
      ...(error.related === undefined ? {} : { related: error.related }),
      ...(error.requestSent === undefined
        ? {}
        : { requestSent: error.requestSent }),
    },
  );

/**
 * Refuse at a fixed ceiling that its producer named. The ceiling carries its
 * own value and recovery, so no other limit is reported beside it, and the
 * unchanged request is not retryable.
 */
export const fixedCeilingConstraint = (
  operation: string,
  resource: (typeof ANALYSIS_RESOURCE_KINDS)[number],
  reason: string,
  ceiling: FixedAllowance,
  options?: AnalysisErrorOptions,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(operation, resource, reason, null, {
    ...options,
    retryable: false,
    fixedAllowance: ceiling,
  });

/**
 * Project an observed file size against the per-call parameter that refused
 * it. The typed `limit` carries the measured need, so the shared adjustable
 * budget formatter derives recovery in the delivering adapter's spelling (the
 * CLI names `--max-file-bytes` and the command). A hand-written sentence here
 * would bypass that and drop the adapter's spelling.
 */
export const parameterFileSizeConstraint = (
  operation: string,
  reason: string,
  limit: AnalysisParameterLimit,
  observedBytes: bigint | undefined,
  options?: AnalysisErrorOptions,
): AnalysisResourceConstraintError => {
  if (observedBytes !== undefined && observedBytes > BigInt(limit.maximum))
    return fixedCeilingConstraint(
      operation,
      "file-size",
      reason,
      {
        name: `${limit.parameter} maximum`,
        kind: "input",
        limit: limit.maximum,
        unit: limit.unit,
      },
      options,
    );
  const { parameter, effective_value: effective } = limit;
  const required =
    observedBytes === undefined ||
    observedBytes > BigInt(Number.MAX_SAFE_INTEGER)
      ? undefined
      : Number(observedBytes);
  return new AnalysisResourceConstraintError(
    operation,
    "file-size",
    reason,
    {
      [parameter]: effective,
      ...(required === undefined ? {} : { observed_file_bytes: required }),
    },
    {
      ...options,
      retryable: false,
      limit: {
        ...limit,
        ...(required === undefined ? {} : { required_value: required }),
      },
    },
  );
};

/**
 * Refuse while shared host capacity, such as open file descriptors, is
 * occupied. It clears when other work releases it, so the unchanged request
 * is retryable; the producer names how to free it.
 */
export const occupiedHostCapacityConstraint = (
  operation: string,
  reason: string,
  reportedLimits: Readonly<Record<string, JsonValue>>,
  options: Omit<AnalysisErrorOptions, "limit"> & {
    readonly limit?: undefined;
    readonly remediationAction: string;
  },
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    "capacity",
    reason,
    reportedLimits,
    { ...options, retryable: true, measuredExhaustion: true },
  );

/**
 * Refuse at a session setting the caller can change. The structured limit is
 * that setting. A parser limit still goes through `parseLimitConstraint`.
 */
export const sessionSettingConstraint = (
  operation: string,
  resource: (typeof ANALYSIS_RESOURCE_KINDS)[number],
  reason: string,
  reportedLimits: Readonly<Record<string, JsonValue>> | null,
  options: Omit<AnalysisErrorOptions, "limit"> & {
    readonly limit: NonNullable<AnalysisErrorOptions["limit"]>;
    readonly remediationAction?: never;
    readonly requestSent?: boolean;
  },
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    resource,
    reason,
    reportedLimits,
    { ...options, retryable: false },
  );

/** Carry one refusal's recovery to an error re-attributed or redacted elsewhere. */
export const resourceConstraintRecovery = (
  error: AnalysisResourceConstraintError,
  text: (value: string) => string = (value) => value,
): ExclusiveLimitOrRemediation & ResourceConstraintRecovery => {
  const recovery = error.recovery;
  if (recovery.hostCapacity !== undefined)
    return {
      hostCapacity: {
        ...recovery.hostCapacity,
        derivation: {
          ...recovery.hostCapacity.derivation,
          source: text(recovery.hostCapacity.derivation.source),
        },
      },
      retryable: false,
    };
  const mapped =
    recovery.fixedAllowance !== undefined
      ? {
          fixedAllowance: {
            ...recovery.fixedAllowance,
            name: text(recovery.fixedAllowance.name),
            ...(recovery.fixedAllowance.narrowing === undefined
              ? {}
              : { narrowing: text(recovery.fixedAllowance.narrowing) }),
          },
          ...(recovery.retryable === undefined
            ? {}
            : { retryable: recovery.retryable }),
        }
      : {
          ...(recovery.remediationAction === undefined
            ? {}
            : { remediationAction: text(recovery.remediationAction) }),
          ...(recovery.measuredExhaustion === undefined
            ? {}
            : { measuredExhaustion: recovery.measuredExhaustion }),
          ...(recovery.retryable === undefined
            ? {}
            : { retryable: recovery.retryable }),
        };
  const limit = error.limit;
  if (limit === undefined) return mapped;
  if ("control_kind" in limit && limit.control_kind === "environment")
    return { ...mapped, limit };
  return {
    limit,
    ...("measuredExhaustion" in recovery &&
    recovery.measuredExhaustion !== undefined
      ? { measuredExhaustion: recovery.measuredExhaustion }
      : {}),
    ...(recovery.retryable === undefined
      ? {}
      : { retryable: recovery.retryable }),
  };
};

/**
 * Producer-specific recovery, a fixed allowance, or a launch-derived host admission.
 * `measuredExhaustion` declares an observed runtime exhaustion or occupied
 * admission rather than a refusal, so recovery follows the resource kind.
 */
export type ResourceConstraintRecovery =
  | {
      readonly remediationAction?: string;
      readonly fixedAllowance?: never;
      readonly hostCapacity?: never;
      readonly measuredExhaustion?: true;
      readonly retryable?: boolean;
    }
  | {
      readonly fixedAllowance: FixedAllowance;
      readonly hostCapacity?: never;
      readonly remediationAction?: never;
      readonly retryable?: boolean;
    }
  | {
      readonly hostCapacity: HostCapacityAdmission;
      readonly limit?: undefined;
      readonly fixedAllowance?: never;
      readonly remediationAction?: never;
      readonly measuredExhaustion?: never;
      readonly retryable?: false;
    };

/** Provider-neutral invalid analysis input or output at an application boundary. */
export class AnalysisProtocolError extends AnalysisError {
  readonly _tag = "AnalysisProtocolError";

  override ownPresentation() {
    return {
      ...UNREADABLE_ANALYSIS_OUTPUT_CLASSIFICATION,
      remediation: REVIEW_UNREADABLE_ANALYSIS_OUTPUT,
    };
  }
}

/**
 * How an input refusal relates to the advertised input contract.
 *
 * A contract violation (missing, unknown, mistyped or malformed arguments)
 * may leave recovery to the shared schema guidance. A refusal whose arguments
 * conform cannot be corrected by re-reading the schema, so its producer must
 * name the outcome and the next step; an ambiguous selection's refusal names
 * its own recovery.
 */
export type AnalysisInputErrorOptions = AnalysisErrorOptions &
  (
    | {
        readonly conformsToInputContract?: false;
        readonly userMessage?: string;
        /** Refusal-specific correction beside the input-contract advice. */
        readonly remediationAction?: string;
        readonly ambiguousSelector?: never;
      }
    | {
        readonly conformsToInputContract: true;
        readonly userMessage: string;
        readonly remediationAction: string;
        readonly ambiguousSelector?: never;
      }
    | {
        readonly conformsToInputContract: true;
        readonly userMessage: string;
        readonly selectorRecovery: SelectorRecovery;
        readonly remediationAction?: never;
        readonly ambiguousSelector?: never;
      }
    | {
        readonly conformsToInputContract?: true;
        readonly userMessage?: string;
        readonly remediationAction?: string;
        readonly ambiguousSelector: AmbiguousSelector;
      }
  );

/** Caller input failed provider-neutral application parsing. */
export class AnalysisInputError extends AnalysisError {
  readonly _tag = "AnalysisInputError";
  override readonly userMessage: string | undefined;
  /** Refusal-specific correction, when the generic input-contract advice cannot fix it. */
  readonly remediationAction: string | undefined;
  /**
   * The refused values satisfy the advertised input contract; the selected
   * target lacks the requested fact for them. Re-reading the schema cannot
   * correct such a refusal, so it carries no input-contract recovery.
   */
  readonly conformsToInputContract: boolean;
  /** A schema-valid selector that matched several candidates. */
  readonly ambiguousSelector: AmbiguousSelector | undefined;

  constructor(
    readonly operation: string,
    options?: AnalysisInputErrorOptions,
    readonly issues: readonly AnalysisInputIssue[] = [],
  ) {
    super(`Invalid analysis input for ${operation}`, options);
    this.userMessage = options?.userMessage;
    this.remediationAction = options?.remediationAction;
    this.ambiguousSelector = options?.ambiguousSelector;
    // An ambiguous selection conforms to the schema; the contract is not at fault.
    this.conformsToInputContract =
      options?.conformsToInputContract ??
      options?.ambiguousSelector !== undefined;
  }
}

/** Secret-safe correction metadata for one rejected caller argument. */
export interface AnalysisInputIssue {
  readonly path: readonly (string | number)[];
  readonly reason:
    | "unknown_argument"
    | "missing_argument"
    | "invalid_type"
    | "out_of_range"
    | "invalid_value"
    | "invalid_format";
  /** Schema-authored correction guidance for cross-field or custom checks. */
  readonly message?: string;
  readonly expected?: JsonValue;
  /** Producer-examined facts about the refused value, such as its location and shape. */
  readonly observed?: JsonValue;
  readonly minimum?: number;
  readonly maximum?: number;
}

/** Refusal-specific context a producer projects with an output failure. */
export interface AnalysisOutputErrorOptions extends AnalysisErrorOptions {
  /** Caller-facing explanation for a deterministic, diagnosable refusal. */
  readonly userMessage?: string;
  readonly remediationAction?: string;
  readonly cleanupOnly?: boolean;
}

/** Provider output failed provider-neutral application parsing. */
export class AnalysisOutputError extends AnalysisError {
  readonly _tag = "AnalysisOutputError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;
  readonly cleanupOnly: boolean;

  constructor(
    readonly operation: string,
    readonly reason: string,
    options?: AnalysisOutputErrorOptions,
  ) {
    super(`Invalid analysis output for ${operation}: ${reason}`, options);
    this.userMessage = options?.userMessage;
    this.remediationAction = options?.remediationAction;
    this.cleanupOnly = options?.cleanupOnly ?? false;
  }

  override ownPresentation() {
    return {
      ...UNREADABLE_ANALYSIS_OUTPUT_CLASSIFICATION,
      remediation:
        this.remediationAction ??
        this.userMessage ??
        REVIEW_UNREADABLE_ANALYSIS_OUTPUT,
    };
  }
}

/** Selected provider cannot execute a declared analysis operation. */
export class AnalysisCapabilityUnavailableError extends AnalysisError {
  readonly _tag = "AnalysisCapabilityUnavailableError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;
  /** General recovery used only when a consumer has no more specific action. */
  readonly fallbackRemediationAction: string | undefined;
  readonly siblingOperations: readonly string[] | undefined;
  readonly siblingReasons: Readonly<Record<string, string>> | undefined;
  /**
   * Whether the capability can become available: `same_call` when the
   * condition may clear by itself, `change_first` when the caller must act
   * first (such as settling a debugger inferior), `never` when the provider
   * does not support the operation. Incomplete cleanup is applied once, by
   * the projection.
   */
  readonly retry: "same_call" | "change_first" | "never";
  /** The unchanged request may succeed once the condition clears. */
  get retryable(): boolean {
    return this.retry === "same_call" && !this.cleanupIncomplete;
  }
  /**
   * Operations the caller can run now that observe part of what this one
   * would answer; the remediation states what they do not establish.
   */
  readonly alternatives: readonly string[];

  constructor(
    readonly providerId: string,
    readonly operation: string,
    readonly reason: string,
    options?: AnalysisErrorOptions & {
      readonly userMessage?: string;
      readonly remediationAction?: string;
      readonly fallbackRemediationAction?: string;
      readonly siblingOperations?: readonly string[];
      readonly siblingReasons?: Readonly<Record<string, string>>;
      readonly retry?: "same_call" | "change_first" | "never";
      readonly alternatives?: readonly string[];
    },
  ) {
    super(
      `Provider ${providerId} cannot execute ${operation}: ${reason}`,
      options,
    );
    this.userMessage = options?.userMessage;
    this.remediationAction = options?.remediationAction;
    this.fallbackRemediationAction = options?.fallbackRemediationAction;
    this.siblingOperations = options?.siblingOperations;
    this.siblingReasons = options?.siblingReasons;
    this.retry = options?.retry ?? "never";
    this.alternatives = Object.freeze([...(options?.alternatives ?? [])]);
  }
}

/**
 * Cancellation, by the caller or by REA closing the work's owner, won before
 * provider-neutral work completed. Build it with `cancelledBy`, which requires
 * the reason; `cause` holds that reason.
 */
export class AnalysisCancelledError extends AnalysisError {
  readonly _tag = "AnalysisCancelledError";
  override readonly userMessage: string | undefined;

  constructor(
    readonly operation: string,
    options?: AnalysisErrorOptions & {
      readonly userMessage?: string;
    },
  ) {
    super(`Analysis operation was cancelled: ${operation}`, options);
    this.userMessage = options?.userMessage;
  }

  override ownPresentation() {
    return {
      ...ANALYSIS_CANCELLED_CLASSIFICATION,
      remediation: this.userMessage ?? "Start the analysis again when ready.",
    };
  }
}

/** Why REA ended work on its own authority when no caller abort exists. */
export type OwnerCancellationKind =
  /** The provider, session, or service owning the work was closed or disposed. */
  | "owner-closed"
  /**
   * The owner of a shared provider startup closed it. Startup consumers compare
   * a startup signal's reason with this one to tell owner closure from a
   * caller's cancellation, so only that startup's owner may abort with it.
   */
  | "startup-owner-closed"
  /**
   * A bound REA set on its own work elapsed. The owner that set it reports the
   * timeout; this reason only ends the bounded wait or request.
   */
  | "deadline-elapsed"
  /**
   * REA stopped work whose result nobody will consume: its wait settled, its
   * consumer closed, the last waiter left, or a sibling already failed.
   */
  | "no-longer-needed";

const OWNER_CANCELLATION_MESSAGES: Readonly<
  Record<OwnerCancellationKind, string>
> = {
  "owner-closed": "REA closed the owner of this operation before it completed",
  "startup-owner-closed":
    "REA closed the owner of this operation before it completed",
  "deadline-elapsed": "An internal REA bound on this operation elapsed",
  "no-longer-needed": "REA stopped work whose result is no longer needed",
};

/**
 * A cancellation REA initiated itself, such as a provider closing. It stands
 * in for a caller abort reason, so it is never mistaken for one.
 */
export class OwnerCancellation extends Error {
  override readonly name = "OwnerCancellation";
  private constructor(readonly kind: OwnerCancellationKind) {
    super(OWNER_CANCELLATION_MESSAGES[kind]);
  }

  /**
   * One shared reason per kind, so repeated owner cancellations compare equal
   * the way repeated observations of one caller abort do.
   */
  static readonly ownerClosed = new OwnerCancellation("owner-closed");

  /** Reserved for the owner of a `SharedStartupAttempt`; see its kind. */
  static readonly startupOwnerClosed = new OwnerCancellation(
    "startup-owner-closed",
  );

  /** An internal bound elapsed; see its kind. */
  static readonly deadlineElapsed = new OwnerCancellation("deadline-elapsed");

  /** Work nobody will consume was stopped; see its kind. */
  static readonly noLongerNeeded = new OwnerCancellation("no-longer-needed");
}

/** How the caller ended work, as the CLI, MCP or HTTP adapter observed it. */
export type CallerAbortKind =
  /** The CLI or direct-analysis process received SIGINT. */
  | "interrupt"
  /** The CLI or direct-analysis process received SIGTERM. */
  | "terminate"
  /** The MCP client sent `notifications/cancelled` for the request. */
  | "request-cancelled"
  /** The MCP or HTTP client left before its request settled. */
  | "client-disconnected";

const CALLER_ABORT_MESSAGES: Readonly<Record<CallerAbortKind, string>> = {
  interrupt: "The caller interrupted this operation (SIGINT)",
  terminate: "The caller terminated this operation (SIGTERM)",
  "request-cancelled": "The MCP client cancelled this request",
  "client-disconnected": "The client disconnected before this request settled",
};

/**
 * The abort reason an adapter gives when its caller ends work. It is the
 * platform's `AbortError` shape, so consumers that recognize a platform abort
 * keep recognizing it, and it records which adapter observed the abort and any
 * reason the client supplied. Like any caller reason it is opaque: its kind
 * never establishes failure origin or cleanup authority.
 */
export class CallerAbort extends DOMException {
  constructor(
    readonly kind: CallerAbortKind,
    /** The client's own stated reason, such as an MCP cancellation's `reason`. */
    readonly clientReason?: unknown,
  ) {
    super(CALLER_ABORT_MESSAGES[kind], "AbortError");
  }

  /** The reason for a process signal delivered to a one-shot command. */
  static forProcessSignal(signal: "SIGINT" | "SIGTERM"): CallerAbort {
    return new CallerAbort(signal === "SIGINT" ? "interrupt" : "terminate");
  }
}

/** A caller abort reason recovered from an earlier observation of that abort. */
export interface CarriedCancellationReason {
  readonly carried: unknown;
}

/** Mark a reason already observed from the caller's abort, such as an inner failure's recorded reason. */
export const carriedReason = (reason: unknown): CarriedCancellationReason => ({
  carried: reason,
});

/**
 * Where a cancellation's reason comes from:
 * - an aborted signal, whose `reason` is the caller's (or parent operation's) reason;
 * - an earlier `AnalysisCancelledError`, whose reason is carried unchanged;
 * - a reason carried from another earlier observation;
 * - an owner cancellation that REA initiated itself.
 */
export type CancellationReason =
  | AbortSignal
  | AnalysisCancelledError
  | CarriedCancellationReason
  | OwnerCancellation;

/** A signal observed aborted, so its `reason` is the cancellation's reason. */
export type AbortedSignal = AbortSignal & { readonly aborted: true };

/** Whether an optional signal has aborted; narrows it to pass to `cancelledBy`. */
export const isAborted = (
  signal: AbortSignal | undefined,
): signal is AbortedSignal => signal?.aborted === true;

/** Options for a cancellation; its cause is always the required reason. */
export type CancelledOptions = Omit<AnalysisErrorOptions, "cause"> & {
  readonly cause?: never;
  readonly userMessage?: string;
};

// Signals are matched structurally last: callers and tests may pass an
// AbortSignal implementation from another realm or a signal-shaped fake.
const cancellationCause = (reason: CancellationReason): unknown => {
  if (reason instanceof AnalysisCancelledError) return reason.cause;
  if (reason instanceof OwnerCancellation) return reason;
  if ("carried" in reason) return reason.carried;
  return reason.reason;
};

/** The one constructor for a cancellation: its reason is required. */
export const cancelledBy = (
  operation: string,
  reason: CancellationReason,
  options?: CancelledOptions,
): AnalysisCancelledError =>
  new AnalysisCancelledError(operation, {
    ...options,
    cause: cancellationCause(reason),
  });

/**
 * A provider's recovery for its elapsed deadline: which deadline elapsed, the
 * setting or action that changes it, the accepted setting, and the facts that
 * explain it.
 */
export interface AnalysisTimeoutRecovery {
  /** Provider-specific explanation of which deadline elapsed. */
  readonly userMessage?: string;
  /** Provider-specific setting or action that changes that deadline. */
  readonly remediationAction?: string;
  readonly limit?: AnalysisErrorOptions["limit"];
  readonly diagnostics?: AnalysisErrorOptions["diagnostics"];
}

/** Provider-neutral operation exceeded its declared execution deadline. */
export class AnalysisTimeoutError extends AnalysisError {
  readonly _tag = "AnalysisTimeoutError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;

  constructor(
    readonly operation: string,
    readonly timeoutMs: number,
    options?: AnalysisErrorOptions & AnalysisTimeoutRecovery,
  ) {
    super(
      `Analysis operation timed out after ${String(timeoutMs)}ms: ${operation}`,
      options,
    );
    this.userMessage = options?.userMessage;
    this.remediationAction = options?.remediationAction;
  }
}

/** Host filesystem permissions denied the selected read; this is not malformed caller input. */
export class AnalysisAccessDeniedError extends AnalysisError {
  readonly _tag = "AnalysisAccessDeniedError";
  constructor(
    readonly operation: string,
    readonly path: string,
    readonly systemCode: "EACCES" | "EPERM",
    options?: AnalysisErrorOptions,
  ) {
    super(
      `Host filesystem read access denied (${systemCode}) for ${path} during ${operation}`,
      options,
    );
  }
}

/** Selected artifact acquisition observed a change, so no stable identity can be reported. */
export class AnalysisArtifactChangedError extends AnalysisError {
  readonly _tag = "AnalysisArtifactChangedError";
  /** The consistency check the producing reader named, when it named one. */
  readonly integrityCheck: ArtifactIntegrityCheck | undefined;
  constructor(
    readonly operation: string,
    readonly path: string,
    readonly reason: string,
    options?: AnalysisErrorOptions & {
      readonly integrityCheck?: ArtifactIntegrityCheck | undefined;
    },
  ) {
    super(`Selected artifact changed during acquisition: ${reason}`, options);
    this.integrityCheck = options?.integrityCheck;
  }
}
