import { isAborted } from "../domain/analysisErrorCore.js";
import {
  ProviderOwnedAnalysisError,
  providerErrorTag,
  type AnalysisContinuingCallerGuidance,
  type AnalysisErrorOptions,
  type AnalysisErrorOwnPresentation,
  type ProviderRequestFailure,
} from "../domain/analysisErrorBase.js";
import {
  selectorRecoveryOperations,
  type SelectorRecovery,
} from "../domain/selectorRecovery.js";
import {
  catalogueRow,
  type AnalysisErrorCatalogueEntry,
  type AnalysisErrorClassification,
} from "../domain/analysisErrorClassification.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  providerRetryAction,
  type HopperProcessProviderState,
  type ProviderFailureStage,
} from "../domain/providerOperationHealth.js";
import {
  dialogTimeoutFromDiagnostic,
  hopperStartupFailure,
  invalidDialogTimeoutMessage,
  type HopperStartupFailureCode,
  type HopperStartupFailureDiagnostic,
} from "./HopperStartupFailure.js";

/** Hopper's caller-facing code and category; presentations and the catalogue read it. */
const HOPPER_CLASSIFICATIONS = {
  timeout: {
    code: "provider_timeout",
    category: "timeout",
    retry: "same_call",
  },
  cancelled: { code: "cancelled", category: "cancelled", retry: "same_call" },
  protocol: {
    code: "unreadable_output",
    category: "execution_failure",
    retry: "never",
  },
  unavailable: {
    code: "provider_unavailable",
    category: "unavailable",
    retry: "same_call",
  },
} as const satisfies Record<string, AnalysisErrorClassification>;

/** A remote error's classification follows the bridge's diagnostic type. */
const hopperRemoteClassification = (
  diagnosticType: HopperDiagnosticType,
): AnalysisErrorClassification =>
  diagnosticType === "invalid_request" ||
  diagnosticType === "selector_not_found"
    ? {
        code: "invalid_request",
        category: "invalid_input",
        retry: "change_first",
      }
    : {
        code: "execution_failure",
        category:
          diagnosticType === "authorization"
            ? "unavailable"
            : "execution_failure",
        retry: diagnosticType === "authorization" ? "change_first" : "never",
      };

/** Base class for failures produced specifically by the Hopper provider. */
export abstract class HopperError extends ProviderOwnedAnalysisError {}

/** The Hopper request a failure answered, as recorded by the client. */
const hopperRequestFacts = (
  operation: string | undefined,
  requestId: number | undefined,
): Readonly<Record<string, JsonValue>> => ({
  ...(operation === undefined ? {} : { operation }),
  ...(requestId === undefined ? {} : { request_id: requestId }),
});

/** Observed launcher outcome; a helper exit does not establish GUI lifetime. */
export type HopperLauncherOutcome = {
  readonly exit_code: number | null;
  readonly signal: string | null;
  /** Total bytes drained from the stream; retained_bytes reports captured bytes. */
  readonly stdout: {
    readonly text: string;
    readonly bytes: number;
    readonly retained_bytes: number;
  };
  readonly stderr: {
    readonly text: string;
    readonly bytes: number;
    readonly retained_bytes: number;
  };
  readonly output_closed: boolean;
  readonly diagnostic_truncated: boolean;
};

/** Startup-timeout recovery that holds after the calling invocation has ended. */
export const HOPPER_STARTUP_TIMEOUT_REMEDIATION =
  'Review details.launcher and inspect Hopper for ongoing initial analysis or a pending loader, demo, or license dialog. On macOS, if Hopper logged "Cannot execute Python script" or shows "Python is Unavailable", it could not load a Python framework for REA\'s bridge bootstrap; run rea doctor --provider hopper to check its PythonPath default and installed frameworks. For a large target, set REA_HOPPER_STARTUP_TIMEOUT_MS higher in the environment of a new REA invocation, then rerun the command; that invocation starts Hopper again. Resolve retained cleanup before rerunning.';

