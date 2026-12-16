import type { ServerContext } from "@modelcontextprotocol/server";
import type { ProgressReporter } from "../ports/ProgressReporter.js";
import {
  createProgressReporter,
  silentProgressReporter,
} from "../ports/ProgressReporter.js";

export interface McpProgressContext {
  readonly mcpReq: Pick<ServerContext["mcpReq"], "_meta" | "notify">;
}

export const mcpProgressReporter = (
  context: McpProgressContext,
): ProgressReporter => {
  const token = context.mcpReq._meta?.progressToken;
  if (token === undefined) return silentProgressReporter;
  const reporter = createProgressReporter(
    async (update) => {
      try {
        await context.mcpReq.notify({
          method: "notifications/progress",
          params: {
            progressToken: token,
            progress: update.sequence,
            message: `${update.phase}: ${update.message}`,
          },
        });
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
