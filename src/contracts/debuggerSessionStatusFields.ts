import { z } from "zod";
import { DEBUGGER_SESSION_STOP_CODES } from "../domain/debuggerSessionErrors.js";

/** Closed-session observations common to both debugger status reports. */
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
