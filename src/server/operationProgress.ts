import type { CallToolResult } from "@modelcontextprotocol/server";
import { cancelledBy, isAborted } from "../domain/analysisErrorCore.js";
import type {
  ProgressReporter,
  ProgressUpdate,
} from "../ports/ProgressReporter.js";

export const reportOperationStart = (
  progress: ProgressReporter,
  phase: string,
  message = "started",
): Promise<void> => progress.report({ phase, completed: 0, total: 1, message });

export const reportOperationEnd = (
  progress: ProgressReporter,
  phase: string,
  succeeded: boolean,
): Promise<void> =>
  progress.report({
    phase,
    completed: 1,
    total: 1,
    message: succeeded ? "completed" : "failed",
    terminal: true,
  });

export const createOperationProgress = (
  progress: ProgressReporter,
  phase: string,
  completionProgress?: "workflow",
) => {
  let terminal: ProgressUpdate | undefined;
  return {
    report(update: ProgressUpdate): Promise<void> {
      terminal = update.terminal === true ? update : undefined;
      return progress.report(update);
    },
    async start(signal?: AbortSignal): Promise<void> {
      await reportOperationStart(progress, phase);
      if (isAborted(signal)) throw cancelledBy(phase, signal);
    },
    async complete(response: CallToolResult): Promise<CallToolResult> {
      const final = completionProgress === "workflow" ? terminal : undefined;
      if (final === undefined)
        await reportOperationEnd(progress, phase, response.isError !== true);
      else if (response.isError === true)
        await progress.report({
          ...final,
          phase,
          message: `failed; ${final.phase}: ${final.message}`,
        });
      return response;
    },
  };
};