/** Startup-timeout recovery for a caller whose REA runtime keeps running. */
const HOPPER_STARTUP_TIMEOUT_CONTINUING_REMEDIATION =
  'Review details.launcher and inspect Hopper for ongoing initial analysis or a pending loader, demo, or license dialog. On macOS, if Hopper logged "Cannot execute Python script" or shows "Python is Unavailable", it could not load a Python framework for REA\'s bridge bootstrap; run rea doctor --provider hopper to check its PythonPath default and installed frameworks. For a large target, use update_analysis_settings with setting hopper.startup_timeout_ms and action set for the next startup attempt without restarting REA, or increase REA_HOPPER_STARTUP_TIMEOUT_MS for future REA processes. Allow at least that long in the MCP client. Resolve retained cleanup before reopening.';

/** Hopper did not respond within the configured operation deadline. */
const RESTART_OWNED_PROVIDER =
  "Restart the owned provider by calling close_binary, then open the target again and retry.";
const RESTART_UNREACHABLE_HOPPER = `${RESTART_OWNED_PROVIDER} close_binary preserves retained Evidence and Unknown history on this connection; export_evidence_bundle before ending the REA process if you need to resume later.`;
const RERUN_HOPPER_INVOCATION =
  "Review the reported Hopper state and resolve any incomplete cleanup before rerunning the command.";

/** Hardened-runtime entitlement macOS requires before an Apple Events prompt. */
const HOPPER_APPLE_EVENTS_ENTITLEMENT_ID =
  "com.apple.security.automation.apple-events" as const;

const HOPPER_APPLE_EVENTS_AUTHORIZATION_MESSAGE = `macOS denied permission to send Apple Events to Hopper. A hardened-runtime application starting REA requires the ${HOPPER_APPLE_EVENTS_ENTITLEMENT_ID} entitlement before macOS will prompt for permission.`;

const HOPPER_APPLE_EVENTS_AUTHORIZATION_REMEDIATION = `Allow the application that macOS identifies as responsible for REA under System Settings > Privacy & Security > Automation. Some MCP clients, including Claude Desktop, disclaim responsibility so macOS attributes the request to the REA runtime (such as node), which cannot be authorized by changing the client's Automation setting. In that case start REA from a client macOS can authorize, such as Claude Code or Terminal. If the responsible client lacks the ${HOPPER_APPLE_EVENTS_ENTITLEMENT_ID} entitlement, ask its developer to add it. Retrying from the same unauthorized client will not succeed until authorization changes.`;

export class HopperTimeoutError extends HopperError {
  readonly _tag = providerErrorTag("HopperTimeoutError");

  constructor(
    readonly timeoutMs: number,
    readonly operation?: string,
    readonly requestId?: number,
    readonly providerState: "busy" | "not_started" = "not_started",
    readonly stage: ProviderFailureStage = operation === undefined
      ? "launch"
      : "analysis",
    readonly launcherOutcome?: HopperLauncherOutcome,
    options: AnalysisErrorOptions = {},
  ) {
    super(
      `Hopper ${operation === undefined ? "startup" : operation} timed out after ${String(timeoutMs)}ms`,
      operation === undefined
        ? {
            ...options,
            continuingCallerGuidance: {
              remediationAction: HOPPER_STARTUP_TIMEOUT_CONTINUING_REMEDIATION,
            },
          }
        : options,
    );
  }

  override providerRequest(): ProviderRequestFailure {
    return {
      facts: hopperRequestFacts(this.operation, this.requestId),
      reattribute: (operation, options) =>
        new HopperTimeoutError(
          this.timeoutMs,
          operation,
          this.requestId,
          this.providerState,
          this.stage,
          this.launcherOutcome,
          options,
        ),
    };
  }

