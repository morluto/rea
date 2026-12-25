import type {
  AnalysisCapturedOutput,
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
  cancelledBy,
  carriedReason,
  type ResourceConstraintRecovery,
} from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { ProviderAdapterErrorOptions } from "../domain/providerAdapterError.js";
import {
  UnclassifiedProviderFailure,
  type ExaminedProviderOutcome,
} from "../domain/unclassifiedProviderFailure.js";
import type { AnalysisLimit } from "../domain/analysisSettings.js";
import {
  describeLaunchFailure,
  type LaunchExhaustedResource,
  type LauncherFailure,
} from "./launchFailure.js";
import type { ProviderOutcome } from "./ProviderOutcome.js";
import type { ProviderProcessSnapshot } from "./ProviderProcess.js";
import {
  runtimeExhaustionReport,
  type RuntimeExhaustion,
} from "./RuntimeExhaustion.js";

const RUNTIME_NAMES = {
  jvm: "The provider's Java virtual machine",
  v8: "The provider's JavaScript runtime",
} as const satisfies Record<RuntimeExhaustion["runtime"], string>;

const AREA_NAMES = {
  heap: "heap",
  "gc-overhead": "garbage-collection overhead limit",
  metaspace: "metaspace",
  "array-size": "array size beyond the VM limit",
  "native-thread": "unable to create a native thread",
} as const satisfies Record<NonNullable<RuntimeExhaustion["area"]>, string>;

export type ProviderDialectOutcome = Extract<
  ProviderOutcome,
  { readonly kind: "exited" | "protocol" }
>;

export type LaunchUnavailableFailure = Extract<
  LauncherFailure,
  { readonly kind: "missing" | "not_executable" | "failed" }
>;

const EXHAUSTED_RESOURCE_NAMES = {
  processes: "process",
  memory: "memory",
  "file-descriptors": "file-descriptor",
} as const satisfies Record<LaunchExhaustedResource, string>;

export interface LaunchFailureContext {
  readonly providerId: string;
  readonly operation: string;
  readonly details?: AnalysisErrorOptions;
  readonly command?: string;
  readonly selection?: string;
  readonly argumentBytes?: number;
  readonly fixedArguments?: boolean;
  readonly unavailable?: (
    failure: LaunchUnavailableFailure,
    details: AnalysisErrorOptions,
  ) => AnalysisError;
}

export const classifyLaunchFailure = (
  failure: LauncherFailure,
  context: LaunchFailureContext,
): AnalysisError => {
  const { operation } = context;
  const command = failure.executable ?? context.command;
  const subject = command ?? "the provider command";
  const launchFacts: Readonly<Record<string, JsonValue>> = {
    system_code: failure.code ?? null,
    ...(failure.syscall === undefined ? {} : { syscall: failure.syscall }),
    ...(command === undefined ? {} : { command }),
  };
  const { limit: _ignoredLimit, ...contextDetails } = context.details ?? {};
  const details: Omit<AnalysisErrorOptions, "limit"> = {
    ...contextDetails,
    diagnostics: {
      ...context.details?.diagnostics,
      ...launchFacts,
      boundary:
        failure.kind === "host-exhausted" ? "host-capacity" : "provider-launch",
    },
  };
  const unchanged = `${context.selection ?? "the selected command"} does not need to change`;
  switch (failure.kind) {
    case "host-exhausted": {
      const name = EXHAUSTED_RESOURCE_NAMES[failure.resource];
      return new AnalysisResourceConstraintError(
        operation,
        "capacity",
        `The host ran out of ${name} capacity (${failure.code}) to start ${subject}.`,
        {
          spawn_error: failure.code,
          exhausted_resource: failure.resource,
          ...(command === undefined ? {} : { command }),
        },
        {
          ...details,
          retryable: true,
          remediationAction: `The host ran out of ${name} capacity (${failure.code}). Close unused processes or files, or raise the process or open-file limit of the REA process, then retry; ${unchanged}.`,
        },
      );
    }
    case "argument-list":
      return new AnalysisResourceConstraintError(
        operation,
        "transport",
        `The host rejected ${subject} because its argument list and environment exceed the process launch limit (${failure.code}).`,
        {
          spawn_error: failure.code,
          ...(context.argumentBytes === undefined
            ? {}
            : { argument_bytes: context.argumentBytes }),
        },
        {
          ...details,
          diagnostics: {
            ...details.diagnostics,
            oversized_launch_input:
              context.fixedArguments === true
                ? "environment"
                : "request_and_environment",
          },
          retryable: false,
          remediationAction:
            context.fixedArguments === true
              ? `This command's arguments do not depend on the request, so the environment REA passes to it is too large. Remove large or unneeded variables from the environment REA runs with, then retry; ${unchanged}. Retrying in the same environment fails the same way.`
              : `Select less input for one call, or pass large values through a file, then retry; ${unchanged}. An unchanged request fails the same way.`,
        },
      );
    case "missing":
    case "not_executable":
    case "failed": {
      if (context.unavailable !== undefined)
        return context.unavailable(failure, details);
      const reason =
        failure.kind === "missing"
          ? `${subject} was not found (${describeLaunchFailure(failure)}).`
          : failure.kind === "not_executable"
            ? `${subject} exists but could not be executed (${describeLaunchFailure(failure)}).`
            : `${subject} could not be launched (${describeLaunchFailure(failure)}).`;
      return new AnalysisCapabilityUnavailableError(
        context.providerId,
        operation,
        reason,
        { ...details, userMessage: reason },
      );
    }
  }
};

