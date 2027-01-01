import { readFile } from "node:fs/promises";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";

import {
  runtimeDebuggerSetting,
  type DebuggerAdmissionLimit,
} from "../config/debuggerSessionLimits.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisResourceConstraintError,
  cancelledBy,
  type AnalysisTimeoutRecovery,
} from "../domain/analysisErrorCore.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type {
  DebuggerCleanupIncomplete,
  DebuggerCleanupIncompleteCode,
  InferiorDispositionState,
} from "../domain/debuggerSessionErrors.js";
import { parseLinuxProcessStat } from "./LinuxProcessStat.js";
import {
  OwnedDebuggerCleanupError,
  OwnedDebuggerStopFailure,
} from "./ownedDebuggerCleanupError.js";
import { errorMessage } from "../kernel/errorMessage.js";

export type InferiorDisposition =
  | { readonly state: Exclude<InferiorDispositionState, "unknown"> }
  | { readonly state: "unknown"; readonly reason: string };

export type OwnedDebuggerStopResult =
  | {
      readonly status: "stopped" | "already_exited";
      readonly inferior: InferiorDisposition;
    }
  | ({ readonly status: "incomplete" } & DebuggerCleanupIncomplete);

export const inferiorUnknownReason = (
  stopped: OwnedDebuggerStopResult,
): string | undefined =>
  stopped.status !== "incomplete" && stopped.inferior.state === "unknown"
    ? stopped.inferior.reason
    : undefined;

export class OwnedDebuggerDetachFailure extends Error {
  constructor(
    readonly code: Extract<
      DebuggerCleanupIncompleteCode,
      | "inferior-state-unknown"
      | "multiple-inferiors"
      | "no-durable-output-sink"
      | "inferior-tty-changed"
      | "detach-failed"
    >,
    message: string,
  ) {
    super(message);
    this.name = "OwnedDebuggerDetachFailure";
  }
}

export const debuggerAnalysisLimit = (admission: DebuggerAdmissionLimit) => {
  const setting = runtimeDebuggerSetting(admission);
  return setting === undefined
    ? undefined
    : analysisSettingLimit(setting, admission.value, admission.source);
};

export const debuggerAdmissionDiagnostics = (
  admission: DebuggerAdmissionLimit,
) => {
  const analysisSetting = runtimeDebuggerSetting(admission);
  const update_mode = analysisSetting === undefined ? "restart" : "runtime";
  return {
    setting: admission.setting,
    effective_value: admission.value,
    source: admission.source,
    default_value: admission.defaultValue,
    minimum: admission.minimum,
    maximum: admission.maximum,
    unit: admission.unit,
    update_mode,
    pending_restart: false as const,
    ...(analysisSetting === undefined
      ? {}
      : { analysis_setting: analysisSetting }),
  };
};

export const debuggerAdmissionRecovery = (
  admission: DebuggerAdmissionLimit,
): string => {
  const facts = debuggerAdmissionDiagnostics(admission);
  const identity =
    facts.analysis_setting === undefined
      ? admission.setting
      : `${facts.analysis_setting} (launch seed ${admission.setting})`;
  const change =
    facts.update_mode === "runtime"
      ? `It can be changed at runtime with update_analysis_settings.`
      : `Set ${admission.setting} in the environment that starts REA to a positive decimal integer from ${String(admission.minimum)} to ${String(admission.maximum)}, then restart REA.`;
  return `The effective ${identity} value is ${String(admission.value)} ${admission.unit} (source ${admission.source}; default ${String(admission.defaultValue)} ${admission.unit}, floor ${String(admission.minimum)} ${admission.unit}, maximum ${String(admission.maximum)} ${admission.unit}). ${change}`;
};

