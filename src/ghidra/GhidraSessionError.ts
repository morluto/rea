import type { ConfigurationError } from "../domain/configurationErrors.js";
import {
  analysisErrorWithCleanupDependencies,
  withInheritedCleanupOwnership,
} from "../domain/analysisErrorCleanup.js";
import {
  AnalysisError,
  ProviderOwnedAnalysisError,
  providerErrorTag,
  type AnalysisErrorOptions,
  type AnalysisErrorOwnPresentation,
  type AnalysisPartialObservation,
  type ProviderErrorTag,
} from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { DarwinProcessOwnershipInspectionError } from "../process/DarwinProcessRunTokenReader.js";
import { utf8HeadExcerpt } from "../domain/utf8HeadExcerpt.js";
import type { GhidraDiagnosticsScope } from "./GhidraDiagnostics.js";
import { isGhidraSearchCursorMismatch } from "./GhidraSearchCursorFailure.js";
import { ghidraFileOffsetOutcome } from "./GhidraFileOffsetFailure.js";
import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import {
  GhidraCheckpointBusyError,
  GhidraCheckpointSupersededError,
} from "./GhidraCheckpoint.js";
import { GhidraLaunchSupportError } from "./GhidraJavaLaunch.js";
import {
  GhidraLaunchError,
  GHIDRA_LAUNCH_COMMAND_OUTPUT_BYTES,
} from "./GhidraLauncher.js";

const MAX_CAUSE_DEPTH = 3;
const MAX_CAUSE_MESSAGE_BYTES = 2 * 1024;
const MAX_CAUSE_FIELD_BYTES = 1024;
const MAX_COMPILER_STDERR_BYTES = 8 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 8 * 1024;

/** Stable failure phase for one private Ghidra headless session. */
export type GhidraSessionFailureKind =
  | "admission"
  | "cancelled"
  | "timeout"
  | "start"
  | "process"
  | "protocol"
  | "checkpoint"
  | "remote"
  | "analysis_timeout";

/** Message of the failure raised when the provider startup deadline elapses. */
export const GHIDRA_STARTUP_DEADLINE_ELAPSED =
  "Ghidra startup deadline elapsed";

/**
 * Whether the bridge reports that it stopped the request because its monitor
 * was cancelled: `decompile_cancelled` from the native decompiler, or
 * `request_cancelled` from a cancellation check elsewhere in the handler.
 */
export const isGhidraRemoteCancellation = (
  failure: GhidraSessionError,
): boolean =>
  (failure instanceof GhidraRemoteSessionError || failure.kind === "remote") &&
  (failure.remoteCode === "decompile_cancelled" ||
    failure.remoteCode === "request_cancelled");

/** Additional structured context for a Ghidra session failure. */
export interface GhidraSessionErrorOptions extends AnalysisErrorOptions {
  readonly cancellation?: { readonly reason: unknown };
  readonly configurationFailure?: ConfigurationError;
  readonly partialObservation?: AnalysisPartialObservation;
  readonly timeoutMs?: number;
  readonly remoteCode?: string;
  readonly cleanupFailure?: AnalysisError;
  /** Caller cancellation that closed the session while this failure settled. */
  readonly concurrentCancellation?: { readonly reason: unknown };
}

/** Provider-owned failure with bounded, token-redacted local diagnostics. */
export class GhidraSessionError extends ProviderOwnedAnalysisError {
  override readonly _tag: ProviderErrorTag =
    providerErrorTag("GhidraSessionError");
  override readonly diagnostics: Readonly<Record<string, JsonValue>>;
  readonly timeoutMs: number | undefined;
  readonly remoteCode: string | undefined;
  readonly cleanupFailure: AnalysisError | undefined;
  readonly cancellation: { readonly reason: unknown } | undefined;
  readonly configurationFailure: ConfigurationError | undefined;
  readonly concurrentCancellation: { readonly reason: unknown } | undefined;
  constructor(
    readonly kind: GhidraSessionFailureKind,
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super(message, { ...options, diagnostics });
    this.name = "GhidraSessionError";
    this.diagnostics = structuredClone(diagnostics);
    this.timeoutMs = options.timeoutMs;
    this.remoteCode = options.remoteCode;
    this.cleanupFailure = options.cleanupFailure;
    this.cancellation = options.cancellation;
    this.configurationFailure = options.configurationFailure;
    this.concurrentCancellation = options.concurrentCancellation;
    if (options.cleanupFailure !== undefined)
      withInheritedCleanupOwnership(this, options.cleanupFailure);
  }

