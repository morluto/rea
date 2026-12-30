import type { JsonValue } from "./jsonValue.js";
import type { SelectorRecovery } from "./selectorRecovery.js";
import type { AnalysisParameterLimit } from "./analysisSettings.js";
import type { FixedAllowance } from "./fixedAllowanceRemediation.js";
import type {
  AmbiguousSelector,
  HostCapacityAdmission,
  HostCapacityBudget,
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

type TargetFormSite = Pick<TargetFailureFacts, "offset" | "field">;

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

export const targetFailureOfKind = <Kind extends TargetFailureKind>(
  error: unknown,
  ...kinds: readonly Kind[]
): TargetFailureOf<Kind> | undefined =>
  error instanceof AnalysisTargetFailureError &&
  (kinds as readonly TargetFailureKind[]).includes(error.failure.kind)
    ? (error.failure as TargetFailureOf<Kind>)
    : undefined;

export const ANALYSIS_RESOURCE_KINDS = [
  "memory",
  "cpu",
  "file-size",
  "transport",
  "capacity",
] as const;

export class AnalysisResourceConstraintError extends AnalysisError {
  readonly _tag = "AnalysisResourceConstraintError";
  readonly recovery: ResourceConstraintRecovery;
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

  get remediationAction(): string | undefined {
    return this.recovery.remediationAction;
  }

  get fixedAllowance(): FixedAllowance | undefined {
    return this.recovery.fixedAllowance;
  }

  get hostCapacity(): HostCapacityAdmission | undefined {
    return this.recovery.hostCapacity;
  }

  get retryable(): boolean | undefined {
    return this.recovery.retryable;
  }
}

export const measuredResourceConstraint = (
  operation: string,
  resource: (typeof ANALYSIS_RESOURCE_KINDS)[number],
  reason: string,
  reportedLimits: Readonly<Record<string, JsonValue>>,
  options?: ExclusiveLimitOrRemediation & ResourceConstraintRecovery,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    resource,
    reason,
    reportedLimits,
    options,
  );

export const measuredReaderConstraint = (
  operation: string,
  resource: "capacity" | "memory",
  cause: Error,
  reportedLimits: Readonly<Record<string, JsonValue>>,
): AnalysisResourceConstraintError =>
  measuredResourceConstraint(
    operation,
    resource,
    cause.message,
    reportedLimits,
    {
      cause,
      measuredExhaustion: true,
    },
  );

export const measuredHeapConstraint = (
  operation: string,
  reason: string,
  reportedLimits: Readonly<Record<string, JsonValue>>,
  remediationAction: string,
): AnalysisResourceConstraintError =>
  measuredResourceConstraint(operation, "memory", reason, reportedLimits, {
    measuredExhaustion: true,
    remediationAction,
  });

export const UNREADABLE_ANALYSIS_OUTPUT_CLASSIFICATION = {
  code: "unreadable_output",
  category: "execution_failure",
  retry: "never",
} as const;

export const REVIEW_UNREADABLE_ANALYSIS_OUTPUT =
  "Review the reported details and any captured provider output. Correct the cause before retrying.";

export const ANALYSIS_CANCELLED_CLASSIFICATION = {
  code: "cancelled",
  category: "cancelled",
  retry: "same_call",
} as const;

export const RESTART_CANCELLED_ANALYSIS =
  "Start the analysis again when ready.";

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

export const parameterBudgetConstraint = (
  operation: string,
  resource: (typeof ANALYSIS_RESOURCE_KINDS)[number],
  reason: string,
  reportedLimits: Readonly<Record<string, JsonValue>>,
  limit: AnalysisParameterLimit,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    resource,
    reason,
    reportedLimits,
    {
      limit,
      retryable: false,
    },
  );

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

export const fixedCeilingConstraint = (
  operation: string,
  resource: (typeof ANALYSIS_RESOURCE_KINDS)[number],
  reason: string,
  ceiling: FixedAllowance,
  {
    reportedLimits = null,
    ...options
  }: AnalysisErrorOptions & {
    readonly reportedLimits?: AnalysisResourceConstraintError["reportedLimits"];
  } = {},
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    resource,
    reason,
    reportedLimits,
    {
      ...options,
      retryable: false,
      fixedAllowance: ceiling,
    },
  );

export const fileSizeObservation = (
  bytes: bigint | undefined,
): { readonly observed_file_bytes?: number } =>
  bytes !== undefined && bytes >= 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER)
    ? { observed_file_bytes: Number(bytes) }
    : {};

