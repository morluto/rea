import type { DebuggerAdmissionLimit } from "../config/debuggerSessionLimits.js";
import { createEvidence, type Evidence } from "../domain/evidence.js";
import { debuggerAdmissionRecovery } from "../process/ownedDebuggerSession.js";
import { unknownTarget } from "../domain/targetIdentity.js";
import { RIZIN_DEBUGGER_PROVIDER_IDENTITY } from "./RizinDebuggerProviderIdentity.js";

export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_QUEUED_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_QUEUED_FRAMES = 4096;
export const MAX_COMMAND_FRAMES = 4096;

export interface RizinLaunchProvenance {
  readonly caller_selected_path: string;
  readonly resolved_path: string;
}

export interface RizinDebugCommandResult {
  readonly command: string;
  readonly output: string;
  readonly output_scope: "command_and_interleaved_session_output";
  readonly output_truncated: boolean;
  readonly output_invalid_utf8?: true;
  readonly completion_status: "complete" | "unknown";
  readonly backend: string | null;
}

export type RizinOutputLimit =
  | "command_output_bytes"
  | "frame_bytes"
  | "command_frames"
  | "queued_frames";

export interface RizinCommandCapture {
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly outputInvalidUtf8: boolean;
  readonly outputLimit?: RizinOutputLimit;
}

export interface RizinCommandInterruption {
  readonly kind: "cancelled" | "exited" | "timeout" | "failed";
  readonly cause: unknown;
  readonly capture: RizinCommandCapture;
}

export const RIZIN_SESSION_TARGET_LIMITATION =
  "The debug session target identity is unknown; launch provenance records the original and resolved startup paths, and unrestricted debugger commands do not rebind any target.";

export interface RizinCommandEvidenceInput {
  readonly sessionId: string;
  readonly command: string;
  readonly result: RizinDebugCommandResult;
  readonly launchProvenance: RizinLaunchProvenance;
  readonly limitations: readonly string[];
}

export const createRizinCommandEvidence = ({
  sessionId,
  command,
  result,
  launchProvenance,
  limitations,
}: RizinCommandEvidenceInput): Evidence =>
  createEvidence(
    {
      kind: "session",
      session_kind: "rizin",
      id: sessionId,
      target: unknownTarget("not-observed"),
    },
    RIZIN_DEBUGGER_PROVIDER_IDENTITY,
    {
      predicateType: "rea.debugger.command-observation",
      operation: "rizin_debug_command",
      parameters: {
        session_id: sessionId,
        command,
        launch_provenance: { ...launchProvenance },
      },
      result: { ...result },
      authority: "controlled-replay",
      limitations: [
        RIZIN_SESSION_TARGET_LIMITATION,
        ...limitations,
        ...(result.completion_status === "unknown"
          ? [
              "Interrupted output may include an incomplete completion-marker prefix; it is retained because it cannot be distinguished from command diagnostics.",
            ]
          : []),
        ...(result.output_invalid_utf8
          ? [
              "Collected command frames contained invalid UTF-8 bytes; decoded text may contain replacement characters.",
            ]
          : []),
      ],
    },
  );

export interface RizinCommandTimeoutEvidenceInput {
  readonly sessionId: string;
  readonly command: string;
  readonly result: RizinDebugCommandResult;
  readonly cleanupFailure: string | undefined;
  readonly launchProvenance: RizinLaunchProvenance;
  readonly deadline: DebuggerAdmissionLimit;
}

export const rizinCommandTimeoutLimitation = (
  deadline: DebuggerAdmissionLimit,
): string =>
  `The command timed out before its completion marker at ${String(deadline.value)} ms (deadlineExpired). ${debuggerAdmissionRecovery(deadline)} Retained output is partial and completion is unknown.`;

export const createRizinCommandTimeoutEvidence = ({
  sessionId,
  command,
  result,
  cleanupFailure,
  launchProvenance,
  deadline,
}: RizinCommandTimeoutEvidenceInput): Evidence =>
  createRizinCommandEvidence({
    sessionId,
    command,
    result,
    launchProvenance,
    limitations: [
      rizinCommandTimeoutLimitation(deadline),
      ...(result.output_invalid_utf8
        ? [
            "Collected command frame bytes did not form valid UTF-8; displayed output contains replacement characters.",
          ]
        : []),
      ...(cleanupFailure !== undefined
        ? [
            `The owned debugger session remains retained because cleanup could not be verified: ${cleanupFailure}`,
          ]
        : [
            "The owned debugger session was stopped because output correlation could no longer be guaranteed.",
          ]),
      "The command is unrestricted and may access local files, the shell, network, or mutate the target.",
    ],
  });

export const rizinCaptureStoppedSentence = (
  limit: RizinOutputLimit | undefined,
  output: DebuggerAdmissionLimit,
  cleanupFailure: string | undefined,
): string => {
  const cap =
    limit === "command_frames"
      ? `the ${String(MAX_COMMAND_FRAMES)} frame command limit`
      : limit === "frame_bytes"
        ? `the ${String(MAX_FRAME_BYTES)} byte frame limit`
        : limit === "queued_frames"
          ? `the queued frame limit of ${String(MAX_QUEUED_FRAMES)} frames or ${String(MAX_QUEUED_FRAME_BYTES)} bytes`
          : limit === "command_output_bytes"
            ? `the ${String(output.value)} byte output limit`
            : "a capture limit";
  const cleanup =
    cleanupFailure !== undefined
      ? ` The owned debugger session remains retained because cleanup could not be verified: ${cleanupFailure}`
      : " The owned debugger session was stopped.";
  const recovery =
    limit === "command_output_bytes"
      ? ` ${debuggerAdmissionRecovery(output)}`
      : " This release has no runtime override.";
  return `The Rizin command exceeded ${cap}.${recovery} Retained output is partial and command completion is unknown.${cleanup}`;
};