  /** Fallback presentation for callers that receive the provider error directly. */
  override ownPresentation(): AnalysisErrorOwnPresentation {
    const classification: Pick<
      AnalysisErrorOwnPresentation,
      "code" | "category" | "retry"
    > =
      this.kind === "cancelled"
        ? { code: "cancelled", category: "cancelled", retry: "same_call" }
        : this.kind === "timeout" || this.kind === "analysis_timeout"
          ? {
              code: "provider_timeout",
              category: "timeout",
              retry: "same_call",
            }
          : {
              code: "provider_unavailable",
              category: "unavailable",
              retry: "same_call",
            };
    return {
      ...classification,
      message: this.message,
      details: this.diagnostics,
      remediation:
        "Review the retained Ghidra diagnostics, resolve any incomplete cleanup, and retry the operation.",
    };
  }

  /** Refresh diagnostics without discarding owned failure or cleanup facts. */
  withDiagnostics(
    diagnostics: Readonly<Record<string, JsonValue>>,
    message = this.message,
  ): GhidraSessionError {
    return this.#copy(diagnostics, this.cleanupFailure, message);
  }

  /** Join cleanup uncertainty, following both exact owners through later retry. */
  withCleanupFailure(
    cleanup: AnalysisError,
    diagnostics = this.diagnostics,
  ): GhidraSessionError {
    const combined =
      this.cleanupFailure === undefined || this.cleanupFailure === cleanup
        ? cleanup
        : analysisErrorWithCleanupDependencies(this.cleanupFailure, cleanup);
    return this.#copy(diagnostics, combined);
  }

  /** Retain caller-safe completed facts without serializing snapshot byte buffers. */
  withPartialObservation(
    observation: AnalysisPartialObservation,
  ): GhidraSessionError {
    return this.#copy(
      this.diagnostics,
      this.cleanupFailure,
      this.message,
      observation,
    );
  }

  /**
   * Keep this failure primary while recording that caller cancellation closed
   * the session before it settled, so projections do not promise reuse.
   */
  withConcurrentCancellation(cancellation: {
    readonly reason: unknown;
  }): GhidraSessionError {
    return this.#copy(
      { ...this.diagnostics, session_closed_by_cancellation: true },
      this.cleanupFailure,
      this.message,
      this.partialObservation,
      cancellation,
    );
  }

  #copy(
    diagnostics: Readonly<Record<string, JsonValue>>,
    cleanupFailure: AnalysisError | undefined,
    message = this.message,
    partialObservation = this.partialObservation,
    concurrentCancellation = this.concurrentCancellation,
  ): GhidraSessionError {
    const options: GhidraSessionErrorOptions = {
      ...(this.selectorRecovery === undefined
        ? {}
        : { selectorRecovery: this.selectorRecovery }),
      ...(this.cleanupPrimary === undefined
        ? {}
        : { cleanupPrimary: this.cleanupPrimary }),
      ...(this.limit === undefined ? {} : { limit: this.limit }),
      ...(this.related === undefined ? {} : { related: this.related }),
      ...(this.continuingCallerGuidance === undefined
        ? {}
        : { continuingCallerGuidance: this.continuingCallerGuidance }),
      ...(this.invocationDiagnostics === undefined
        ? {}
        : { invocationDiagnostics: this.invocationDiagnostics }),
      ...(this.capturedOutput === undefined
        ? {}
        : { capturedOutput: this.capturedOutput }),
      ...(this.cleanup === undefined ? {} : { cleanup: this.cleanup }),
      ...(Object.hasOwn(this, "cause") ? { cause: this.cause } : {}),
      ...(this.cancellation === undefined
        ? {}
        : { cancellation: this.cancellation }),
      ...(this.configurationFailure === undefined
        ? {}
        : { configurationFailure: this.configurationFailure }),
      ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
      ...(this.remoteCode === undefined ? {} : { remoteCode: this.remoteCode }),
      ...(cleanupFailure === undefined ? {} : { cleanupFailure }),
      ...(partialObservation === undefined ? {} : { partialObservation }),
      ...(concurrentCancellation === undefined
        ? {}
        : { concurrentCancellation }),
    };
    const copied =
      this.constructor === GhidraSessionError
        ? new GhidraSessionError(this.kind, message, diagnostics, options)
        : new (this.constructor as new (
            message: string,
            diagnostics: Readonly<Record<string, JsonValue>>,
            options: GhidraSessionErrorOptions,
          ) => GhidraSessionError)(message, diagnostics, options);
    if (this.cleanup !== undefined && !this.cleanupIncomplete)
      copied.markCleanupIncomplete(false);
    // A diagnostic refresh is not a new failure. Secondary facts recorded
    // on this error, such as a manifest read that failed without owning
    // cleanup, stay with the copy.
    for (const secondary of this.secondaryFailures)
      copied.retainSecondaryFailure(secondary);
    return copied;
  }
}