export const fixedDeadlineGuidance = (
  what: string,
  timeoutMs: number,
): AnalysisTimeoutRecovery => ({
  userMessage: `${what} reached its ${String(timeoutMs)} ms deadline (deadlineExpired). This release has no runtime override.`,
  remediationAction: `This ${String(timeoutMs)} ms deadline has no runtime override. Allow execution, cleanup and delivery headroom in the outer MCP client deadline. Confirm outstanding work and cleanup before retrying.`,
});

export const configurableDeadlineGuidance = (
  what: string,
  admission: DebuggerAdmissionLimit,
): AnalysisTimeoutRecovery => {
  const recovery = debuggerAdmissionRecovery(admission);
  const limit = debuggerAnalysisLimit(admission);
  return {
    userMessage: `${what} reached its ${String(admission.value)} ms deadline (deadlineExpired). ${recovery}`,
    remediationAction: recovery,
    diagnostics: debuggerAdmissionDiagnostics(admission),
    ...(limit === undefined ? {} : { limit }),
  };
};

export const debuggerResourceConstraintError = (
  operation: string,
  resource: "memory" | "transport",
  summary: string,
  remediation: string,
  admission: DebuggerAdmissionLimit,
  reported: Readonly<Record<string, JsonValue>>,
): AnalysisResourceConstraintError => {
  const facts = debuggerAdmissionDiagnostics(admission);
  const recovery = debuggerAdmissionRecovery(admission);
  const limit = debuggerAnalysisLimit(admission);
  return new AnalysisResourceConstraintError(
    operation,
    resource,
    `${summary} ${recovery}`,
    { ...facts, ...reported },
    {
      diagnostics: facts,
      ...(limit === undefined
        ? { remediationAction: `${remediation} ${recovery}` }
        : { limit }),
    },
  );
};

export const incompleteStopFacts = (
  { code, reason }: DebuggerCleanupIncomplete,
  resources: readonly string[],
): {
  readonly cleanup: { readonly reason: string; readonly resources: string[] };
  readonly diagnostics: {
    readonly debugger_cleanup: DebuggerCleanupIncompleteCode;
  };
} => ({
  cleanup: { reason, resources: [...resources] },
  diagnostics: { debugger_cleanup: code },
});

export const retainedDebuggerCleanupFailure = (
  debugger_: { readonly provider: string; readonly displayName: string },
  operation: string,
  { code, reason }: DebuggerCleanupIncomplete,
  resources: readonly string[],
  callerOptions: AnalysisErrorOptions = {},
): AnalysisError => {
  const { cleanup, diagnostics } = incompleteStopFacts(
    { code, reason },
    resources,
  );
  const options: AnalysisErrorOptions = {
    ...callerOptions,
    diagnostics: { ...callerOptions.diagnostics, ...diagnostics },
  };
  const primary = options.cause;
  if (primary instanceof AnalysisCancelledError) {
    const { cause: _, ...cancelledOptions } = options;
    return cancelledBy(operation, primary, {
      ...cancelledOptions,
      capturedOutput: options.capturedOutput ?? primary.capturedOutput,
      partialObservation:
        options.partialObservation ?? primary.partialObservation,
      cleanup,
    });
  }
  return new AnalysisCapabilityUnavailableError(
    debugger_.provider,
    operation,
    `The owned ${debugger_.displayName} process could not be confirmed stopped: ${reason}`,
    { ...options, cleanup },
  );
};

const DETACH_TIMEOUT_MS = 1_000;
const MAX_LATE_DEBUGGER_OUTPUT_BYTES = 64 * 1024;
export type OwnedDebuggerDetachResult =
  | { readonly status: "no-inferior" }
  | { readonly status: "detached"; readonly outputSink: "durable" }
  | { readonly status: "inferior-ended" }
  | {
      readonly status: "unavailable";
      readonly reason: string;
    };
export interface OwnedInferiorIdentity {
  readonly pid: string;
  readonly startTime: string;
}

export type ProcessStartTimeReader = (pid: string) => Promise<string | null>;