  override ownPresentation(): AnalysisErrorOwnPresentation {
    const { operation } = this;
    const continuing =
      operation === undefined
        ? undefined
        : this.providerState === "busy"
          ? "Check binary_session.analysis_activity, wait for the active Hopper request to finish, then retry."
          : "Check binary_session for Hopper health, then retry the operation.";
    return {
      ...HOPPER_CLASSIFICATIONS.timeout,
      message:
        operation === undefined
          ? 'REA timed out waiting for Hopper bridge readiness, which includes initial analysis. Hopper may still be analyzing the target or waiting for a loader, demo, or license dialog. On macOS, Hopper also cannot start the bridge without a usable Python framework ("Cannot execute Python script"); run rea doctor --provider hopper to check it. Review the captured launcher outcome and resolve retained cleanup before retrying.'
          : this.providerState === "busy"
            ? `Hopper timed out during ${operation} while the provider remained busy.`
            : `Hopper timed out during ${operation} before it started.`,
      ...(continuing === undefined
        ? {}
        : {
            continuing: {
              userMessage: continuing,
              remediationAction: continuing,
            },
          }),
      remediation:
        operation === undefined
          ? HOPPER_STARTUP_TIMEOUT_REMEDIATION
          : RERUN_HOPPER_INVOCATION,
      details: {
        stage: operation === undefined ? "startup" : this.stage,
        timeout_ms: this.timeoutMs,
        ...(this.launcherOutcome === undefined
          ? {}
          : { launcher: this.launcherOutcome }),
        provider_state: this.providerState,
        retry_action: this.providerState === "busy" ? "wait" : "retry",
        ...(operation === undefined ? {} : { operation }),
        ...(this.requestId === undefined ? {} : { request_id: this.requestId }),
      },
    };
  }
}

/** Selects options without recording a cancellation reason the signal never gave. */
const NO_CANCELLATION_CAUSE: unique symbol = Symbol("no cancellation cause");

/** Options for a cancellation; `requestSent` says whether Hopper received the request. */
type HopperCancelledOptions = Omit<AnalysisErrorOptions, "cause"> & {
  readonly requestSent?: boolean;
};

/** The caller cancelled a Hopper operation before it completed. */
export class HopperCancelledError extends HopperError {
  readonly _tag = providerErrorTag("HopperCancelledError");
  /**
   * Hopper had received the request. Its single bridge still runs it, so the
   * outcome is unknown and the request stays active until Hopper replies.
   */
  readonly requestSent: boolean;

  constructor(
    ...parameters:
      | readonly []
      | readonly [cause: unknown]
      | readonly [cause: unknown, options: HopperCancelledOptions]
  ) {
    const { requestSent = false, ...options } = parameters[1] ?? {};
    const errorOptions: AnalysisErrorOptions = { ...options };
    // Argument presence matters: an explicit undefined is the caller's reason.
    if (parameters.length > 0 && parameters[0] !== NO_CANCELLATION_CAUSE)
      Object.defineProperty(errorOptions, "cause", {
        configurable: true,
        enumerable: true,
        value: parameters[0],
        writable: true,
      });
    super(
      requestSent
        ? "Hopper operation was cancelled after Hopper received it; Hopper may still apply it"
        : "Hopper operation was cancelled",
      errorOptions,
    );
    this.requestSent = requestSent;
  }

  override ownPresentation(): AnalysisErrorOwnPresentation {
    if (!this.requestSent)
      return {
        ...HOPPER_CLASSIFICATIONS.cancelled,
        details: { operation: "hopper", cleanup: "complete" },
      };
    return {
      ...HOPPER_CLASSIFICATIONS.cancelled,
      // Hopper may still apply it: read the state before any repeat.
      retry: "unknown_outcome",
      message:
        "The operation was cancelled after Hopper received it. Hopper may still apply it.",
      remediation:
        "Read the current state before repeating the operation; Hopper may already have applied it.",
      // Only a caller that keeps the session can watch the request finish.
      continuing: {
        remediationAction:
          "Wait until binary_session.analysis_activity no longer shows the Hopper request, then read the current state before repeating the operation.",
      },
      details: { operation: "hopper", cleanup: "pending", outcome: "unknown" },
    };
  }
}

/**
 * Classify caller cancellation from a signal.
 *
 * An aborted signal keeps its exact reason, including undefined. A signal that
 * has not aborted does not invent a reason.
 */
export const hopperCancelledBySignal = (
  signal: AbortSignal | undefined,
  requestSent = false,
): HopperCancelledError =>
  isAborted(signal)
    ? new HopperCancelledError(signal.reason, { requestSent })
    : new HopperCancelledError(NO_CANCELLATION_CAUSE, { requestSent });

