import { AnalysisInputError } from "./analysisErrorCore.js";

/** A session ID that names no open Frida session owned by this process. */
export const unknownFridaSession = (
  operation: string,
  sessionId: string,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    {
      userMessage: `No open Frida session ${sessionId}.`,
      remediationAction:
        "Start one with start_frida_session, then use its session_id.",
      conformsToInputContract: true,
    },
    [
      {
        path: ["session_id"],
        reason: "invalid_value",
        message: `No open Frida session ${sessionId}; start one with start_frida_session.`,
      },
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
      userMessage: `No loaded Frida script ${scriptId} in this session.`,
      remediationAction:
        "Call frida_session_status for this session to list its loaded scripts, or load one with load_frida_script.",
      conformsToInputContract: true,
    },
    [
      {
        path: ["script_id"],
        reason: "invalid_value",
        message: `No loaded Frida script ${scriptId} in this session.`,
      },
    ],
  );