export const readLinuxProcessStartTime: ProcessStartTimeReader = async (
  pid,
) => {
  if (HOST_PLATFORM.platform !== "linux")
    throw new Error(
      "Inferior process identity verification requires Linux /proc.",
    );
  let stat: string;
  try {
    stat = await readFile(`/proc/${pid}/stat`, "utf8");
  } catch (cause: unknown) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ENOENT"
    )
      return null;
    throw cause;
  }
  const parsed = parseLinuxProcessStat(stat);
  if (parsed === undefined || parsed.pid !== Number(pid))
    throw new Error(`Inferior PID ${pid} has an unreadable process identity.`);
  return parsed.startTime;
};

export const verifyOwnedInferiorsEnded = async (
  identities: Iterable<OwnedInferiorIdentity>,
  readStartTime: ProcessStartTimeReader = readLinuxProcessStartTime,
): Promise<boolean> => {
  let foundIdentity = false;
  for (const identity of identities) {
    foundIdentity = true;
    const observed = await readStartTime(identity.pid);
    if (observed === identity.startTime) return false;
  }
  return foundIdentity;
};

const detachAttempts = new WeakMap<
  object,
  Promise<OwnedDebuggerDetachResult>
>();
export type VerifiedInferiorDisposition = Exclude<
  InferiorDispositionState,
  "unknown"
>;

type DetachOutcome =
  | {
      readonly kind: "confirmed";
      readonly inferior: VerifiedInferiorDisposition;
    }
  | { readonly kind: "unconfirmed" }
  | { readonly kind: "unavailable"; readonly reason: string };
const detachOutcomes = new WeakMap<object, DetachOutcome>();

type VerifiedDetachResult =
  | { readonly status: "no-inferior" | "inferior-ended" }
  | { readonly status: "detached"; readonly outputSink: "durable" };

const isVerifiedDetachResult = (
  result: unknown,
): result is VerifiedDetachResult =>
  typeof result === "object" &&
  result !== null &&
  (("status" in result &&
    (result.status === "no-inferior" || result.status === "inferior-ended")) ||
    ("status" in result &&
      result.status === "detached" &&
      "outputSink" in result &&
      result.outputSink === "durable"));

const verifiedDisposition = (
  result: VerifiedDetachResult,
): VerifiedInferiorDisposition => {
  switch (result.status) {
    case "no-inferior":
      return "none_observed";
    case "detached":
      return "detached";
    case "inferior-ended":
      return "exited";
    default:
      return result satisfies never;
  }
};

const detachOutcomeFor = (result: OwnedDebuggerDetachResult): DetachOutcome =>
  isVerifiedDetachResult(result)
    ? { kind: "confirmed", inferior: verifiedDisposition(result) }
    : result.status === "unavailable"
      ? { kind: "unavailable", reason: result.reason }
      : { kind: "unconfirmed" };

