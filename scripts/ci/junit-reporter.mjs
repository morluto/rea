import { closeSync, openSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { JUnitReporter } from "vitest/node";

const BATCH_CHARACTERS = 64 * 1024;

export default class BatchedJUnitReporter {
  onInit(ctx) {
    this.ctx = ctx;
  }

  async onTestRunEnd(modules, errors) {
    const ctx = this.ctx;
    const output = ctx.config.outputFile?.junit;
    if (!output)
      throw new Error("Expected --outputFile.junit for the CI report");
    const path = resolve(ctx.config.root, output);
    const file = openSync(path, "w");
    try {
      let pending = "";
      const flush = () => {
        writeFileSync(file, pending);
        pending = "";
      };
      const reporter = new JUnitReporter({ stdout: true });
      await reporter.onInit({
        config: { ...ctx.config, outputFile: undefined },
        getProjectByName: (name) => ctx.getProjectByName(name),
        logger: {
          formatError: (...args) => ctx.logger.formatError(...args),
          log: (line) => {
            pending += line + "\n";
            if (pending.length >= BATCH_CHARACTERS) flush();
          },
        },
      });
      await reporter.onTestRunEnd(modules, errors);
      if (pending) flush();
    } finally {
      closeSync(file);
    }
    ctx.logger.log(`JUNIT report written to ${path}`);
  }
}
