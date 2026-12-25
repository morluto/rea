import type { ServerContext } from "@modelcontextprotocol/server";
import { waitForAbortable } from "../process/AbortablePromise.js";
import type { ProgressReporter } from "../ports/ProgressReporter.js";
import {
  createProgressReporter,
  silentProgressReporter,
} from "../ports/ProgressReporter.js";

export interface McpProgressContext {
  readonly mcpReq: Pick<ServerContext["mcpReq"], "_meta" | "notify" | "signal">;
}

export const mcpProgressReporter = (
  context: McpProgressContext,
): ProgressReporter => {
  const token = context.mcpReq._meta?.progressToken;
  if (token === undefined) return silentProgressReporter;
  const { signal } = context.mcpReq;
  const reporter = createProgressReporter(
    async (update) => {
      if (signal.aborted) return;
      try {
        await waitForAbortable(
          context.mcpReq.notify({
            method: "notifications/progress",
            params: {
              progressToken: token,
              progress: update.sequence,
              message: `${update.phase}: ${update.message}`,
            },
          }),
          signal,
        );
      } catch (cause: unknown) {
        void cause;
      }
    },
    { minimumIntervalMs: 100 },
  );
  return {
    report: (update) =>
      reporter.report({ ...update, completed: 0, total: null }),
  };
};
