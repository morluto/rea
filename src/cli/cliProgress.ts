import type { ProgressReporter } from "../ports/ProgressReporter.js";

export const writeCliProgressLine = (update: unknown): void => {
  process.stderr.write(`${JSON.stringify({ rea_progress: update })}\n`);
};

export const cliProgressReporter: ProgressReporter = {
  report: async (update) => {
    writeCliProgressLine(update);
  },
};