/** Hopper returned bytes or JSON that do not satisfy the NDJSON RPC contract. */
export class HopperProtocolError extends HopperError {
  readonly _tag = providerErrorTag("HopperProtocolError");

  override ownPresentation(): AnalysisErrorOwnPresentation {
    return HOPPER_CLASSIFICATIONS.protocol;
  }
}

export const HOPPER_DIAGNOSTIC_TYPES = [
  "remote",
  "authorization",
  "invalid_request",
  "selector_not_found",
  "capability_unavailable",
  "bridge_exception",
] as const;

export type HopperDiagnosticType = (typeof HOPPER_DIAGNOSTIC_TYPES)[number];

/** Hopper's JSON-RPC endpoint returned an expected remote error response. */
export interface HopperRemoteErrorContext extends AnalysisErrorOptions {
  readonly diagnosticType?: HopperDiagnosticType | undefined;
  readonly operation?: string | undefined;
  readonly requestId?: number | undefined;
  readonly selector?: HopperSelectorResolution | undefined;
}

/**
 * How the bridge resolved a selector that named no procedure: an unknown name,
 * a symbol or address outside every procedure, or the cursor.
 */
export type HopperSelectorResolution =
  | { readonly value: string; readonly source: "unresolved" }
  | {
      readonly value: string;
      readonly source: "symbol" | "address";
      readonly address: string;
    }
  | {
      readonly value: null;
      readonly source: "cursor";
      readonly address: string;
    };

/**
 * The recovery for a selector miss, naming operations by contract name; each
 * adapter renders its own spelling. A name Hopper resolves outside every
 * procedure, such as an import address-table slot, is answered by `xrefs` on
 * its address.
 */
const hopperSelectorMissRecovery = (
  selector: HopperSelectorResolution | undefined,
): SelectorRecovery => {
  const inventory: SelectorRecovery = [
    {
      kind: "text",
      text: "Choose an observed procedure name or entry address from the current Hopper document; ",
    },
    {
      kind: "operations",
      names: ["search_procedures", "list_procedures"],
      prefix: "",
      suffix: " reports them.",
    },
  ];
  if (selector === undefined || selector.source === "unresolved")
    return [
      ...inventory,
      {
        kind: "text",
        text: " An inventory miss leaves the function's presence in the artifact unknown.",
      },
    ];
  if (selector.source === "symbol")
    return [
      {
        kind: "text",
        text: `Name ${selector.value} resolves to ${selector.address}, which is not inside a Hopper procedure, such as an import address-table slot or a data label. `,
      },
      {
        kind: "operations",
        names: ["procedure_callers"],
        prefix: "Use ",
        suffix: " to find referring procedures. ",
      },
      {
        kind: "operations",
        names: ["procedure_references"],
        prefix: "Use incoming ",
        suffix:
          " to inspect the procedures containing this symbol's references. ",
      },
      {
        kind: "operations",
        names: ["xrefs"],
        prefix: "Use ",
        suffix: ` with address ${selector.address} lists the referencing addresses.`,
      },
    ];
  return [
    {
      kind: "text",
      text: `No Hopper procedure contains ${selector.address}. `,
    },
    ...inventory,
    {
      kind: "operations",
      names: ["xrefs"],
      prefix: ` To list references to ${selector.address} itself, call `,
      suffix: " with that address.",
    },
  ];
};

export class HopperRemoteError extends HopperError {
  readonly _tag = providerErrorTag("HopperRemoteError");
  readonly diagnosticType: HopperDiagnosticType;
  readonly operation: string | undefined;
  readonly requestId: number | undefined;
  readonly selector: HopperSelectorResolution | undefined;