export const hostFileCapacityConstraint = (
  operation: string,
  reason: string,
  budget: HostCapacityBudget,
  cause: Error & { readonly path: string; readonly observedBytes: bigint },
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    "capacity",
    reason,
    { max_bytes: budget.effectiveBytes, path: cause.path },
    {
      cause,
      hostCapacity: {
        ...budget,
        representation: "file",
        requiredBytes:
          cause.observedBytes > BigInt(Number.MAX_SAFE_INTEGER)
            ? `${cause.observedBytes}`
            : Number(cause.observedBytes),
      },
    },
  );

export const parameterFileSizeCeiling = (
  limit: AnalysisParameterLimit,
  observedBytes: bigint | undefined,
): FixedAllowance | undefined =>
  observedBytes !== undefined && observedBytes > BigInt(limit.maximum)
    ? {
        name: `${limit.parameter} maximum`,
        kind: "input",
        limit: limit.maximum,
        unit: limit.unit,
      }
    : undefined;

export const parameterFileSizeConstraint = (
  operation: string,
  reason: string,
  limit: AnalysisParameterLimit,
  observedBytes: bigint | undefined,
  {
    reportedLimitContext,
    ...options
  }: AnalysisErrorOptions & {
    readonly reportedLimitContext?: Readonly<Record<string, JsonValue>>;
  } = {},
): AnalysisResourceConstraintError => {
  const observation = fileSizeObservation(observedBytes);
  const reportedLimits = {
    ...reportedLimitContext,
    [limit.parameter]: limit.effective_value,
    ...observation,
  };
  const fileSizeCeiling = parameterFileSizeCeiling(limit, observedBytes);
  if (fileSizeCeiling !== undefined)
    return fixedCeilingConstraint(
      operation,
      "file-size",
      reason,
      fileSizeCeiling,
      { ...options, reportedLimits },
    );
  const required = observation.observed_file_bytes;
  return new AnalysisResourceConstraintError(
    operation,
    "file-size",
    reason,
    reportedLimits,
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

export class AnalysisProtocolError extends AnalysisError {
  readonly _tag = "AnalysisProtocolError";

  override ownPresentation() {
    return {
      ...UNREADABLE_ANALYSIS_OUTPUT_CLASSIFICATION,
      remediation: REVIEW_UNREADABLE_ANALYSIS_OUTPUT,
    };
  }
}

export type AnalysisInputErrorOptions = AnalysisErrorOptions &
  (
    | {
        readonly conformsToInputContract?: false;
        readonly userMessage?: string;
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

export class AnalysisInputError extends AnalysisError {
  readonly _tag = "AnalysisInputError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;
  readonly conformsToInputContract: boolean;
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
    this.conformsToInputContract =
      options?.conformsToInputContract ??
      options?.ambiguousSelector !== undefined;
  }
}

export interface AnalysisInputIssue {
  readonly path: readonly (string | number)[];
  readonly reason:
    | "unknown_argument"
    | "missing_argument"
    | "invalid_type"
    | "out_of_range"
    | "invalid_value"
    | "invalid_format";
  readonly message?: string;
  readonly argumentRemediation?: string;
  readonly expected?: JsonValue;
  readonly observed?: JsonValue;
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface AnalysisOutputErrorOptions extends AnalysisErrorOptions {
  readonly userMessage?: string;
  readonly remediationAction?: string;
  readonly cleanupOnly?: boolean;
}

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

export class AnalysisCapabilityUnavailableError extends AnalysisError {
  readonly _tag = "AnalysisCapabilityUnavailableError";
  override readonly userMessage: string | undefined;
  readonly remediationAction: string | undefined;
  readonly fallbackRemediationAction: string | undefined;
  readonly siblingOperations: readonly string[] | undefined;
  readonly siblingReasons: Readonly<Record<string, string>> | undefined;
  readonly retry: "same_call" | "change_first" | "never";
  get retryable(): boolean {
    return this.retry === "same_call" && !this.cleanupIncomplete;
  }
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
      remediation: this.userMessage ?? RESTART_CANCELLED_ANALYSIS,
    };
  }
}

export type OwnerCancellationKind =
  | "owner-closed"
  | "startup-owner-closed"
  | "deadline-elapsed"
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

export class OwnerCancellation extends Error {
  override readonly name = "OwnerCancellation";
  private constructor(readonly kind: OwnerCancellationKind) {
    super(OWNER_CANCELLATION_MESSAGES[kind]);
  }

  static readonly ownerClosed = new OwnerCancellation("owner-closed");

  static readonly startupOwnerClosed = new OwnerCancellation(
    "startup-owner-closed",
  );

  static readonly deadlineElapsed = new OwnerCancellation("deadline-elapsed");

  static readonly noLongerNeeded = new OwnerCancellation("no-longer-needed");
}

export type CallerAbortKind =
  | "interrupt"
  | "terminate"
  | "request-cancelled"
  | "client-disconnected";

const CALLER_ABORT_MESSAGES: Readonly<Record<CallerAbortKind, string>> = {
  interrupt: "The caller interrupted this operation (SIGINT)",
  terminate: "The caller terminated this operation (SIGTERM)",
  "request-cancelled": "The MCP client cancelled this request",
  "client-disconnected": "The client disconnected before this request settled",
};

export class CallerAbort extends DOMException {
  constructor(
    readonly kind: CallerAbortKind,
    readonly clientReason?: unknown,
  ) {
    super(CALLER_ABORT_MESSAGES[kind], "AbortError");
  }

  static forProcessSignal(signal: "SIGINT" | "SIGTERM"): CallerAbort {
    return new CallerAbort(signal === "SIGINT" ? "interrupt" : "terminate");
  }
}

export interface CarriedCancellationReason {
  readonly carried: unknown;
}

export const carriedReason = (reason: unknown): CarriedCancellationReason => ({
  carried: reason,
});

export type CancellationReason =
  | AbortSignal
  | AnalysisCancelledError
  | CarriedCancellationReason
  | OwnerCancellation;

export type AbortedSignal = AbortSignal & { readonly aborted: true };

export const isAborted = (
  signal: AbortSignal | undefined,
): signal is AbortedSignal => signal?.aborted === true;

export type CancelledOptions = Omit<AnalysisErrorOptions, "cause"> & {
  readonly cause?: never;
  readonly userMessage?: string;
};

const cancellationCause = (reason: CancellationReason): unknown => {
  if (reason instanceof AnalysisCancelledError) return reason.cause;
  if (reason instanceof OwnerCancellation) return reason;
  if ("carried" in reason) return reason.carried;
  return reason.reason;
};

export const cancelledBy = (
  operation: string,
  reason: CancellationReason,
  options?: CancelledOptions,
): AnalysisCancelledError =>
  new AnalysisCancelledError(operation, {
    ...options,
    cause: cancellationCause(reason),
  });

export interface AnalysisTimeoutRecovery {
  readonly userMessage?: string;
  readonly remediationAction?: string;
  readonly limit?: AnalysisErrorOptions["limit"];
  readonly diagnostics?: AnalysisErrorOptions["diagnostics"];
}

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

export class AnalysisArtifactChangedError extends AnalysisError {
  readonly _tag = "AnalysisArtifactChangedError";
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