/** Ghidra startup or operation deadline failure. */
export class GhidraTimeoutError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraTimeoutError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("timeout", message, diagnostics, options);
  }
}

/** Ghidra operation stopped by the caller or its owning lifecycle. */
export class GhidraCancelledError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraCancelledError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("cancelled", message, diagnostics, options);
  }
}

/** Ghidra's owned process or bridge became unavailable. */
export class GhidraProcessError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraProcessError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("process", message, diagnostics, options);
  }
}

/** Ghidra launcher failed before the bridge session became ready. */
export class GhidraStartError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraStartError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("start", message, diagnostics, options);
  }
}

/** Ghidra bridge or wire protocol failed. */
export class GhidraProtocolError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraProtocolError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("protocol", message, diagnostics, options);
  }
}

/** Ghidra returned a remote operation outcome. */
export class GhidraRemoteSessionError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraRemoteSessionError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("remote", message, diagnostics, options);
  }
}

/** Ghidra checkpoint lifecycle failed. */
export class GhidraCheckpointError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraCheckpointError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("checkpoint", message, diagnostics, options);
  }
}

/** Ghidra admission rejected the selected target or session. */
export class GhidraAdmissionSessionError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraAdmissionSessionError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("admission", message, diagnostics, options);
  }
}

/** Ghidra's per-file analysis deadline elapsed. */
export class GhidraAnalysisTimeoutError extends GhidraSessionError {
  override readonly _tag = providerErrorTag("GhidraAnalysisTimeoutError");
  constructor(
    message: string,
    diagnostics: Readonly<Record<string, JsonValue>> = {},
    options: GhidraSessionErrorOptions = {},
  ) {
    super("analysis_timeout", message, diagnostics, options);
  }
}

/** Typed lifecycle guards retain compatibility with older hand-built fixtures. */
export const isGhidraCancelledFailure = (
  failure: GhidraSessionError,
): boolean =>
  failure instanceof GhidraCancelledError || failure.kind === "cancelled";

export const isGhidraTimeoutFailure = (failure: GhidraSessionError): boolean =>
  failure instanceof GhidraTimeoutError || failure.kind === "timeout";

export const isGhidraProcessFailure = (failure: GhidraSessionError): boolean =>
  failure instanceof GhidraProcessError || failure.kind === "process";

export const isGhidraStartFailure = (failure: GhidraSessionError): boolean =>
  failure instanceof GhidraStartError || failure.kind === "start";

export const isGhidraProtocolFailure = (failure: GhidraSessionError): boolean =>
  failure instanceof GhidraProtocolError || failure.kind === "protocol";

export const isGhidraCheckpointFailure = (
  failure: GhidraSessionError,
): boolean =>
  failure instanceof GhidraCheckpointError || failure.kind === "checkpoint";

export const isGhidraAdmissionFailure = (
  failure: GhidraSessionError,
): boolean =>
  failure instanceof GhidraAdmissionSessionError ||
  failure.kind === "admission";

export const isGhidraRemoteFailure = (failure: GhidraSessionError): boolean =>
  failure instanceof GhidraRemoteSessionError || failure.kind === "remote";

export const isGhidraProcessOrProtocolFailure = (
  failure: GhidraSessionError,
): boolean =>
  isGhidraProcessFailure(failure) || isGhidraProtocolFailure(failure);

export const isGhidraAnalysisTimeoutFailure = (
  failure: GhidraSessionError,
): boolean =>
  failure instanceof GhidraAnalysisTimeoutError ||
  failure.kind === "analysis_timeout";

