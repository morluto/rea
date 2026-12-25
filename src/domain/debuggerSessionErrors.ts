import { z } from "zod";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
} from "./analysisErrorCore.js";

export interface DebuggerSessionTools {
  readonly providerId: string;
  readonly name: string;
  readonly start: string;
  readonly close: string;
}

export const unknownDebuggerSessionError = (
  tools: DebuggerSessionTools,
  operation: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    {
      conformsToInputContract: true,
      userMessage: `No ${tools.name} debug session has this session_id in this REA server.`,
      remediationAction: `Use a session_id that ${tools.start} returned in this server process; ${tools.close} releases a session's ID. Call ${tools.start} to begin a new session.`,
    },
    [
      {
        path: ["session_id"],
        reason: "invalid_value",
        message: `No ${tools.name} debug session has this session_id in this REA server.`,
      },
    ],
  );

export const DEBUGGER_SESSION_STOP_CODES = [
  "input-stream-failure",
  "output-correlation-failure",
  "command-deadline",
  "command-cancelled",
  "server-shutdown",
  "close-requested",
  "process-exited",
  "stopped",
] as const;
export type DebuggerSessionStopCode =
  (typeof DEBUGGER_SESSION_STOP_CODES)[number];

export const debuggerSessionStatusFields = {
  closed_reason: z
    .string()
    .exactOptional()
    .describe(
      "Present when state is closed: why the session stopped accepting commands. Close it and start a new session to continue.",
    ),
  closed_reason_code: z
    .enum(DEBUGGER_SESSION_STOP_CODES)
    .exactOptional()
    .describe(
      "Present with closed_reason: input-stream-failure, output-correlation-failure, command-deadline, command-cancelled, server-shutdown, close-requested, process-exited, or stopped.",
    ),
};

export interface DebuggerSessionStop {
  readonly code: DebuggerSessionStopCode;
  readonly reason: string;
}

export const stoppedDebuggerSessionError = (
  tools: DebuggerSessionTools,
  operation: string,
  stop: DebuggerSessionStop,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    tools.providerId,
    operation,
    stop.reason,
    {
      diagnostics: { session_stop: stop.code },
      userMessage: `The ${tools.name} debug session stopped and accepts no more commands. ${stop.reason}`,
      remediationAction: `Call ${tools.close} with this session_id to release the stopped session, then call ${tools.start} to begin a new one. Earlier commands may have changed the target, so confirm their effects before repeating them.`,
    },
  );

export const DEBUGGER_CLEANUP_INCOMPLETE_CODES = [
  "output-unsettled",
  "detach-pending",
  "inferior-disposition-unverified",
  "inferior-identity-unverified",
  "windows-stop-unsafe",
  "detach-unsupported",
  "detach-timeout",
  "detach-unconfirmed",
  "inferior-state-unknown",
  "multiple-inferiors",
  "no-durable-output-sink",
  "inferior-tty-changed",
  "detach-failed",
  "process-did-not-exit",
  "stop-failed",
] as const;
export type DebuggerCleanupIncompleteCode =
  (typeof DEBUGGER_CLEANUP_INCOMPLETE_CODES)[number];

export const INFERIOR_DISPOSITIONS = [
  "none_observed",
  "detached",
  "exited",
  "unknown",
] as const;
export type InferiorDispositionState = (typeof INFERIOR_DISPOSITIONS)[number];

export interface DebuggerCleanupIncomplete {
  readonly code: DebuggerCleanupIncompleteCode;
  readonly reason: string;
}

export const RIZIN_DEBUG_SESSION_TOOLS = {
  providerId: "rizin",
  name: "Rizin",
  start: "start_rizin_debug_session",
  close: "close_rizin_debug_session",
} as const satisfies DebuggerSessionTools;

export const RADARE2_SESSION_TOOLS = {
  providerId: "radare2",
  name: "Radare2",
  start: "start_radare2_session",
  close: "close_radare2_session",
} as const satisfies DebuggerSessionTools;

export const RADARE2_DEBUG_SESSION_TOOLS = {
  providerId: "radare2",
  name: "Radare2",
  start: "start_radare2_debug_session",
  close: "close_radare2_debug_session",
} as const satisfies DebuggerSessionTools;

export const GDB_SESSION_TOOLS = {
  providerId: "gdb",
  name: "GDB",
  start: "start_gdb_session",
  close: "close_gdb_session",
} as const satisfies DebuggerSessionTools;