  constructor(
    readonly code: number,
    readonly safeMessage: string,
    context: HopperRemoteErrorContext = {},
  ) {
    const diagnosticType = context.diagnosticType ?? "remote";
    super(`Hopper request failed (${String(code)}): ${safeMessage}`, {
      ...context,
      selectorRecovery:
        context.selectorRecovery ??
        (diagnosticType === "selector_not_found"
          ? hopperSelectorMissRecovery(context.selector)
          : undefined),
      related:
        context.related ??
        (diagnosticType === "selector_not_found"
          ? {
              operations: selectorRecoveryOperations(
                context.selectorRecovery ??
                  hopperSelectorMissRecovery(context.selector),
              ),
            }
          : undefined),
    });
    this.diagnosticType = diagnosticType;
    this.operation = context.operation;
    this.requestId = context.requestId;
    this.selector = context.selector;
  }

  override providerRequest(): ProviderRequestFailure {
    return {
      facts: {
        ...hopperRequestFacts(this.operation, this.requestId),
        provider_code: this.code,
        diagnostic_type: this.diagnosticType,
      },
      reattribute: (operation, options) =>
        new HopperRemoteError(this.code, this.safeMessage, {
          ...options,
          operation,
          requestId: this.requestId,
          diagnosticType: this.diagnosticType,
          selector: this.selector,
          selectorRecovery: options.selectorRecovery ?? this.selectorRecovery,
        }),
    };
  }

  override redactOwnPresentation(
    text: (value: string) => string,
    options: AnalysisErrorOptions,
  ): HopperRemoteError | undefined {
    if (this.diagnosticType !== "selector_not_found") return undefined;
    let selector = this.selector;
    if (selector?.source === "unresolved")
      selector = { ...selector, value: text(selector.value) };
    else if (selector?.source === "cursor")
      selector = { ...selector, address: text(selector.address) };
    else if (selector !== undefined)
      selector = {
        ...selector,
        value: text(selector.value),
        address: text(selector.address),
      };
    return new HopperRemoteError(this.code, text(this.safeMessage), {
      ...options,
      diagnosticType: this.diagnosticType,
      operation: this.operation,
      requestId: this.requestId,
      selector,
    });
  }

  override ownPresentation(): AnalysisErrorOwnPresentation {
    const lookupMiss = this.diagnosticType === "selector_not_found";
    const documentRefusal =
      this.diagnosticType === "invalid_request" &&
      /\bunknown(?:\s+hopper)?\s+document\b/iu.test(this.safeMessage);
    return {
      ...hopperRemoteClassification(this.diagnosticType),
      message: `Hopper ${this.operation ?? "analysis"} failed (${String(this.code)}, ${this.diagnosticType}): ${this.safeMessage}`,
      ...(lookupMiss
        ? {}
        : {
            remediation:
              this.diagnosticType === "invalid_request"
                ? documentRefusal
                  ? "Call list_documents for an observed Hopper document name, set the document field to that name or omit document to use the current document, then retry."
                  : "Correct the reported address or arguments and retry. For an unknown document field, call list_documents and set document to an observed name, or omit document to use the current Hopper document."
                : "Review the Hopper diagnostic details and correct the request or target; run `rea doctor` if the provider itself is failing. Repeating the unchanged request is not expected to succeed.",
          }),
      details: {
        stage: "analysis",
        provider_code: this.code,
        diagnostic_type: this.diagnosticType,
        ...(lookupMiss && this.selector !== undefined
          ? { selector: { ...this.selector } }
          : {}),
        ...(documentRefusal
          ? { related_operations: ["list_documents"], field: "document" }
          : {}),
        ...(this.operation === undefined ? {} : { operation: this.operation }),
        ...(this.requestId === undefined ? {} : { request_id: this.requestId }),
      },
    };
  }
}

/** The owned Hopper bridge stopped before its client was closed. */
export interface HopperProcessErrorContext extends AnalysisErrorOptions {
  readonly diagnostic?: HopperStartupFailureDiagnostic | undefined;
  readonly operation?: string | undefined;
  readonly requestId?: number | undefined;
  readonly providerState?: HopperProcessProviderState | undefined;
  readonly stage?: ProviderFailureStage | undefined;
  readonly launcherFailure?: HopperLauncherOutcome | undefined;
}