/** Build a session failure while preserving bounded remote failure metadata. */
const createGhidraSessionError = (failure: {
  readonly kind: GhidraSessionFailureKind;
  readonly message: string;
  readonly diagnostics: Readonly<Record<string, JsonValue>>;
  readonly cause?: unknown;
  readonly timeoutMs?: number;
  readonly remoteCode?: string;
  readonly cancellation?: { readonly reason: unknown };
  readonly configurationFailure?: ConfigurationError;
  readonly redact: (value: string, incomplete?: boolean) => string;
}): GhidraSessionError => {
  const diagnostics = {
    ...failure.diagnostics,
    failure_kind: failure.kind,
    failure_message: failure.message,
    ...(failure.remoteCode === undefined
      ? {}
      : {
          remote_code: failure.redact(failure.remoteCode),
          remote_message: failure.message,
        }),
  };
  const options: GhidraSessionErrorOptions = {
    ...(failure.cancellation === undefined
      ? {}
      : { cancellation: failure.cancellation }),
    ...(failure.cause === undefined ? {} : { cause: failure.cause }),
    ...(failure.configurationFailure === undefined
      ? {}
      : { configurationFailure: failure.configurationFailure }),
    ...(failure.timeoutMs === undefined
      ? {}
      : { timeoutMs: failure.timeoutMs }),
    ...(failure.remoteCode === undefined
      ? {}
      : { remoteCode: failure.remoteCode }),
  };
  switch (failure.kind) {
    case "timeout":
      return new GhidraTimeoutError(failure.message, diagnostics, options);
    case "cancelled":
      return new GhidraCancelledError(failure.message, diagnostics, options);
    case "process":
      return new GhidraProcessError(failure.message, diagnostics, options);
    case "start":
      return new GhidraStartError(failure.message, diagnostics, options);
    case "protocol":
      return new GhidraProtocolError(failure.message, diagnostics, options);
    case "remote":
      return new GhidraRemoteSessionError(
        failure.message,
        diagnostics,
        options,
      );
    case "checkpoint":
      return new GhidraCheckpointError(failure.message, diagnostics, options);
    case "admission":
      return new GhidraAdmissionSessionError(
        failure.message,
        diagnostics,
        options,
      );
    case "analysis_timeout":
      return new GhidraAnalysisTimeoutError(
        failure.message,
        diagnostics,
        options,
      );
  }
};

/**
 * Refusals of a prototype or type definition. The bridge rolled the call back
 * and the session is unaffected, so their diagnostics are request-scoped.
 */
export type GhidraTypeEditRefusalCode =
  | "invalid_function_signature"
  | "unknown_data_type"
  | "ambiguous_data_type"
  | "invalid_type_declarations"
  | "data_type_conflict"
  | "conflicting_type_definitions";

/** Bridge refusals of caller C text over a bound on Ghidra's uncancellable parser. */
export const GHIDRA_C_PARSER_LIMIT_CODES = [
  "signature_length_limit",
  "declarations_length_limit",
  "parenthesis_depth_limit",
  "type_depth_limit",
] as const;
export type GhidraCParserLimitCode =
  (typeof GHIDRA_C_PARSER_LIMIT_CODES)[number];

export const isGhidraCParserLimitCode = (
  code: string | undefined,
): code is GhidraCParserLimitCode =>
  (GHIDRA_C_PARSER_LIMIT_CODES as readonly (string | undefined)[]).includes(
    code,
  );

export const isGhidraTypeEditRefusalCode = (
  code: string | undefined,
): code is GhidraTypeEditRefusalCode =>
  code === "invalid_function_signature" ||
  code === "unknown_data_type" ||
  code === "ambiguous_data_type" ||
  code === "invalid_type_declarations" ||
  code === "data_type_conflict" ||
  code === "conflicting_type_definitions";

/** Bridge input failures share classification with their domain error projection. */
export const isGhidraInputFailureCode = (code: string | undefined): boolean =>
  code === "invalid_request" ||
  code === "invalid_regex_pattern" ||
  code === "not_found" ||
  code === "procedure_not_found" ||
  code === "file_offset_unmapped" ||
  code === "procedure_ambiguous" ||
  code === "file_offset_ambiguous" ||
  code === "ambiguous";