type ReportedLimits = Readonly<Record<string, JsonValue>> | null;

export type UnclassifiedOutcomeReport = (
  options?: ProviderAdapterErrorOptions,
) => UnclassifiedProviderFailure;

const examinedOutcome = (
  outcome: ProviderDialectOutcome,
): ExaminedProviderOutcome => {
  const snapshot = outcome.output?.snapshot;
  return {
    failure_kind: outcome.kind,
    reason: outcome.message,
    exit_code:
      outcome.kind === "exited"
        ? outcome.exitCode
        : (snapshot?.exitCode ?? null),
    signal:
      outcome.kind === "exited" ? outcome.signal : (snapshot?.signal ?? null),
    ...(outcome.kind === "exited"
      ? { stop_requested: outcome.stopRequested }
      : {}),
    ...(outcome.output === undefined
      ? {}
      : { output_truncated: outcome.output.truncated }),
  };
};

export interface ProviderOutcomeContext {
  readonly providerId: string;
  readonly operation: string;
  readonly capturedOutput: (
    snapshot: ProviderProcessSnapshot,
  ) => AnalysisCapturedOutput;
  readonly details?: AnalysisErrorOptions;
  readonly timeout: {
    readonly ms: number;
    readonly userMessage?: string;
    readonly remediationAction?: string;
    readonly limit?: AnalysisLimit;
  };
  readonly outputLimit: {
    readonly reason?: string;
    readonly limits: ReportedLimits;
    readonly recovery: ResourceConstraintRecovery;
    readonly limit?: AnalysisLimit;
  };
  readonly memoryLimitBytes?: number | undefined;
  readonly resourceSignal?: (signal: "SIGXCPU" | "SIGXFSZ") => {
    readonly limits: ReportedLimits;
    readonly recovery: ResourceConstraintRecovery;
    readonly detail?: string;
  };
  readonly runtimeExhaustion?: (exhaustion: RuntimeExhaustion) => {
    readonly limits: ReportedLimits;
    readonly recovery: ResourceConstraintRecovery;
  };
  readonly launchUnavailable?: LaunchFailureContext["unavailable"];
  readonly dialect: (
    outcome: ProviderDialectOutcome,
    details: AnalysisErrorOptions,
    unclassified: UnclassifiedOutcomeReport,
  ) => AnalysisError;
}

