import { AnalysisInputError } from "./analysisErrorCore.js";

const sessionIssue = (sessionId: string, message: string) =>
  ({
    path: ["session_id"],
    reason: "invalid_value",
    message,
  }) as const;

/** A session ID that names no open Frida session owned by this process. */
export const unknownFridaSession = (
  operation: string,
  sessionId: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    {
      conformsToInputContract: true,
      userMessage:
        "No open Frida session has this session_id in this REA server.",
      remediationAction:
        "Use a session_id that start_frida_session returned in this server process. Call start_frida_session to begin a new session.",
    },
    [
      sessionIssue(
        sessionId,
        `No open Frida session ${sessionId}; start one with start_frida_session.`,
      ),
    ],
  );

/**
 * A detached session still holds its final messages. Starting another session
 * abandons it; the caller reads those messages and then closes this one.
 */
export const detachedFridaSession = (
  operation: string,
  sessionId: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    {
      conformsToInputContract: true,
      userMessage: `Frida session ${sessionId} is detached. It still holds its final messages and accepts no further scripts or resumes.`,
      remediationAction: `Call frida_session_status with session_id ${sessionId} to read the retained messages, then call close_frida_session with that session_id to release it.`,
    },
    [
      sessionIssue(
        sessionId,
        `Frida session ${sessionId} is detached. Read it with frida_session_status, then close it with close_frida_session.`,
      ),
    ],
  );

/** A script ID that names no loaded script in the selected session. */
export const unknownFridaScript = (
  operation: string,
  scriptId: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    {
      conformsToInputContract: true,
      userMessage:
        "No loaded Frida script has this script_id in the selected session.",
      remediationAction:
        "Call frida_session_status with this session_id and use a script_id it reports, or load a script with load_frida_script.",
    },
    [
      {
        path: ["script_id"],
        reason: "invalid_value",
        message: `No loaded Frida script ${scriptId} in this session.`,
      },
    ],
  );
