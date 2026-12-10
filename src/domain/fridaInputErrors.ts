import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
} from "./analysisErrorCore.js";

/**
 * A session ID that names no Frida session this server holds. The ID
 * satisfies the input contract, so the refusal names the lifecycle tools
 * rather than schema guidance.
 */
export const unknownFridaSession = (
  operation: string,
  sessionId: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    {
      conformsToInputContract: true,
      userMessage: `No Frida session ${sessionId} is held by this REA server.`,
      remediationAction:
        "Use a session_id that start_frida_session returned in this server process; close_frida_session releases a session's ID. Call start_frida_session to begin a new session.",
    },
    [
      {
        path: ["session_id"],
        reason: "invalid_value",
        message: `No open Frida session ${sessionId}; start one with start_frida_session.`,
      },
    ],
  );

/**
 * A retained session whose target detached. It accepts no more scripts or
 * resumes, but still holds captured messages and needs an explicit close.
 */
export const detachedFridaSession = (
  operation: string,
  sessionId: string,
  detachReason: string,
): AnalysisCapabilityUnavailableError => {
  const reason = `The target of Frida session ${sessionId} detached (${detachReason}); the session accepts no more scripts or resumes.`;
  return new AnalysisCapabilityUnavailableError("frida", operation, reason, {
    userMessage: reason,
    remediationAction: `Call frida_session_status with session_id ${sessionId} to read its remaining messages, then close_frida_session to release it. Call start_frida_session to instrument the target again.`,
  });
};

/** A script ID that names no loaded script in the selected session. */
export const unknownFridaScript = (
  operation: string,
  scriptId: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    {
      conformsToInputContract: true,
      userMessage: `No loaded Frida script ${scriptId} in this session.`,
      remediationAction:
        "Use a script_id that load_frida_script returned for this session.",
    },
    [
      {
        path: ["script_id"],
        reason: "invalid_value",
        message: `No loaded Frida script ${scriptId} in this session.`,
      },
    ],
  );