/** Bind session-failure construction to its causal diagnostic scope. */
/**
 * Ghidra lifecycle errors that carry a cleanup failure beside their own
 * outcome. Every consumer of a raw cause recognizes carriers here, so one
 * carrier type cannot be read by one consumer and missed by another.
 */
const GHIDRA_CLEANUP_CARRIERS = [
  DarwinProcessOwnershipInspectionError,
  GhidraLaunchError,
  GhidraCheckpointSupersededError,
  GhidraCheckpointBusyError,
] as const;

export type GhidraCleanupCarrier = InstanceType<
  (typeof GHIDRA_CLEANUP_CARRIERS)[number]
>;

export const isGhidraCleanupCarrier = (
  cause: unknown,
): cause is GhidraCleanupCarrier =>
  GHIDRA_CLEANUP_CARRIERS.some((carrier) => cause instanceof carrier);

export const bindGhidraSessionFailure =
  (
    diagnostics: (
      scope: GhidraDiagnosticsScope,
    ) => Readonly<Record<string, JsonValue>>,
    redact: (value: string, incomplete?: boolean) => string = (value) => value,
  ) =>
  (
    kind: GhidraSessionFailureKind,
    message: string,
    cause?: unknown,
    options: Pick<
      GhidraSessionErrorOptions,
      "timeoutMs" | "remoteCode" | "cancellation" | "configurationFailure"
    > = {},
  ): GhidraSessionError => {
    const failure = createGhidraSessionError({
      kind,
      message: redact(message),
      diagnostics: {
        ...diagnostics(
          kind === "remote" &&
            (isGhidraInputFailureCode(options.remoteCode) ||
              options.remoteCode === "invalid_function_name" ||
              isGhidraTypeEditRefusalCode(options.remoteCode) ||
              isGhidraCParserLimitCode(options.remoteCode) ||
              ghidraFileOffsetOutcome(options.remoteCode) !== undefined ||
              isGhidraSearchCursorMismatch(options.remoteCode))
            ? "request"
            : "session",
        ),
        ...(cause === undefined
          ? {}
          : { failure_cause: describeCause(cause, redact) }),
      },
      redact,
      ...(cause === undefined ? {} : { cause }),
      ...options,
    });
    const cleanup = isGhidraCleanupCarrier(cause)
      ? cause.cleanupFailure
      : cause instanceof AnalysisError && cause.cleanupIncomplete
        ? cause
        : undefined;
    return cleanup === undefined
      ? failure
      : failure.withCleanupFailure(cleanup);
  };

/** Canonical factory contract shared by session lifecycle owners. */
export type GhidraSessionFailureFactory = ReturnType<
  typeof bindGhidraSessionFailure
>;

const describeCause = (
  cause: unknown,
  redact: (value: string, incomplete?: boolean) => string,
  depth = 0,
): JsonValue => {
  if (cause instanceof Error) {
    return describeErrorCause(cause, redact, depth);
  }
  if (typeof cause === "string") {
    const message = utf8HeadExcerpt(redact(cause), MAX_CAUSE_MESSAGE_BYTES);
    return {
      type: "string",
      message: message.text,
      ...(message.truncated ? { message_truncated: true } : {}),
    };
  }
  if (cause === null || typeof cause === "boolean")
    return { type: cause === null ? "null" : "boolean", value: cause };
  if (typeof cause === "number" && Number.isFinite(cause))
    return { type: "number", value: cause };
  return { type: typeof cause };
};

const describeErrorCause = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
  depth: number,
): JsonValue => {
  const message = utf8HeadExcerpt(
    redact(cause.message),
    MAX_CAUSE_MESSAGE_BYTES,
  );
  const name = utf8HeadExcerpt(redact(cause.name), MAX_CAUSE_FIELD_BYTES);
  return {
    name: name.text,
    ...(name.truncated ? { name_truncated: true } : {}),
    message: message.text,
    ...(message.truncated ? { message_truncated: true } : {}),
    ...causeCode(cause, redact),
    ...causeAdmissionDetail(cause, redact),
    ...causeSignal(cause, redact),
    ...causeCommandOutcome(cause, redact),
    ...causeCompilerOutcome(cause, redact),
    ...causeLaunchOutcome(cause, redact),
    ...causeLaunchRollback(cause, redact, depth),
    ...nestedErrorCause(cause, redact, depth),
  };
};