export class HopperProcessError extends HopperError {
  readonly _tag = providerErrorTag("HopperProcessError");
  readonly failureCode: HopperStartupFailureCode | undefined;
  override readonly userMessage: string | undefined;
  readonly providerState: HopperProcessProviderState;
  readonly stage: ProviderFailureStage;
  readonly diagnostic: HopperStartupFailureDiagnostic | undefined;
  readonly operation: string | undefined;
  readonly requestId: number | undefined;
  readonly launcherFailure: HopperLauncherOutcome | undefined;

  constructor(
    readonly exitCode: number | null,
    context: HopperProcessErrorContext = {},
  ) {
    super(
      `Hopper bridge stopped unexpectedly with code ${String(exitCode)}`,
      context,
    );
    this.diagnostic = context.diagnostic;
    this.operation = context.operation;
    this.requestId = context.requestId;
    this.launcherFailure = context.launcherFailure;
    const failure = hopperStartupFailure(exitCode);
    this.userMessage =
      failure?.code === "invalid_dialog_timeout"
        ? invalidDialogTimeoutMessage(
            dialogTimeoutFromDiagnostic(context.diagnostic),
          )
        : failure?.message;
    this.stage =
      context.stage ??
      (failure === undefined
        ? context.operation === undefined
          ? "connection"
          : "analysis"
        : "launch");
    this.failureCode = failure?.code;
    this.providerState =
      context.providerState ?? (exitCode === null ? "unknown" : "exited");
  }

  override get providerWide(): boolean {
    return true;
  }

  override providerRequest(): ProviderRequestFailure {
    return {
      facts: hopperRequestFacts(this.operation, this.requestId),
      reattribute: (operation, options) =>
        new HopperProcessError(this.exitCode, {
          ...options,
          operation,
          requestId: this.requestId,
          providerState: this.providerState,
          stage: this.stage,
          ...(this.diagnostic === undefined
            ? {}
            : { diagnostic: this.diagnostic }),
          ...(this.launcherFailure === undefined
            ? {}
            : { launcherFailure: this.launcherFailure }),
        }),
    };
  }

  override ownPresentation(): AnalysisErrorOwnPresentation {
    const continuing = this.#continuing();
    const retryAction = providerRetryAction(
      this.providerState,
      this.failureCode !== undefined || this.stage === "launch",
    );
    return {
      ...HOPPER_CLASSIFICATIONS.unavailable,
      // A startup attempt whose process exited without a setup failure code
      // was released, so the next unchanged call launches again. A reported
      // setup failure needs the setup changed first, and an exited or
      // unreachable bridge after readiness is not relaunched by the same
      // call: the caller restarts the owned provider (close_binary, then
      // reopen) or reads its health first. Incomplete cleanup still blocks a
      // same-call retry in the projection.
      retry:
        retryAction === "retry" && this.failureCode === undefined
          ? "same_call"
          : "change_first",
      message: this.#message(),
      ...(continuing === undefined ? {} : { continuing }),
      remediation:
        this.failureCode !== undefined && this.userMessage !== undefined
          ? this.userMessage
          : this.stage === "launch"
            ? "Review the captured launcher diagnostics and Hopper setup, then retry opening the target."
            : RERUN_HOPPER_INVOCATION,
      details: {
        exit_code: this.exitCode,
        stage: this.stage,
        provider_state: this.providerState,
        retry_action: retryAction,
        ...(this.failureCode === undefined
          ? {}
          : { failure_code: this.failureCode }),
        ...(this.operation === undefined ? {} : { operation: this.operation }),
        ...(this.requestId === undefined ? {} : { request_id: this.requestId }),
        ...(this.diagnostic === undefined
          ? {}
          : { diagnostics: { ...this.diagnostic } }),
        ...(this.launcherFailure === undefined
          ? {}
          : { launcher: this.launcherFailure }),
      },
    };
  }