export const classifyProviderOutcome = (
  outcome: ProviderOutcome,
  context: ProviderOutcomeContext,
): AnalysisError => {
  const { operation } = context;
  const { limit: _ignoredLimit, ...contextDetails } = context.details ?? {};
  const details: Omit<AnalysisErrorOptions, "limit"> = {
    ...contextDetails,
    cause: outcome.cause,
    ...(outcome.output === undefined
      ? {}
      : { capturedOutput: context.capturedOutput(outcome.output.snapshot) }),
  };
  switch (outcome.kind) {
    case "cancelled": {
      const { cause: _observed, ...cancellationDetails } = details;
      return cancelledBy(
        operation,
        carriedReason(outcome.reason),
        cancellationDetails,
      );
    }
    case "timeout":
      return new AnalysisTimeoutError(operation, context.timeout.ms, {
        ...details,
        ...(context.timeout.userMessage === undefined
          ? {}
          : { userMessage: context.timeout.userMessage }),
        ...(context.timeout.remediationAction === undefined
          ? {}
          : { remediationAction: context.timeout.remediationAction }),
        ...(context.timeout.limit === undefined
          ? {}
          : { limit: context.timeout.limit }),
      });
    case "output-limit":
      return new AnalysisResourceConstraintError(
        operation,
        "memory",
        context.outputLimit.reason ?? outcome.message,
        context.outputLimit.limits,
        {
          ...details,
          ...(context.outputLimit.limit !== undefined
            ? {
                limit: context.outputLimit.limit,
                ...(context.outputLimit.recovery.retryable === undefined
                  ? {}
                  : { retryable: context.outputLimit.recovery.retryable }),
              }
            : context.outputLimit.recovery),
        },
      );
    case "memory-limit":
      return new AnalysisResourceConstraintError(
        operation,
        "memory",
        "The owned process tree reached its enforced committed-memory limit.",
        { process_memory_limit_bytes: context.memoryLimitBytes ?? null },
        details,
      );
    case "resource-signal": {
      const reported = context.resourceSignal?.(outcome.signal);
      return new AnalysisResourceConstraintError(
        operation,
        outcome.signal === "SIGXFSZ" ? "file-size" : "cpu",
        `Producer terminated with ${outcome.signal}; the signal's exact cause is not independently established.${reported?.detail === undefined ? "" : ` ${reported.detail}`}`,
        reported?.limits ?? null,
        {
          ...details,
          ...reported?.recovery,
        },
      );
    }
    case "runtime-exhausted": {
      const reported = context.runtimeExhaustion?.(outcome.exhaustion);
      const { area, runtime } = outcome.exhaustion;
      return new AnalysisResourceConstraintError(
        operation,
        area === "native-thread" ? "capacity" : "memory",
        `${RUNTIME_NAMES[runtime]} reported running out of memory${area === undefined ? "" : ` (${AREA_NAMES[area]})`} before the process ended. This is reported evidence and does not prove the exact allocation failure.`,
        reported?.limits ?? null,
        {
          ...details,
          diagnostics: {
            ...details.diagnostics,
            runtime_exhaustion_report: runtimeExhaustionReport(
              outcome.exhaustion,
            ),
          },
          ...(reported?.recovery ??
            (area === "native-thread"
              ? {
                  retryable: true,
                  remediationAction:
                    "Reduce concurrent analysis processes or review the host's available thread and process capacity, then retry.",
                }
              : {})),
        },
      );
    }
    case "launch-failed":
      return classifyLaunchFailure(outcome.failure, {
        providerId: context.providerId,
        operation,
        details,
        ...(context.launchUnavailable === undefined
          ? {}
          : { unavailable: context.launchUnavailable }),
      });
    case "exited":
    case "protocol":
      return context.dialect(
        outcome,
        details,
        (options) =>
          new UnclassifiedProviderFailure(
            context.providerId,
            operation,
            examinedOutcome(outcome),
            {
              ...details,
              ...options,
              diagnostics: { ...details.diagnostics, ...options?.diagnostics },
            },
          ),
      );
  }
};