const causeCommandOutcome = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
): Record<string, JsonValue> => {
  if (!(cause instanceof GhidraLaunchSupportError)) return {};
  const outcome = cause.outcome;
  if (outcome === undefined) return {};
  const stdout = utf8HeadExcerpt(
    redact(outcome.stdout, outcome.outputTruncated !== false),
    MAX_COMMAND_OUTPUT_BYTES,
  );
  const stderr = utf8HeadExcerpt(
    redact(outcome.stderr, outcome.outputTruncated !== false),
    MAX_COMMAND_OUTPUT_BYTES,
  );
  return {
    command_outcome: {
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutBytes: outcome.stdoutBytes ?? Buffer.byteLength(outcome.stdout),
      stderrBytes: outcome.stderrBytes ?? Buffer.byteLength(outcome.stderr),
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      outputTruncated: outcome.outputTruncated,
      killed: outcome.killed,
    },
  };
};

const causeAdmissionDetail = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
): Record<string, JsonValue> => {
  if (!(cause instanceof GhidraAdmissionError) || cause.detail === undefined)
    return {};
  const detail: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(cause.detail)) {
    if (typeof value === "number") {
      detail[key] = value;
      continue;
    }
    const bounded = utf8HeadExcerpt(redact(value), MAX_CAUSE_FIELD_BYTES);
    detail[key] = bounded.text;
  }
  return { detail };
};

const causeCode = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
): Record<string, JsonValue> => {
  const code = "code" in cause ? cause.code : undefined;
  if (typeof code === "string") {
    const bounded = utf8HeadExcerpt(redact(code), MAX_CAUSE_FIELD_BYTES);
    return {
      code: bounded.text,
      ...(bounded.truncated ? { code_truncated: true } : {}),
    };
  }
  if (typeof code === "number" && Number.isFinite(code)) return { code };
  return {};
};

const causeSignal = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
): Record<string, JsonValue> => {
  const signal = "signal" in cause ? cause.signal : undefined;
  if (typeof signal === "string") {
    const bounded = utf8HeadExcerpt(redact(signal), MAX_CAUSE_FIELD_BYTES);
    return {
      signal: bounded.text,
      ...(bounded.truncated ? { signal_truncated: true } : {}),
    };
  }
  if (signal === null) return { signal: null };
  return {};
};

const causeCompilerOutcome = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
): Record<string, JsonValue> => {
  if (!(cause instanceof DarwinProcessOwnershipInspectionError)) return {};
  const outcome = cause.compilerOutcome;
  if (outcome === undefined) return {};
  const stderr = utf8HeadExcerpt(
    redact(outcome.stderr),
    MAX_COMPILER_STDERR_BYTES,
  );
  const code = boundedCompilerField(outcome.code, redact);
  const signal = boundedCompilerField(outcome.signal, redact);
  return {
    compiler_outcome: {
      ...outcome,
      code: code.value,
      signal: signal.value,
      stderr: stderr.text,
      stderrTruncated: outcome.stderrTruncated || stderr.truncated,
      ...(code.truncated ? { codeTruncated: true } : {}),
      ...(signal.truncated ? { signalTruncated: true } : {}),
    },
  };
};

const boundedCompilerField = (
  value: string | number | null,
  redact: (value: string, incomplete?: boolean) => string,
): { readonly value: string | number | null; readonly truncated: boolean } => {
  if (typeof value !== "string") return { value, truncated: false };
  const bounded = utf8HeadExcerpt(redact(value), MAX_CAUSE_FIELD_BYTES);
  return { value: bounded.text, truncated: bounded.truncated };
};