  #message(): string {
    const where = this.operation ?? this.stage;
    const request =
      this.requestId === undefined
        ? ""
        : ` Request id ${String(this.requestId)}.`;
    const startup =
      this.userMessage === undefined ? "" : ` ${this.userMessage}`;
    if (this.providerState === "exited") {
      const signal = this.launcherFailure?.signal;
      const exit =
        this.exitCode === null
          ? signal === undefined || signal === null
            ? "no exit code was observed"
            : `signal ${signal}`
          : `exit code ${String(this.exitCode)}`;
      return `Hopper exited during ${where} (${exit}).${startup}${request}`;
    }
    if (this.providerState === "unreachable")
      return `Hopper became unreachable during ${where}; its process exit was not observed.${startup}${request}`;
    return `Hopper failed during ${where} and REA could not determine whether the provider is busy, exited, or unreachable.${startup}${request}`;
  }

  #continuing(): AnalysisContinuingCallerGuidance | undefined {
    if (
      this.providerState === "exited" &&
      (this.stage === "launch" || this.failureCode !== undefined)
    )
      return undefined;
    const action =
      this.providerState === "unreachable"
        ? RESTART_UNREACHABLE_HOPPER
        : providerRetryAction(this.providerState) === "restart_provider"
          ? RESTART_OWNED_PROVIDER
          : "Read binary_session.provider_operation_health for this request before retrying or restarting the owned provider.";
    return {
      userMessage: action,
      ...(this.stage === "launch" ||
      (this.failureCode !== undefined && this.userMessage !== undefined)
        ? {}
        : { remediationAction: action }),
    };
  }
}

/**
 * Parsed facts about a Hopper launch refused before the target runs.
 * Publisher and argument failures are decided before the launcher executes.
 * Apple Events authorization is decided after the native helper starts and
 * before document handoff.
 */
export type HopperLaunchRejection =
  | {
      /** The selected application was rejected before it was executed. */
      readonly boundary: "publisher_verification";
      /** Parsed failure reason supplied by the verification owner. */
      readonly reason: string;
    }
  | ({
      readonly boundary: "argument_encoding";
      readonly reason: "applescript_literal";
    } & (
      | { readonly source: "launcher_path" }
      | {
          readonly source: "argument";
          /** Zero-based index in the final vendor argv, excluding the executable. */
          readonly argument_index: number;
        }
    ))
  | {
      /**
       * macOS refused the launcher's Apple Event. The helper's stderr does not
       * show whether the responsible client lacks an Automation grant, lacks
       * the hardened-runtime Apple Events entitlement, or disclaimed TCC
       * responsibility so macOS attributed the event to the REA runtime.
       * Another launch from that same client cannot succeed until
       * authorization changes.
       */
      readonly boundary: "apple_events_authorization";
      readonly reason: "not_authorized";
      /**
       * The helper did not observe which process is responsible. Recovery
       * covers an authorizable client and a client that disclaims TCC
       * responsibility.
       */
      readonly responsibility: "client_or_disclaimed_runtime";
      /** System Settings > Privacy & Security > Automation. */
      readonly settings_pane: "privacy_security_automation";
      /**
       * Entitlement a hardened-runtime responsible process needs before macOS
       * prompts.
       */
      readonly entitlement_id: typeof HOPPER_APPLE_EVENTS_ENTITLEMENT_ID;
    };

/**
 * The one Apple Events denial REA can recognize. The helper does not identify
 * the responsible process, so these facts stay constant for that denial.
 */
export const hopperAppleEventsAuthorizationRejection = {
  boundary: "apple_events_authorization",
  reason: "not_authorized",
  responsibility: "client_or_disclaimed_runtime",
  settings_pane: "privacy_security_automation",
  entitlement_id: HOPPER_APPLE_EVENTS_ENTITLEMENT_ID,
} as const satisfies Extract<
  HopperLaunchRejection,
  { readonly boundary: "apple_events_authorization" }
>;

/** Recognize the Apple Events refusal that the same client cannot retry. */
export const hopperAppleEventsAuthorizationDenied = (
  rejection: HopperLaunchRejection | undefined,
): rejection is Extract<
  HopperLaunchRejection,
  { readonly boundary: "apple_events_authorization" }
> => rejection?.boundary === "apple_events_authorization";

/** Hopper or the repository bridge could not be started. */
export class HopperStartError extends HopperError {
  readonly _tag = providerErrorTag("HopperStartError");
  override readonly userMessage: string | undefined;
  readonly ownerRunId: string | undefined;
  readonly launcherFailure: HopperLauncherOutcome | undefined;
  readonly launchRejection: HopperLaunchRejection | undefined;