const waitForInferiorDetach = async (
  session: object,
  detach: () => Promise<OwnedDebuggerDetachResult>,
): Promise<OwnedDebuggerDetachResult | undefined> => {
  let attempt = detachAttempts.get(session);
  if (attempt === undefined) {
    const pending = Promise.resolve().then(() => detach.call(session));
    const tracked = pending.then(
      (result) => {
        detachAttempts.delete(session);
        detachOutcomes.set(session, detachOutcomeFor(result));
        return result;
      },
      (cause: unknown) => {
        detachAttempts.delete(session);
        detachOutcomes.set(session, { kind: "unconfirmed" });
        throw cause;
      },
    );
    attempt = tracked;
    detachAttempts.set(session, tracked);
  }
  let timer!: NodeJS.Timeout;
  try {
    return await Promise.race([
      attempt,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), DETACH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

interface OwnedDebuggerProcess {
  readonly id: string;
  readonly exited: boolean;
  readonly verifiedInferior?: () => VerifiedInferiorDisposition | undefined;
  readonly verifyInferiorsEndedAfterExit?: () => Promise<boolean>;
  readonly launched: {
    readonly process: { kill(signal: NodeJS.Signals): boolean };
  };
  readonly detachInferior?: () => Promise<OwnedDebuggerDetachResult>;
  readonly supervisor: {
    waitForExit(timeoutMs: number): Promise<boolean>;
    waitForOutputClose(timeoutMs: number): Promise<boolean>;
    unrefOutputStreams(): void;
    limitAdditionalOutputBytes(maxBytes: number): void;
    dispose(): void;
  };
}

const finishExitedDebuggerSession = async (
  session: OwnedDebuggerProcess,
  debuggerName: string,
  platform: NodeJS.Platform,
  status: "stopped" | "already_exited",
  inferior: InferiorDisposition,
): Promise<OwnedDebuggerStopResult> => {
  try {
    session.supervisor.limitAdditionalOutputBytes(
      MAX_LATE_DEBUGGER_OUTPUT_BYTES,
    );
    if (!(await session.supervisor.waitForOutputClose(1_000))) {
      return {
        status: "incomplete",
        code: "output-unsettled",
        reason:
          platform === "win32"
            ? `Owned ${debuggerName} process leader exited, but its Windows Job Object still has active descendants or has not reported settlement.`
            : `Owned ${debuggerName} process leader exited, but inherited output streams are still open or have not reported settlement.`,
      };
    }
  } catch (cause: unknown) {
    return {
      status: "incomplete",
      code: "output-unsettled",
      reason:
        platform === "win32"
          ? `Owned ${debuggerName} Windows Job Object settlement could not be verified: ${errorMessage(cause)}`
          : `Owned ${debuggerName} inherited output stream settlement could not be verified: ${errorMessage(cause)}`,
    };
  }
  if (platform !== "win32") session.supervisor.unrefOutputStreams();
  session.supervisor.dispose();
  return { status, inferior };
};

const recordedDisposition = (
  outcome: DetachOutcome | undefined,
): InferiorDisposition | undefined => {
  switch (outcome?.kind) {
    case "confirmed":
      return { state: outcome.inferior };
    case "unavailable":
      return { state: "unknown", reason: outcome.reason };
    case "unconfirmed":
    case undefined:
      return undefined;
    default:
      return outcome satisfies never;
  }
};

export const stopOwnedDebuggerProcess = async (
  session: OwnedDebuggerProcess,
  debuggerName: string,
  options: { readonly platform?: NodeJS.Platform } = {},
): Promise<OwnedDebuggerStopResult> => {
  const platform = options.platform ?? HOST_PLATFORM.platform;
  if (session.exited) {
    if (detachAttempts.has(session))
      return {
        status: "incomplete",
        code: "detach-pending",
        reason: `Owned ${debuggerName} inferior detach is still pending after the process exited.`,
      };
    const detachOutcome = detachOutcomes.get(session);
    let inferior = recordedDisposition(detachOutcome);
    if (inferior === undefined && detachOutcome === undefined) {
      const verified = session.verifiedInferior?.();
      if (verified !== undefined) inferior = { state: verified };
    }
    if (inferior === undefined) {
      try {
        if ((await session.verifyInferiorsEndedAfterExit?.()) !== true)
          return {
            status: "incomplete",
            code: "inferior-disposition-unverified",
            reason: `Owned ${debuggerName} inferior disposition was not verified before the debugger exited, and no owner proof confirms the identified inferior processes have ended.`,
          };
        detachOutcomes.set(session, { kind: "confirmed", inferior: "exited" });
        inferior = { state: "exited" };
      } catch (cause: unknown) {
        return {
          status: "incomplete",
          code: "inferior-identity-unverified",
          reason: `Owned ${debuggerName} inferior process identity could not be verified after debugger exit: ${errorMessage(cause)}`,
        };
      }
    }
    return finishExitedDebuggerSession(
      session,
      debuggerName,
      platform,
      "already_exited",
      inferior,
    );
  }
  if (platform === "win32")
    return {
      status: "incomplete",
      code: "windows-stop-unsafe",
      reason: `Owned ${debuggerName} process cannot be stopped safely on Windows because job termination can also terminate its inferior processes.`,
    };
  const detachOutcome = detachOutcomes.get(session);
  let inferior = recordedDisposition(detachOutcome);
  if (inferior === undefined) {
    try {
      if (session.detachInferior === undefined) {
        detachOutcomes.set(session, { kind: "unconfirmed" });
        return {
          status: "incomplete",
          code: "detach-unsupported",
          reason: `Owned ${debuggerName} inferior detach cannot be verified because the provider has no detach capability.`,
        };
      }
      const detached = await waitForInferiorDetach(
        session,
        session.detachInferior,
      );
      if (detached === undefined)
        return {
          status: "incomplete",
          code: "detach-timeout",
          reason: `Owned ${debuggerName} inferior detach was not verified within ${String(DETACH_TIMEOUT_MS)} ms. This release has no runtime override.`,
        };
      if (detached.status === "unavailable") {
        inferior = { state: "unknown", reason: detached.reason };
      } else if (!isVerifiedDetachResult(detached)) {
        return {
          status: "incomplete",
          code: "detach-unconfirmed",
          reason: `Owned ${debuggerName} provider did not confirm no inferior or detachment with a durable output sink.`,
        };
      } else inferior = { state: verifiedDisposition(detached) };
    } catch (cause: unknown) {
      return {
        status: "incomplete",
        code:
          cause instanceof OwnedDebuggerDetachFailure
            ? cause.code
            : "detach-failed",
        reason: `Owned ${debuggerName} inferior detach could not be verified: ${errorMessage(cause)}`,
      };
    }
  }
  session.launched.process.kill("SIGTERM");
  if (!(await session.supervisor.waitForExit(300))) {
    session.launched.process.kill("SIGKILL");
    const exitedAfterKill = await session.supervisor.waitForExit(1_000);
    if (exitedAfterKill)
      return finishExitedDebuggerSession(
        session,
        debuggerName,
        platform,
        "stopped",
        inferior,
      );
    return {
      status: "incomplete",
      code: "process-did-not-exit",
      reason: `Owned ${debuggerName} process did not exit after direct termination.`,
    };
  }
  return finishExitedDebuggerSession(
    session,
    debuggerName,
    platform,
    "stopped",
    inferior,
  );
};

interface RetainableDebuggerSession {
  readonly id: string;
  readonly launched: {
    readonly process: { readonly pid?: number | undefined };
  };
  readonly supervisor: { ref(): void; unref(): void };
}

export const closeOwnedDebuggerSessions = async <
  Session extends RetainableDebuggerSession,
>(
  sessions: Map<string, Session>,
  stop: (session: Session) => Promise<OwnedDebuggerStopResult>,
  debuggerName: string,
): Promise<void> => {
  const entries = [...sessions.entries()];
  for (const [, session] of entries) session.supervisor.ref();
  const results = await Promise.allSettled(
    entries.map(async ([, session]) => stop(session)),
  );
  const failures: Error[] = [];
  const retained: Session[] = [];
  for (const [index, settled] of results.entries()) {
    const [key, session] = entries[index]!;
    if (settled.status === "rejected") {
      failures.push(
        settled.reason instanceof Error
          ? settled.reason
          : new Error(String(settled.reason)),
      );
      retained.push(session);
    } else if (settled.value.status === "incomplete") {
      failures.push(new OwnedDebuggerStopFailure(settled.value));
      retained.push(session);
    } else if (sessions.get(key) === session) sessions.delete(key);
  }
  if (failures.length === 0) return;
  for (const session of retained) session.supervisor.unref();
  throw new OwnedDebuggerCleanupError(
    failures,
    `One or more owned ${debuggerName} processes did not stop cleanly`,
    retained.flatMap(({ launched }) => launched.process.pid ?? []),
  );
};