/** Project the producer's tagged rollback facts independently of the primary cause. */
const causeLaunchRollback = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
  depth: number,
): Record<string, JsonValue> => {
  if (
    !(cause instanceof GhidraLaunchError) ||
    cause.rollbackFailure === undefined
  )
    return {};
  const rollback = cause.rollbackFailure;
  if (rollback.kind === "rejected")
    return {
      rollback_failure: {
        kind: rollback.kind,
        ...(depth >= MAX_CAUSE_DEPTH
          ? { cause_truncated: true }
          : { cause: describeCause(rollback.cause, redact, depth + 1) }),
      },
    };
  const result = rollback.result;
  const reason = utf8HeadExcerpt(
    redact(result.reason),
    MAX_CAUSE_MESSAGE_BYTES,
  );
  const diagnostic = (value: string | undefined): Record<string, JsonValue> => {
    if (value === undefined) return {};
    const bounded = utf8HeadExcerpt(redact(value), MAX_CAUSE_MESSAGE_BYTES);
    return {
      diagnostic: bounded.text,
      ...(bounded.truncated ? { diagnostic_truncated: true } : {}),
    };
  };
  // Share one member-evidence budget, matching a retained launcher-command stream.
  // Keep the complete typed result on GhidraLaunchError for the process owner.
  let remainingBytes = GHIDRA_LAUNCH_COMMAND_OUTPUT_BYTES;
  const members = <Member>(
    values: readonly Member[],
    project: (value: Member) => JsonValue,
  ): { readonly rows: JsonValue[]; readonly omitted: number } => {
    const rows: JsonValue[] = [];
    for (const value of values) {
      const row = project(value);
      const bytes =
        Buffer.byteLength(JSON.stringify(row)) + (rows.length === 0 ? 0 : 1);
      if (bytes > remainingBytes) break;
      remainingBytes -= bytes;
      rows.push(row);
    }
    return { rows, omitted: values.length - rows.length };
  };
  const failures =
    result.failures === undefined
      ? undefined
      : members(result.failures, (failure) => ({
          pid: failure.pid,
          reason: failure.reason,
          ...diagnostic(failure.diagnostic),
        }));
  const unverified =
    result.unverified === undefined
      ? undefined
      : members(result.unverified, (member) => ({
          pid: member.pid,
          ...diagnostic(member.diagnostic),
        }));
  return {
    rollback_failure: {
      kind: rollback.kind,
      result: {
        cleaned: false,
        reason: reason.text,
        ...(reason.truncated ? { reason_truncated: true } : {}),
        ...(failures === undefined
          ? {}
          : {
              failures: failures.rows,
              ...(failures.omitted === 0
                ? {}
                : { failures_omitted: failures.omitted }),
            }),
        ...(unverified === undefined
          ? {}
          : {
              unverified: unverified.rows,
              ...(unverified.omitted === 0
                ? {}
                : { unverified_omitted: unverified.omitted }),
            }),
      },
    },
  };
};

/** Retain a launch failure's launcher command outcome in its cause envelope. */
const causeLaunchOutcome = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
): Record<string, JsonValue> => {
  if (!(cause instanceof GhidraLaunchError)) return {};
  const launchSupport =
    cause.launchSupport.length === 0
      ? {}
      : {
          launch_support: cause.launchSupport.map((output) => ({
            ...output,
            stderr: redact(output.stderr),
          })),
        };
  // A failed LaunchSupport helper reports its own command outcome in the
  // nested cause; earlier helper warnings still belong to this launch.
  if (cause.cause instanceof GhidraLaunchSupportError) return launchSupport;
  const output = cause.capturedOutput;
  if (output === undefined) return launchSupport;
  const stdout = utf8HeadExcerpt(
    redact(output.stdout),
    GHIDRA_LAUNCH_COMMAND_OUTPUT_BYTES,
  );
  const stderr = utf8HeadExcerpt(
    redact(output.stderr),
    GHIDRA_LAUNCH_COMMAND_OUTPUT_BYTES,
  );
  const truncated = output.truncated || stdout.truncated || stderr.truncated;
  return {
    ...launchSupport,
    launch_outcome: {
      stdout: stdout.text,
      stderr: stderr.text,
      truncated,
      ...(output.stdout_bytes === undefined
        ? {}
        : { stdout_bytes: output.stdout_bytes }),
      ...(output.stderr_bytes === undefined
        ? {}
        : { stderr_bytes: output.stderr_bytes }),
      ...(output.exit_code === undefined
        ? {}
        : { exit_code: output.exit_code }),
      ...(output.signal === undefined ? {} : { signal: output.signal }),
    },
  };
};

const nestedErrorCause = (
  cause: Error,
  redact: (value: string, incomplete?: boolean) => string,
  depth: number,
): Record<string, JsonValue> => {
  if (!("cause" in cause)) return {};
  if (depth >= MAX_CAUSE_DEPTH) return { cause_truncated: true };
  return { cause: describeCause(cause.cause, redact, depth + 1) };
};