  constructor(
    options?: AnalysisErrorOptions & {
      readonly userMessage?: string;
      readonly ownerRunId?: string;
      readonly launcherFailure?: HopperLauncherOutcome;
      readonly launchRejection?: HopperLaunchRejection;
    },
  ) {
    super("Hopper application bridge could not be started", options);
    this.userMessage = options?.userMessage;
    this.ownerRunId = options?.ownerRunId;
    this.launcherFailure = options?.launcherFailure;
    this.launchRejection = options?.launchRejection;
  }

  override get providerWide(): boolean {
    return true;
  }

  override ownPresentation(): AnalysisErrorOwnPresentation {
    const denied = hopperAppleEventsAuthorizationDenied(this.launchRejection);
    // The same launcher path or argument meets the same pre-launch guard.
    const unencodable = this.launchRejection?.boundary === "argument_encoding";
    return {
      ...HOPPER_CLASSIFICATIONS.unavailable,
      message: denied
        ? HOPPER_APPLE_EVENTS_AUTHORIZATION_MESSAGE
        : (this.userMessage ??
          "Hopper could not start. Check the launcher and target details, then retry opening the target."),
      remediation: denied
        ? HOPPER_APPLE_EVENTS_AUTHORIZATION_REMEDIATION
        : this.ownerRunId === undefined
          ? "Check the Hopper launcher and target details, then retry opening the target."
          : `Use the active REA session ${this.ownerRunId} or close it before opening this target again.`,
      // Authorization, another REA session or the launch arguments must
      // change before a retry.
      ...(denied || unencodable || this.ownerRunId !== undefined
        ? { retry: "change_first" as const }
        : {}),
      details: {
        stage: "launch",
        provider_state: "unknown",
        ...(this.launchRejection === undefined
          ? {}
          : { launch_rejection: { ...this.launchRejection } }),
        retry_action:
          this.ownerRunId === undefined && !denied && !unencodable
            ? "retry"
            : "unknown",
        ...(this.ownerRunId === undefined
          ? {}
          : { owner_run_id: this.ownerRunId }),
        ...(this.launcherFailure === undefined
          ? {}
          : { launcher: this.launcherFailure }),
      },
    };
  }
}

/** Hopper's rows in the generated error catalogue. */
export const hopperErrorCatalogue =
  (): readonly AnalysisErrorCatalogueEntry[] => [
    catalogueRow(
      providerErrorTag("HopperTimeoutError"),
      "",
      HOPPER_CLASSIFICATIONS.timeout,
    ),
    catalogueRow(
      providerErrorTag("HopperCancelledError"),
      "",
      HOPPER_CLASSIFICATIONS.cancelled,
    ),
    catalogueRow(
      providerErrorTag("HopperCancelledError"),
      "request sent to Hopper",
      { ...HOPPER_CLASSIFICATIONS.cancelled, retry: "unknown_outcome" },
    ),
    catalogueRow(
      providerErrorTag("HopperProtocolError"),
      "",
      HOPPER_CLASSIFICATIONS.protocol,
    ),
    ...HOPPER_DIAGNOSTIC_TYPES.map((diagnosticType) =>
      catalogueRow(
        providerErrorTag("HopperRemoteError"),
        `diagnostic_type=${diagnosticType}`,
        hopperRemoteClassification(diagnosticType),
      ),
    ),
    catalogueRow(providerErrorTag("HopperProcessError"), "", {
      ...HOPPER_CLASSIFICATIONS.unavailable,
      retry: "change_first",
    }),
    catalogueRow(
      providerErrorTag("HopperStartError"),
      "",
      HOPPER_CLASSIFICATIONS.unavailable,
    ),
    catalogueRow(
      providerErrorTag("HopperStartError"),
      "Apple Events authorization denied, launch arguments not encodable, or another REA session owns the target",
      { ...HOPPER_CLASSIFICATIONS.unavailable, retry: "change_first" },
    ),
  ];
